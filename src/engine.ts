import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runAgyReadOnly } from './agy.ts'
import { isHybridBuiltin, matchesBuiltinScope } from './builtin-checks.ts'
import { runCodexReadOnly } from './codex.ts'
import { runGeminiReadOnlyAgent } from './gemini-agent.ts'
import { sumUsage, type TokenUsage } from './cost.ts'
import { runHybridDeterministicPrepass } from './deterministic.ts'
import {
  captureWorkspaceFingerprint,
  fingerprintsEqual,
  prepareReviewWorkspace,
  runGit,
  sha256Text,
} from './git.ts'
import { runOpenAiReadOnlyAgent } from './openai-agent.ts'
import { filterPathsForStep, loadBaseLockedPipeline } from './pipeline.ts'
import { buildJudgePrompt, buildProsecutorPrompt } from './prompts.ts'
import { renderLaneSummary, renderMarkdownReport } from './render.ts'
import { buildReviewPlan, composeMergedRules, partitionPaths, selectActiveLanes } from './routing.ts'
import {
  cleanupSubmitTicket,
  createSubmitTicket,
  DEFAULT_MAX_SUBMIT_ATTEMPTS,
  resetSubmitTicketForRetry,
  type SubmitTicket,
} from './submit-report.ts'
import type {
  DevilReviewOptions,
  DevilVerdict,
  Finding,
  JudgeAdjudication,
  LaneBundleArtifact,
  LaneExecutionRecord,
  PriorFinding,
  ResolvedFindingDecision,
  ReviewLane,
  ReviewTaskShard,
} from './types.ts'
import {
  evaluateFindingDecision,
  isCandidateForJudge,
  validateJudgeReport,
  validateProsecutorReport,
} from './validate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = HERE.endsWith(join('dist', 'src')) ? resolve(HERE, '..', '..') : resolve(HERE, '..')
export const PROSECUTOR_SCHEMA = join(REPO_ROOT, 'schemas', 'prosecutor-report.schema.json')
export const JUDGE_SCHEMA = join(REPO_ROOT, 'schemas', 'judge-verdict.schema.json')

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

const LEGACY_STEP_NAMES: Record<string, string> = {
  correctness: '2. Correctness',
  'test-audit': '3. Test Audit',
  'contract-fact': '4. Fact Audit',
  'security-cost': '5. Security & Cost',
}

export function buildContextEnvelope(
  mode: DevilReviewOptions['mode'],
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
  priorIds: readonly string[],
  pipelineRawYaml?: string | null,
  stepRulesText?: ReadonlyMap<string, string>,
) {
  const mergedRules = composeMergedRules(workspace.baseRulesText, workspace.rulesPath)
  const extraParts: string[] = []
  if (pipelineRawYaml) extraParts.push(`PIPELINE_YAML:\n${pipelineRawYaml}`)
  if (stepRulesText && stepRulesText.size > 0) {
    for (const key of [...stepRulesText.keys()].sort()) {
      extraParts.push(`STEP_RULES[${key}]:\n${stepRulesText.get(key) ?? ''}`)
    }
  }
  const rulesHashMaterial = extraParts.length > 0 ? `${mergedRules}\n\n${extraParts.join('\n\n')}` : mergedRules
  const rulesSha256 = sha256Text(rulesHashMaterial)
  const contextPayload = {
    mode,
    base_sha: workspace.baseSha,
    head_sha: workspace.headSha,
    merge_base_sha: workspace.mergeBaseSha,
    review_tree_sha: workspace.reviewTreeSha,
    rules_path: workspace.rulesPath,
    rules_sha256: rulesSha256,
    changed_paths: workspace.changedPaths,
    target_only_paths: workspace.targetOnlyPaths,
    prior_ids: [...priorIds],
  }
  const contextSha256 = sha256Text(JSON.stringify(contextPayload))
  return { mergedRules, rulesSha256, contextPayload, contextSha256 }
}

export type ReviewPlanSummary = {
  mode: DevilReviewOptions['mode']
  base_sha: string
  head_sha: string
  merge_base_sha: string
  review_tree_sha: string
  rules_path: string | null
  rules_sha256: string
  context_sha256: string
  changed_paths: string[]
  active_lanes: ReviewLane[]
}

export async function planDevilReview(options: DevilReviewOptions): Promise<ReviewPlanSummary> {
  const outputDir = resolve(options.outputDir)
  const workRoot = join(outputDir, '_work-plan')
  await mkdir(outputDir, { recursive: true, mode: 0o700 })
  const priorFindings = options.priorFindings ?? []
  const workspace = await prepareReviewWorkspace({
    repoPath: options.repoPath,
    baseRef: options.baseRef,
    headRef: options.headRef,
    workRoot,
    rulesPath: options.rulesPath,
    skipMergeTree: options.skipMergeTree,
  })
  try {
    const { rulesSha256, contextSha256 } = buildContextEnvelope(
      options.mode,
      workspace,
      priorFindings.map((p) => p.id),
    )
    const activeLanes = selectActiveLanes({
      changedPaths: workspace.changedPaths,
      mode: options.mode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
    })
    const summary: ReviewPlanSummary = {
      mode: options.mode,
      base_sha: workspace.baseSha,
      head_sha: workspace.headSha,
      merge_base_sha: workspace.mergeBaseSha,
      review_tree_sha: workspace.reviewTreeSha,
      rules_path: workspace.rulesPath,
      rules_sha256: rulesSha256,
      context_sha256: contextSha256,
      changed_paths: workspace.changedPaths,
      active_lanes: activeLanes,
    }
    await writeFile(join(outputDir, 'plan.json'), JSON.stringify(summary, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    return summary
  } finally {
    await workspace.cleanup()
  }
}

function resolveBackend(options: DevilReviewOptions): 'openai-agent' | 'gemini-agent' | 'codex' | 'agy' {
  if (options.backend) return options.backend
  if (options.agyBinary || process.env.DEVIL_CI_AGY_BIN) return 'agy'
  if (options.codexBinary || process.env.DEVIL_CI_CODEX_BIN) return 'codex'
  return 'openai-agent'
}

export const DEFAULT_MAX_STEP_RETRIES = 3

/**
 * Classifies whether a reviewer step error is strictly non-retryable (security violation,
 * missing auth/CLI, invalid model selection, or hard quota exhaustion).
 * All other transient / early-exit / missing-submission / denied-action / 5xx / timeout errors
 * enter the shared 3-attempt recovery pool.
 */
export function isNonRetryableReviewerError(message: string): boolean {
  return (
    /\breviewer_modified_checkout\b/i.test(message)
    || /\b(?:openai_missing_key|gemini_missing_key|no_free_channel_available|github_app_required)\b/i.test(message)
    || /\bcodex_spawn_failed\b/i.test(message)
    || /\bENOENT\b/.test(message)
    || /\bHTTP\s+(?:401|403)\b/i.test(message)
    || /\binvalid model selection\b/i.test(message)
    || /\bquota_exhausted\b/i.test(message)
  )
}

export function buildRetryContinuationNotice(params: {
  attempt: number
  maxAttempts: number
  previousError: string
  ticketId?: string
}): string {
  const { attempt, maxAttempts, previousError, ticketId } = params
  const lines: string[] = [
    '',
    `## 【第 ${attempt}/${maxAttempts} 次接续重试指令 — 请务必遵守】`,
    `- 上一次运行发生异常并被 Fail-Closed 拦截：\`${previousError.slice(0, 360)}\``,
  ]
  if (/agy_denied_actions|denied_actions=/i.test(previousError)) {
    lines.push(
      '- **关键修正**：上次调用了不在只读白名单里的命令或工具，导致无头沙箱直接中断会话！',
      '- 本轮**严禁**调用 `node`/`python`/`bash` 等非白名单命令，请**仅使用内置只读读文件/搜索能力或只读 git 命令（git diff / git show / git log / git grep）**完成审查，然后立即调用 `submit_report` 提交！',
    )
  } else if (/missing_submission|missing_output|empty_output/i.test(previousError)) {
    lines.push(
      `- **关键修正**：上次结束前**没有调用 \`submit_report\` 工具**提交结果！本轮完成审查后，**必须**调用 \`submit_report\` 工具（\`ticket_id: "${ticketId ?? ''}"\`）并收到 \`HTTP 200 OK\` 返回后，才可回复 \`SUBMITTED\` 结束！`,
    )
  } else if (/submit_attempts_exhausted|consecutive_tool_failures/i.test(previousError)) {
    lines.push(
      `- **关键修正**：上一轮 \`submit_report\` 校验或工具调用连续失败（见上方错因）。本轮请严格核对全部 10 个顶层字段、SHA256 指纹与 100% 必审路径覆盖后，再调用 \`submit_report\`（\`ticket_id: "${ticketId ?? ''}"\`）。`,
    )
  } else {
    lines.push(
      `- 请忽略上次瞬态中断，重新完整审阅分配文件并务必通过 \`submit_report\`（\`ticket_id: "${ticketId ?? ''}"\`）提交最终结构化报告。`,
    )
  }
  return lines.join('\n')
}

async function invokeReadOnlyReviewerOnce(params: {
  options: DevilReviewOptions
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  reasoningEffort?: string
  label: string
  defaultBaseSha: string
  defaultHeadSha: string
  submitTicket?: SubmitTicket
}): Promise<{ rawJson: unknown; usage: TokenUsage }> {
  const { options } = params
  const timeoutMs = options.timeoutMs ?? 600_000
  const backend = resolveBackend(options)
  if (backend === 'agy') {
    const agyBinary = options.agyBinary || process.env.DEVIL_CI_AGY_BIN || 'agy'
    return runAgyReadOnly({
      agyBinary,
      checkoutDir: params.checkoutDir,
      workDir: params.workDir,
      schemaPath: params.schemaPath,
      outputJsonPath: params.outputJsonPath,
      prompt: params.prompt,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      timeoutMs,
      label: params.label,
      submitTicket: params.submitTicket,
      disableInternalRetry: true,
      extraEnv: options.extraEnv,
    })
  }
  if (backend === 'codex') {
    const codexBinary = options.codexBinary || process.env.DEVIL_CI_CODEX_BIN || 'codex'
    return runCodexReadOnly({
      codexBinary,
      checkoutDir: params.checkoutDir,
      workDir: params.workDir,
      schemaPath: params.schemaPath,
      outputJsonPath: params.outputJsonPath,
      prompt: params.prompt,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      apiKey: options.apiKey,
      apiBaseUrl: options.apiBaseUrl,
      useLocalLogin: options.codexUseLocalLogin,
      timeoutMs,
      label: params.label,
      submitTicket: params.submitTicket,
      extraEnv: options.extraEnv,
    })
  }
  if (backend === 'gemini-agent') {
    return runGeminiReadOnlyAgent({
      checkoutDir: params.checkoutDir,
      workDir: params.workDir,
      schemaPath: params.schemaPath,
      outputJsonPath: params.outputJsonPath,
      prompt: params.prompt,
      model: params.model,
      thinkingLevel: params.reasoningEffort,
      apiKey: options.geminiApiKey,
      apiBaseUrl: options.geminiApiBaseUrl,
      timeoutMs,
      label: params.label,
      defaultBaseSha: params.defaultBaseSha,
      defaultHeadSha: params.defaultHeadSha,
      submitTicket: params.submitTicket,
    })
  }
  return runOpenAiReadOnlyAgent({
    checkoutDir: params.checkoutDir,
    workDir: params.workDir,
    schemaPath: params.schemaPath,
    outputJsonPath: params.outputJsonPath,
    prompt: params.prompt,
    model: params.model,
    reasoningEffort: params.reasoningEffort,
    apiKey: options.apiKey,
    apiBaseUrl: options.apiBaseUrl,
    timeoutMs,
    label: params.label,
    defaultBaseSha: params.defaultBaseSha,
    defaultHeadSha: params.defaultHeadSha,
    submitTicket: params.submitTicket,
  })
}

export async function invokeReadOnlyReviewer(params: {
  options: DevilReviewOptions
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  reasoningEffort?: string
  label: string
  defaultBaseSha: string
  defaultHeadSha: string
  submitTicket?: SubmitTicket
}): Promise<{ rawJson: unknown; usage: TokenUsage }> {
  const maxAttempts = Math.max(1, params.options.maxStepRetries ?? DEFAULT_MAX_STEP_RETRIES)
  const baseBackoffMs = Number(process.env.DEVIL_CI_RETRY_BACKOFF_MS ?? '1500')
  const attemptErrors: string[] = []
  let activePrompt = params.prompt

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await invokeReadOnlyReviewerOnce({
        ...params,
        workDir: attempt === 1 ? params.workDir : `${params.workDir}-retry${attempt}`,
        prompt: activePrompt,
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      attemptErrors.push(`#${attempt}[${msg.slice(0, 220)}]`)
      if (isNonRetryableReviewerError(msg) || attempt >= maxAttempts) {
        if (attemptErrors.length === 1) throw err
        throw new Error(`step_retries_exhausted (${attempt}/${maxAttempts}): ${attemptErrors.join(' ; ')}`)
      }
      if (params.submitTicket) {
        await resetSubmitTicketForRetry(params.submitTicket.ticket_id, msg).catch(() => {})
      }
      activePrompt = params.prompt + buildRetryContinuationNotice({
        attempt: attempt + 1,
        maxAttempts,
        previousError: msg,
        ticketId: params.submitTicket?.ticket_id,
      })
      const delayMs = Number.isFinite(baseBackoffMs) && baseBackoffMs >= 0 ? baseBackoffMs * attempt : 1500 * attempt
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }
  }

  throw new Error(`step_retries_exhausted: ${attemptErrors.join(' ; ')}`)
}

export async function buildChangeProfileSummary(
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
): Promise<string> {
  if (workspace.changedPaths.length === 0) return '（无变更文件）'
  const stats = new Map<string, { added: number; deleted: number; binary: boolean }>()
  const numstat = await runGit(
    workspace.repoPath,
    ['diff', '--numstat', workspace.mergeBaseSha, workspace.headSha],
    true,
  )
  if (numstat.code === 0 && numstat.stdout) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const [addStr, delStr, ...rest] = parts
      const file = rest.join('\t').trim()
      if (!file) continue
      const binary = addStr === '-' || delStr === '-'
      stats.set(file, {
        added: binary ? 0 : Number(addStr) || 0,
        deleted: binary ? 0 : Number(delStr) || 0,
        binary,
      })
    }
  }

  let codeCount = 0
  let testCount = 0
  let docCount = 0
  let totalAdd = 0
  let totalDel = 0
  const testRe = /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$/i

  for (const p of workspace.changedPaths) {
    const st = stats.get(p)
    if (st) {
      totalAdd += st.added
      totalDel += st.deleted
    }
    if (testRe.test(p)) testCount += 1
    else if (matchesBuiltinScope(p, 'code')) codeCount += 1
    else docCount += 1
  }

  const lines: string[] = [
    `- 总计：${workspace.changedPaths.length} 个文件（+${totalAdd} / -${totalDel} 行）`,
    `- 分类分布：源码/配置 ${codeCount} · 测试 ${testCount} · 文档/资源 ${docCount}`,
  ]
  const sorted = [...workspace.changedPaths]
    .map((p) => ({ path: p, st: stats.get(p) }))
    .sort((a, b) => ((b.st?.added ?? 0) + (b.st?.deleted ?? 0)) - ((a.st?.added ?? 0) + (a.st?.deleted ?? 0)))
    .slice(0, 20)
  for (const item of sorted) {
    const delta = item.st
      ? (item.st.binary ? 'binary' : `+${item.st.added}/-${item.st.deleted}`)
      : 'changed'
    lines.push(`  - \`${item.path}\` (${delta})`)
  }
  if (workspace.changedPaths.length > 20) {
    lines.push(`  - ... 其余 ${workspace.changedPaths.length - 20} 个文件见下方必审路径清单`)
  }
  return lines.join('\n')
}

export async function buildCommitTimelineSummary(
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
): Promise<string> {
  const res = await runGit(
    workspace.repoPath,
    ['log', '--max-count=50', '--format=%h | author=%aI | committer=%cI | %an | %s', '--shortstat', `${workspace.mergeBaseSha}..${workspace.headSha}`],
    true,
  )
  if (res.code !== 0 || !res.stdout.trim()) return '（无独立提交记录）'
  return res.stdout.trim().slice(0, 8000)
}

export async function buildNearbyDocsSummary(
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
): Promise<string> {
  const treeRes = await runGit(
    workspace.repoPath,
    ['ls-tree', '-r', '--name-only', workspace.reviewTreeSha],
    true,
  )
  if (treeRes.code !== 0 || !treeRes.stdout.trim()) return '（未能列举仓库文档）'
  const allFiles = treeRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const touchedDirs = new Set<string>([''])
  for (const p of workspace.changedPaths) {
    const parts = p.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      touchedDirs.add(parts.slice(0, i).join('/'))
    }
  }
  const relevantDocs = allFiles.filter((file) => {
    const lower = file.toLowerCase()
    if (/(?:^|\/)(?:changelog|changes|history|releases?)(?:\.[^/]+)?$/.test(lower)) return true
    if (/(?:^|\/)readme(?:\.[^/]+)?$/.test(lower)) return true
    if (lower.endsWith('.md') || lower.endsWith('.mdx')) {
      const slashIdx = file.lastIndexOf('/')
      const dir = slashIdx > 0 ? file.slice(0, slashIdx) : ''
      if (touchedDirs.has(dir) || lower.startsWith('docs/')) return true
    }
    return false
  })
  if (relevantDocs.length === 0) return '（仓库未检出 CHANGELOG / README 等阅读性文档）'
  const changedSet = new Set(workspace.changedPaths)
  const lines = relevantDocs.slice(0, 80).map((doc) => (
    `- \`${doc}\`${changedSet.has(doc) ? '（本 PR 已更新）' : '（本 PR 未改动）'}`
  ))
  if (relevantDocs.length > 80) {
    lines.push(`- ... 其余 ${relevantDocs.length - 80} 份文档省略`)
  }
  return lines.join('\n')
}

export async function executeShards(
  plan: readonly ReviewTaskShard[],
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
  envCtx: { mergedRules: string; rulesSha256: string; contextSha256: string },
  options: DevilReviewOptions,
  workRoot: string,
  evidenceDir: string,
  extras?: {
    changeProfileSummary?: string
    commitTimelineSummary?: string
    nearbyDocsSummary?: string
  },
): Promise<{ records: LaneExecutionRecord[]; errors: string[]; autoAdjudications: JudgeAdjudication[] }> {
  const concurrency = options.concurrency ?? 4
  const beforeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
  const errors: string[] = []
  const autoAdjudications: JudgeAdjudication[] = []
  const startedLanes = new Set<ReviewLane>()
  const shardTotalsByLane = new Map<ReviewLane, number>()
  const completedByLane = new Map<ReviewLane, LaneExecutionRecord[]>()
  for (const s of plan) {
    shardTotalsByLane.set(s.lane, (shardTotalsByLane.get(s.lane) ?? 0) + 1)
  }

  const emit = async (event: Parameters<NonNullable<DevilReviewOptions['onStageEvent']>>[0]) => {
    if (!options.onStageEvent) return
    try {
      await options.onStageEvent(event)
    } catch {
      // Never let progress observer break review execution.
    }
  }

  const recordLaneCompletion = async (rec: LaneExecutionRecord) => {
    const list = completedByLane.get(rec.lane) ?? []
    list.push(rec)
    completedByLane.set(rec.lane, list)
    if (list.length === (shardTotalsByLane.get(rec.lane) ?? 1)) {
      const ok = list.every((r) => r.status !== 'failed')
      const reviewed = list.reduce((s, r) => s + r.reviewedPaths.length, 0)
      const assigned = list.reduce((s, r) => s + r.assignedPaths.length, 0)
      const findings = list.reduce((s, r) => s + (r.report?.findings.length ?? 0), 0)
      const durationMs = Math.max(...list.map((r) => r.durationMs))
      const firstErr = list.find((r) => r.error)?.error
      const stepName = rec.stepName ?? LEGACY_STEP_NAMES[rec.lane] ?? rec.lane
      await emit({
        type: 'lane_done',
        lane: rec.lane,
        stepName,
        ok,
        reviewed,
        assigned,
        findings,
        durationMs,
        error: firstErr,
      })
    }
  }

  const records = await runPool(plan, concurrency, async (shard): Promise<LaneExecutionRecord> => {
    const stepName = shard.stepName ?? LEGACY_STEP_NAMES[shard.lane] ?? shard.lane
    if (!startedLanes.has(shard.lane)) {
      startedLanes.add(shard.lane)
      await emit({ type: 'lane_start', lane: shard.lane, stepName })
    }
    const laneStarted = Date.now()
    const label = `prosecutor-${shard.lane}-s${shard.shardIndex}`
    const outJson = join(evidenceDir, `${label}.report.json`)

    // Hybrid Builtin Pre-Pass: fast 0-token deterministic checks (e.g. big files/secrets/large-file P3 warnings)
    let prepassFindings: Finding[] = []
    if (isHybridBuiltin(shard.usesBuiltin)) {
      try {
        const pre = await runHybridDeterministicPrepass({ shard, workspace })
        prepassFindings = pre.findings
        autoAdjudications.push(...pre.autoAdjudications)

        if (pre.shortCircuitAi) {
          const priorResolutions = shard.priorFindings
            .filter((prior) => prior.lane === shard.lane)
            .map((prior) => {
              const stillPresent = pre.findings.some((f) => f.path === prior.path)
              return stillPresent
                ? {
                  prior_id: prior.id,
                  status: 'reopened' as const,
                  evidence: `确定性快检重新扫描 ${prior.path} 仍命中缺陷，旧债未结清。`,
                }
                : {
                  prior_id: prior.id,
                  status: 'resolved' as const,
                  evidence: `确定性快检重新扫描 ${prior.path} 未再命中原缺陷。`,
                }
            })
          const detReport = {
            schema_version: 1 as const,
            lane: shard.lane,
            shard_index: shard.shardIndex,
            rules_sha256: envCtx.rulesSha256,
            context_sha256: envCtx.contextSha256,
            reviewed_paths: [...shard.assignedPaths],
            decision: 'changes_requested' as const,
            summary: `前置确定性快检命中 ${pre.findings.length} 项阻断缺陷（0 Token，已熔断跳过 AI）`,
            findings: pre.findings,
            prior_resolutions: priorResolutions,
          }
          await writeFile(outJson, JSON.stringify(detReport, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
          const rec: LaneExecutionRecord = {
            lane: shard.lane,
            stepName: shard.stepName,
            stageId: shard.stageId,
            shardIndex: shard.shardIndex,
            status: 'findings',
            assignedPaths: shard.assignedPaths,
            reviewedPaths: [...shard.assignedPaths],
            durationMs: Date.now() - laneStarted,
            usage: {
              model: 'deterministic',
              input_tokens: 0,
              cached_input_tokens: 0,
              output_tokens: 0,
              estimated_cost_usd: 0,
              pricing_note: 'deterministic zero-AI prepass',
            },
            report: detReport,
          }
          await recordLaneCompletion(rec)
          return rec
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        errors.push(`${label} (prepass): ${message}`)
        const rec: LaneExecutionRecord = {
          lane: shard.lane,
          stepName: shard.stepName,
          stageId: shard.stageId,
          shardIndex: shard.shardIndex,
          status: 'failed',
          assignedPaths: shard.assignedPaths,
          reviewedPaths: [],
          durationMs: Date.now() - laneStarted,
          error: message,
        }
        await recordLaneCompletion(rec)
        return rec
      }
    }

    const submitTicket = await createSubmitTicket({
      label,
      outputJsonPath: outJson,
      maxAttempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
      expected: {
        kind: 'prosecutor',
        shard,
        rulesSha256: envCtx.rulesSha256,
        contextSha256: envCtx.contextSha256,
      },
    })

    const prompt = buildProsecutorPrompt({
      shard,
      mode: options.mode,
      baseSha: workspace.baseSha,
      headSha: workspace.headSha,
      mergeBaseSha: workspace.mergeBaseSha,
      reviewTreeSha: workspace.reviewTreeSha,
      rulesSha256: envCtx.rulesSha256,
      contextSha256: envCtx.contextSha256,
      mergedRules: envCtx.mergedRules,
      targetOnlyPaths: workspace.targetOnlyPaths,
      changeProfileSummary: extras?.changeProfileSummary,
      commitTimelineSummary: extras?.commitTimelineSummary,
      nearbyDocsSummary: extras?.nearbyDocsSummary,
      prBackground: options.prBackground,
      submitTicketId: submitTicket.ticket_id,
      maxSubmitAttempts: submitTicket.max_attempts,
    })
    try {
      const execResult = await invokeReadOnlyReviewer({
        options,
        checkoutDir: workspace.checkoutDir,
        workDir: join(workRoot, label),
        schemaPath: PROSECUTOR_SCHEMA,
        outputJsonPath: outJson,
        prompt,
        model: shard.modelOverride ?? options.prosecutorModel,
        reasoningEffort: shard.effortOverride ?? options.prosecutorReasoningEffort ?? 'high',
        label,
        defaultBaseSha: workspace.mergeBaseSha,
        defaultHeadSha: workspace.headSha,
        submitTicket,
      })

      const afterFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
      if (!fingerprintsEqual(beforeFingerprint, afterFingerprint)) {
        throw new Error(`reviewer_modified_checkout: ${label} 越过只读沙箱修改了工作区文件`)
      }

      const report = validateProsecutorReport(execResult.rawJson, {
        shard,
        rulesSha256: envCtx.rulesSha256,
        contextSha256: envCtx.contextSha256,
      })

      if (prepassFindings.length > 0) {
        const existingIds = new Set(report.findings.map((f) => f.id))
        for (const pf of prepassFindings) {
          if (!existingIds.has(pf.id)) {
            report.findings.push(pf)
          }
        }
      }

      const rec: LaneExecutionRecord = {
        lane: shard.lane,
        stepName: shard.stepName,
        stageId: shard.stageId,
        shardIndex: shard.shardIndex,
        status: report.findings.length > 0 ? 'findings' : 'passed',
        assignedPaths: shard.assignedPaths,
        reviewedPaths: report.reviewed_paths,
        durationMs: Date.now() - laneStarted,
        usage: execResult.usage,
        report,
      }
      await recordLaneCompletion(rec)
      return rec
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`${label}: ${message}`)
      const rec: LaneExecutionRecord = {
        lane: shard.lane,
        stepName: shard.stepName,
        stageId: shard.stageId,
        shardIndex: shard.shardIndex,
        status: 'failed',
        assignedPaths: shard.assignedPaths,
        reviewedPaths: [],
        durationMs: Date.now() - laneStarted,
        error: message,
      }
      await recordLaneCompletion(rec)
      return rec
    } finally {
      await cleanupSubmitTicket(submitTicket.ticket_id)
    }
  })

  const postFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
  if (!fingerprintsEqual(beforeFingerprint, postFingerprint)) {
    errors.push('reviewer_modified_checkout: 审阅结束后工作区指纹发生变化')
  }

  return { records, errors, autoAdjudications }
}

/**
 * Runs a single prosecutor lane (used by split GitHub Actions jobs so each lane shows as its own PR check dot).
 */
export async function runSingleLane(
  options: DevilReviewOptions & { onlyLane: ReviewLane },
): Promise<LaneBundleArtifact> {
  const started = Date.now()
  const outputDir = resolve(options.outputDir)
  const workRoot = join(outputDir, '_work')
  const evidenceDir = join(outputDir, 'evidence')
  await Promise.all([
    mkdir(outputDir, { recursive: true, mode: 0o700 }),
    mkdir(evidenceDir, { recursive: true, mode: 0o700 }),
  ])

  const priorFindings = options.priorFindings ?? []
  const workspace = await prepareReviewWorkspace({
    repoPath: options.repoPath,
    baseRef: options.baseRef,
    headRef: options.headRef,
    workRoot,
    rulesPath: options.rulesPath,
    skipMergeTree: options.skipMergeTree,
  })

  try {
    const envCtx = buildContextEnvelope(options.mode, workspace, priorFindings.map((p) => p.id))
    const fullPlan = buildReviewPlan({
      changedPaths: workspace.changedPaths,
      mode: options.mode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
      maxPathsPerShard: options.maxPathsPerShard,
      maxShardsPerLane: options.maxShardsPerLane,
    })
    const lanePlan = fullPlan.filter((s) => s.lane === options.onlyLane)
    const { records, errors } = lanePlan.length > 0
      ? await executeShards(lanePlan, workspace, envCtx, options, workRoot, evidenceDir)
      : { records: [], errors: [] }

    const bundle: LaneBundleArtifact = {
      schema_version: 1,
      lane: options.onlyLane,
      mode: options.mode,
      base_sha: workspace.baseSha,
      head_sha: workspace.headSha,
      merge_base_sha: workspace.mergeBaseSha,
      review_tree_sha: workspace.reviewTreeSha,
      rules_path: workspace.rulesPath,
      rules_sha256: envCtx.rulesSha256,
      context_sha256: envCtx.contextSha256,
      changed_paths: workspace.changedPaths,
      target_only_paths: workspace.targetOnlyPaths,
      shards: records,
      usage: sumUsage(records.map((r) => r.usage)),
      errors,
      duration_ms: Date.now() - started,
    }

    await Promise.all([
      writeFile(join(outputDir, `lane-${options.onlyLane}.json`), JSON.stringify(bundle, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }),
      writeFile(join(outputDir, 'summary.md'), renderLaneSummary(bundle), { encoding: 'utf8', mode: 0o600 }),
    ])
    return bundle
  } finally {
    await workspace.cleanup()
  }
}

export async function runJudgeAndFinalize(params: {
  started: number
  outputDir: string
  workRoot: string
  evidenceDir: string
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>
  envCtx: { mergedRules: string; rulesSha256: string; contextSha256: string }
  options: DevilReviewOptions
  laneRecords: LaneExecutionRecord[]
  errors: string[]
  pipelinePath?: string | null
  failFastStoppedStage?: string | null
  judgeName?: string
  commitTimelineSummary?: string
  preAdjudications?: ReadonlyMap<string, JudgeAdjudication>
  preJudgeUsages?: readonly TokenUsage[]
}): Promise<DevilVerdict> {
  const { started, outputDir, workRoot, evidenceDir, workspace, envCtx, options, laneRecords, errors } = params
  const judgeName = params.judgeName ?? '6. Judge & Gate'
  const priorFindings = options.priorFindings ?? []
  const beforeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)

  const allFindings: Array<{ lane: ReviewLane; finding: Finding }> = []
  const seenIds = new Set<string>()
  for (const record of laneRecords) {
    if (!record.report) continue
    for (const finding of record.report.findings) {
      let id = finding.id
      if (seenIds.has(id)) {
        id = `${record.lane}-s${record.shardIndex}-${id}`
      }
      seenIds.add(id)
      allFindings.push({
        lane: record.lane,
        finding: id === finding.id ? finding : { ...finding, id },
      })
    }
  }

  const resolvedPriorSet = new Set<string>()
  for (const record of laneRecords) {
    if (!record.report) continue
    for (const res of record.report.prior_resolutions) {
      if (res.status === 'resolved' || res.status === 'not_applicable') {
        resolvedPriorSet.add(res.prior_id)
      }
    }
  }
  const unresolvedPriorIds = priorFindings
    .map((p) => p.id)
    .filter((id) => !resolvedPriorSet.has(id))

  const adjudicationMap = new Map<string, JudgeAdjudication>(params.preAdjudications ?? [])
  const judgeUsages: TokenUsage[] = [...(params.preJudgeUsages ?? [])]
  const judgeCandidates = allFindings.filter(
    (item) => isCandidateForJudge(item.finding, options.mode) && !adjudicationMap.has(item.finding.id),
  )

  if (judgeCandidates.length > 0) {
    if (options.onStageEvent) {
      await Promise.resolve(options.onStageEvent({
        type: 'judge_start',
        candidateCount: judgeCandidates.length,
        judgeName,
      })).catch(() => {})
    }
    const judgeOutJson = join(evidenceDir, 'judge.report.json')
    const judgeTicket = await createSubmitTicket({
      label: 'judge',
      outputJsonPath: judgeOutJson,
      maxAttempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
      expected: {
        kind: 'judge',
        rulesSha256: envCtx.rulesSha256,
        contextSha256: envCtx.contextSha256,
        candidateIds: judgeCandidates.map((c) => c.finding.id),
      },
    })
    const judgePrompt = buildJudgePrompt({
      mode: options.mode,
      baseSha: workspace.baseSha,
      headSha: workspace.headSha,
      mergeBaseSha: workspace.mergeBaseSha,
      rulesSha256: envCtx.rulesSha256,
      contextSha256: envCtx.contextSha256,
      mergedRules: envCtx.mergedRules,
      prBackground: options.prBackground,
      commitTimelineSummary: params.commitTimelineSummary,
      candidates: judgeCandidates,
      submitTicketId: judgeTicket.ticket_id,
      maxSubmitAttempts: judgeTicket.max_attempts,
    })
    try {
      const judgeExec = await invokeReadOnlyReviewer({
        options,
        checkoutDir: workspace.checkoutDir,
        workDir: join(workRoot, 'judge'),
        schemaPath: JUDGE_SCHEMA,
        outputJsonPath: judgeOutJson,
        prompt: judgePrompt,
        model: options.judgeModel ?? options.prosecutorModel,
        reasoningEffort: options.judgeReasoningEffort ?? 'high',
        label: 'judge',
        defaultBaseSha: workspace.mergeBaseSha,
        defaultHeadSha: workspace.headSha,
        submitTicket: judgeTicket,
      })
      judgeUsages.push(judgeExec.usage)

      const postJudgeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
      if (!fingerprintsEqual(beforeFingerprint, postJudgeFingerprint)) {
        throw new Error('reviewer_modified_checkout: 二审法官越过只读沙箱修改了工作区文件')
      }

      const validatedJudge = validateJudgeReport(judgeExec.rawJson, {
        rulesSha256: envCtx.rulesSha256,
        contextSha256: envCtx.contextSha256,
        candidateIds: judgeCandidates.map((c) => c.finding.id),
      })
      for (const adj of validatedJudge.adjudications) {
        adjudicationMap.set(adj.finding_id, adj)
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`judge: ${message}`)
    } finally {
      await cleanupSubmitTicket(judgeTicket.ticket_id)
    }
  }

  const judgeUsage = judgeUsages.length > 0 ? sumUsage(judgeUsages) : undefined

  const blockingFindings: ResolvedFindingDecision[] = []
  const advisoryFindings: ResolvedFindingDecision[] = []
  const dismissedFindings: ResolvedFindingDecision[] = []

  for (const item of allFindings) {
    const adj = adjudicationMap.get(item.finding.id) ?? null
    const evaluated = evaluateFindingDecision(item, adj, options.mode)
    if (evaluated.blocking) {
      blockingFindings.push(evaluated)
    } else if (adj?.verdict === 'dismiss') {
      dismissedFindings.push(evaluated)
    } else {
      advisoryFindings.push(evaluated)
    }
  }

  blockingFindings.sort((a, b) => (
    (a.adjudication?.final_priority ?? a.finding.priority) - (b.adjudication?.final_priority ?? b.finding.priority)
    || a.finding.path.localeCompare(b.finding.path)
    || a.finding.line - b.finding.line
  ))

  const conclusion = errors.length > 0
    ? 'error'
    : blockingFindings.length > 0
      ? 'blocked'
      : 'pass'

  const totalUsage = sumUsage([...laneRecords.map((l) => l.usage), judgeUsage])

  const verdict: DevilVerdict = {
    schema_version: 1,
    conclusion,
    mode: options.mode,
    base_sha: workspace.baseSha,
    head_sha: workspace.headSha,
    merge_base_sha: workspace.mergeBaseSha,
    review_tree_sha: workspace.reviewTreeSha,
    rules_path: workspace.rulesPath,
    pipeline_path: params.pipelinePath ?? null,
    fail_fast_stopped_stage: params.failFastStoppedStage ?? null,
    rules_sha256: envCtx.rulesSha256,
    context_sha256: envCtx.contextSha256,
    changed_paths: workspace.changedPaths,
    target_only_paths: workspace.targetOnlyPaths,
    lanes: laneRecords,
    ...(judgeUsage ? { judge_usage: judgeUsage } : {}),
    total_usage: totalUsage,
    blocking_findings: blockingFindings,
    advisory_findings: advisoryFindings,
    dismissed_findings: dismissedFindings,
    unresolved_prior_ids: unresolvedPriorIds,
    errors,
    duration_ms: Date.now() - started,
  }

  await persistOutputs(outputDir, verdict)
  if (options.onStageEvent) {
    await Promise.resolve(options.onStageEvent({
      type: 'judge_done',
      conclusion: verdict.conclusion,
      blocking: verdict.blocking_findings.length,
      dismissed: verdict.dismissed_findings.length,
      errors: verdict.errors.length,
      judgeName,
    })).catch(() => {})
  }
  return verdict
}

async function collectLaneJsonFiles(rootDir: string): Promise<string[]> {
  const found: string[] = []
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && /^lane-(?:correctness|test-audit|contract-fact|security-cost)\.json$/.test(entry.name)) {
        found.push(full)
      }
    }
  }
  await walk(resolve(rootDir))
  return found.sort()
}

/**
 * Aggregates artifacts from independently executed lane jobs, runs Layer 2 Judge, and enforces final gate.
 */
export async function runJudgeFromLanes(
  options: DevilReviewOptions & { lanesDir: string },
): Promise<DevilVerdict> {
  const started = Date.now()
  const outputDir = resolve(options.outputDir)
  const workRoot = join(outputDir, '_work')
  const evidenceDir = join(outputDir, 'evidence')
  await Promise.all([
    mkdir(outputDir, { recursive: true, mode: 0o700 }),
    mkdir(evidenceDir, { recursive: true, mode: 0o700 }),
  ])

  const priorFindings = options.priorFindings ?? []
  const workspace = await prepareReviewWorkspace({
    repoPath: options.repoPath,
    baseRef: options.baseRef,
    headRef: options.headRef,
    workRoot,
    rulesPath: options.rulesPath,
    skipMergeTree: options.skipMergeTree,
  })

  try {
    const envCtx = buildContextEnvelope(options.mode, workspace, priorFindings.map((p) => p.id))
    const expectedLanes = selectActiveLanes({
      changedPaths: workspace.changedPaths,
      mode: options.mode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
    })

    const files = await collectLaneJsonFiles(options.lanesDir)
    const bundlesByLane = new Map<ReviewLane, LaneBundleArtifact>()
    const errors: string[] = []

    for (const file of files) {
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as LaneBundleArtifact
        if (parsed.schema_version !== 1 || !parsed.lane) {
          errors.push(`invalid_lane_artifact: ${file}`)
          continue
        }
        if (parsed.rules_sha256 !== envCtx.rulesSha256 || parsed.context_sha256 !== envCtx.contextSha256) {
          errors.push(`lane_fingerprint_mismatch: ${parsed.lane} 产物与本轮上下文指纹不匹配`)
          continue
        }
        bundlesByLane.set(parsed.lane, parsed)
      } catch (err: unknown) {
        errors.push(`invalid_lane_artifact: ${file} (${err instanceof Error ? err.message : String(err)})`)
      }
    }

    const laneRecords: LaneExecutionRecord[] = []
    for (const lane of expectedLanes) {
      const bundle = bundlesByLane.get(lane)
      if (!bundle) {
        errors.push(`missing_lane_artifact: 缺少预期通道 ${lane} 的审阅产物（Fail-Closed）`)
        continue
      }
      laneRecords.push(...bundle.shards)
      errors.push(...bundle.errors)
    }

    return await runJudgeAndFinalize({
      started,
      outputDir,
      workRoot,
      evidenceDir,
      workspace,
      envCtx,
      options,
      laneRecords,
      errors,
    })
  } finally {
    await workspace.cleanup()
  }
}

export async function runDevilReview(options: DevilReviewOptions): Promise<DevilVerdict> {
  const started = Date.now()
  const outputDir = resolve(options.outputDir)
  const workRoot = join(outputDir, '_work')
  const evidenceDir = join(outputDir, 'evidence')
  await Promise.all([
    mkdir(outputDir, { recursive: true, mode: 0o700 }),
    mkdir(evidenceDir, { recursive: true, mode: 0o700 }),
  ])

  const priorFindings = options.priorFindings ?? []
  const workspace = await prepareReviewWorkspace({
    repoPath: options.repoPath,
    baseRef: options.baseRef,
    headRef: options.headRef,
    workRoot,
    rulesPath: options.rulesPath,
    skipMergeTree: options.skipMergeTree,
  })

  try {
    const loadedPipeline = await loadBaseLockedPipeline({
      repoPath: options.repoPath,
      baseSha: workspace.baseSha,
      pipelinePath: options.pipelinePath,
    })
    const effectiveMode = loadedPipeline.pipeline?.mode ?? options.mode
    const effectiveOptions: DevilReviewOptions = { ...options, mode: effectiveMode }

    const envCtx = buildContextEnvelope(
      effectiveMode,
      workspace,
      priorFindings.map((p) => p.id),
      loadedPipeline.rawYaml,
      loadedPipeline.stepRulesText,
    )
    const [changeProfileSummary, commitTimelineSummary, nearbyDocsSummary] = await Promise.all([
      buildChangeProfileSummary(workspace),
      buildCommitTimelineSummary(workspace),
      buildNearbyDocsSummary(workspace),
    ])
    const promptExtras = { changeProfileSummary, commitTimelineSummary, nearbyDocsSummary }
    await writeFile(
      join(outputDir, 'context.json'),
      JSON.stringify({ ...envCtx.contextPayload, context_sha256: envCtx.contextSha256 }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    )

    // V2 Declarative Pipeline Mode: driven 100% by base-locked `.devilci/pipeline.yaml` with Stage fail_fast.
    if (loadedPipeline.pipeline) {
      const pipeline = loadedPipeline.pipeline
      const stepNames: Record<string, string> = {}
      const activeLanes: ReviewLane[] = []
      const stagePlans: Array<{
        stage: typeof pipeline.stages[number]
        shards: ReviewTaskShard[]
      }> = []

      const knownStepIds = new Set(pipeline.stages.flatMap((st) => st.steps.map((sp) => sp.id)))
      const orphanPriors = priorFindings.filter((p) => !knownStepIds.has(p.lane))
      let orphanAttached = false

      const hasNonHybridStep = pipeline.stages.some((st) => st.steps.some((sp) => !isHybridBuiltin(sp.uses)))

      for (const stage of pipeline.stages) {
        const stageShards: ReviewTaskShard[] = []
        for (const step of stage.steps) {
          const matchedPaths = filterPathsForStep(workspace.changedPaths, step.paths, step.uses)
          const eligibleForOrphans = !hasNonHybridStep || !isHybridBuiltin(step.uses)
          const canCarryOrphans = eligibleForOrphans && !orphanAttached && orphanPriors.length > 0
          const stepPriors: PriorFinding[] = [
            ...priorFindings.filter((p) => p.lane === step.id),
            ...(canCarryOrphans ? orphanPriors : []),
          ]
          if (canCarryOrphans && (matchedPaths.length > 0 || stepPriors.length > 0)) {
            orphanAttached = true
          }
          if (matchedPaths.length === 0 && stepPriors.length === 0) continue
          const effectivePaths = matchedPaths.length > 0 ? matchedPaths : workspace.changedPaths
          if (effectivePaths.length === 0) continue
          stepNames[step.id] = step.name
          activeLanes.push(step.id)
          const buckets = partitionPaths(
            effectivePaths,
            options.maxPathsPerShard ?? 25,
            options.maxShardsPerLane ?? 4,
          )
          buckets.forEach((assignedPaths, shardIndex) => {
            const pathSet = new Set(assignedPaths)
            const shardPriors = stepPriors.filter((p) => pathSet.has(p.path) || shardIndex === 0)
            stageShards.push({
              lane: step.id,
              stepName: step.name,
              stageId: stage.id,
              usesBuiltin: step.uses,
              customFocus: step.focus,
              extraRulesText: loadedPipeline.stepRulesText.get(step.id),
              modelOverride: step.model,
              effortOverride: step.effort,
              shardIndex,
              totalShards: buckets.length,
              assignedPaths,
              priorFindings: shardPriors,
            })
          })
        }
        stagePlans.push({ stage, shards: stageShards })
      }

      if (options.onStageEvent) {
        await Promise.resolve(options.onStageEvent({
          type: 'plan_done',
          changedPaths: workspace.changedPaths.length,
          activeLanes,
          stepNames,
          stages: stagePlans
            .filter((sp) => sp.shards.length > 0)
            .map((sp) => ({
              id: sp.stage.id,
              name: sp.stage.name,
              stepIds: [...new Set(sp.shards.map((s) => s.lane))],
              stepNames: [...new Set(sp.shards.map((s) => s.stepName ?? s.lane))],
            })),
          judgeName: pipeline.judgeName,
          pipelinePath: pipeline.sourcePath,
        })).catch(() => {})
      }

      if (activeLanes.length === 0) {
        const verdict: DevilVerdict = {
          schema_version: 1,
          conclusion: 'pass',
          mode: effectiveMode,
          base_sha: workspace.baseSha,
          head_sha: workspace.headSha,
          merge_base_sha: workspace.mergeBaseSha,
          review_tree_sha: workspace.reviewTreeSha,
          rules_path: workspace.rulesPath,
          pipeline_path: pipeline.sourcePath,
          fail_fast_stopped_stage: null,
          rules_sha256: envCtx.rulesSha256,
          context_sha256: envCtx.contextSha256,
          changed_paths: workspace.changedPaths,
          target_only_paths: workspace.targetOnlyPaths,
          lanes: [],
          total_usage: sumUsage([]),
          blocking_findings: [],
          advisory_findings: [],
          dismissed_findings: [],
          unresolved_prior_ids: [],
          errors: [],
          duration_ms: Date.now() - started,
        }
        await persistOutputs(outputDir, verdict)
        return verdict
      }

      const allRecords: LaneExecutionRecord[] = []
      const allErrors: string[] = []
      const preAdjudications = new Map<string, JudgeAdjudication>()
      const preJudgeUsages: TokenUsage[] = []
      let failFastStoppedStage: string | null = null
      const beforeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)

      for (let idx = 0; idx < stagePlans.length; idx += 1) {
        const { stage, shards } = stagePlans[idx]!
        if (shards.length === 0) continue

        const stageStarted = Date.now()
        if (options.onStageEvent) {
          await Promise.resolve(options.onStageEvent({
            type: 'stage_start',
            stageId: stage.id,
            stageName: stage.name,
            stepCount: new Set(shards.map((s) => s.lane)).size,
          })).catch(() => {})
        }

        const stageRes = await executeShards(shards, workspace, envCtx, effectiveOptions, workRoot, evidenceDir, promptExtras)
        allRecords.push(...stageRes.records)
        allErrors.push(...stageRes.errors)
        for (const adj of stageRes.autoAdjudications) {
          preAdjudications.set(adj.finding_id, adj)
        }

        let stageStatus: 'passed' | 'blocked' | 'error' = stageRes.errors.length > 0 ? 'error' : 'passed'
        let stageBlockingCount = 0
        const stageFindingsCount = stageRes.records.reduce((s, r) => s + (r.report?.findings.length ?? 0), 0)

        if (stage.failFast) {
          const stageCandidates: Array<{ lane: ReviewLane; finding: Finding }> = []
          for (const rec of stageRes.records) {
            if (!rec.report) continue
            for (const f of rec.report.findings) {
              if (isCandidateForJudge(f, effectiveMode)) {
                stageCandidates.push({ lane: rec.lane, finding: f })
              }
            }
          }

          let stageHasBlocking = stageRes.errors.length > 0
            || stageCandidates.some((item) => {
              const adj = preAdjudications.get(item.finding.id)
              return adj ? evaluateFindingDecision(item, adj, effectiveMode).blocking : false
            })

          const unjudgedCandidates = stageCandidates.filter((c) => !preAdjudications.has(c.finding.id))
          if (!stageHasBlocking && unjudgedCandidates.length > 0) {
            if (options.onStageEvent) {
              await Promise.resolve(options.onStageEvent({
                type: 'judge_start',
                candidateCount: unjudgedCandidates.length,
                judgeName: `${pipeline.judgeName} (fail-fast: ${stage.name})`,
              })).catch(() => {})
            }
            const judgeOutJson = join(evidenceDir, `judge-stage-${stage.id}.report.json`)
            const stageJudgeTicket = await createSubmitTicket({
              label: `judge-${stage.id}`,
              outputJsonPath: judgeOutJson,
              maxAttempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
              expected: {
                kind: 'judge',
                rulesSha256: envCtx.rulesSha256,
                contextSha256: envCtx.contextSha256,
                candidateIds: unjudgedCandidates.map((c) => c.finding.id),
              },
            })
            const judgePrompt = buildJudgePrompt({
              mode: effectiveMode,
              baseSha: workspace.baseSha,
              headSha: workspace.headSha,
              mergeBaseSha: workspace.mergeBaseSha,
              rulesSha256: envCtx.rulesSha256,
              contextSha256: envCtx.contextSha256,
              mergedRules: envCtx.mergedRules,
              prBackground: effectiveOptions.prBackground,
              commitTimelineSummary,
              candidates: unjudgedCandidates,
              submitTicketId: stageJudgeTicket.ticket_id,
              maxSubmitAttempts: stageJudgeTicket.max_attempts,
            })
            try {
              const judgeExec = await invokeReadOnlyReviewer({
                options: effectiveOptions,
                checkoutDir: workspace.checkoutDir,
                workDir: join(workRoot, `judge-${stage.id}`),
                schemaPath: JUDGE_SCHEMA,
                outputJsonPath: judgeOutJson,
                prompt: judgePrompt,
                model: options.judgeModel ?? options.prosecutorModel,
                reasoningEffort: options.judgeReasoningEffort ?? 'high',
                label: `judge-${stage.id}`,
                defaultBaseSha: workspace.mergeBaseSha,
                defaultHeadSha: workspace.headSha,
                submitTicket: stageJudgeTicket,
              })
              preJudgeUsages.push(judgeExec.usage)
              const postJudgeFp = await captureWorkspaceFingerprint(workspace.checkoutDir)
              if (!fingerprintsEqual(beforeFingerprint, postJudgeFp)) {
                throw new Error('reviewer_modified_checkout: 阶段二审法官越过只读沙箱修改了工作区文件')
              }
              const validated = validateJudgeReport(judgeExec.rawJson, {
                rulesSha256: envCtx.rulesSha256,
                contextSha256: envCtx.contextSha256,
                candidateIds: unjudgedCandidates.map((c) => c.finding.id),
              })
              for (const adj of validated.adjudications) {
                preAdjudications.set(adj.finding_id, adj)
              }
              stageBlockingCount = stageCandidates.filter((item) => {
                const adj = preAdjudications.get(item.finding.id) ?? null
                return evaluateFindingDecision(item, adj, effectiveMode).blocking
              }).length
              stageHasBlocking = stageBlockingCount > 0
            } catch (err: unknown) {
              allErrors.push(`judge-${stage.id}: ${err instanceof Error ? err.message : String(err)}`)
              stageStatus = 'error'
              stageHasBlocking = true
            } finally {
              await cleanupSubmitTicket(stageJudgeTicket.ticket_id)
            }
          } else {
            stageBlockingCount = stageCandidates.filter((item) => {
              const adj = preAdjudications.get(item.finding.id)
              return adj ? evaluateFindingDecision(item, adj, effectiveMode).blocking : false
            }).length
          }

          if (stageStatus !== 'error' && stageBlockingCount > 0) {
            stageStatus = 'blocked'
          }

          if (options.onStageEvent) {
            await Promise.resolve(options.onStageEvent({
              type: 'stage_done',
              stageId: stage.id,
              stageName: stage.name,
              status: stageStatus,
              durationMs: Date.now() - stageStarted,
              blockingCount: stageBlockingCount,
              findingsCount: stageFindingsCount,
            })).catch(() => {})
          }

          if (stageHasBlocking) {
            failFastStoppedStage = stage.name
            const skippedLanes: Array<{ lane: ReviewLane; stepName: string }> = []
            const skippedStages: Array<{ id: string; name: string }> = []
            for (let rem = idx + 1; rem < stagePlans.length; rem += 1) {
              const remStage = stagePlans[rem]!
              if (remStage.shards.length > 0) {
                skippedStages.push({ id: remStage.stage.id, name: remStage.stage.name })
              }
              const seenSkipped = new Set<string>()
              for (const remShard of remStage.shards) {
                allRecords.push({
                  lane: remShard.lane,
                  stepName: remShard.stepName,
                  stageId: remStage.stage.id,
                  shardIndex: remShard.shardIndex,
                  status: 'skipped',
                  assignedPaths: remShard.assignedPaths,
                  reviewedPaths: [],
                  durationMs: 0,
                })
                if (!seenSkipped.has(remShard.lane)) {
                  seenSkipped.add(remShard.lane)
                  const name = remShard.stepName ?? remShard.lane
                  skippedLanes.push({ lane: remShard.lane, stepName: name })
                }
              }
            }
            if (options.onStageEvent && skippedLanes.length > 0) {
              await Promise.resolve(options.onStageEvent({
                type: 'fail_fast_triggered',
                stageId: stage.id,
                stageName: stage.name,
                skippedLanes,
                skippedStages,
              })).catch(() => {})
            }
            break
          }
        } else if (options.onStageEvent) {
          await Promise.resolve(options.onStageEvent({
            type: 'stage_done',
            stageId: stage.id,
            stageName: stage.name,
            status: stageStatus,
            durationMs: Date.now() - stageStarted,
            blockingCount: stageBlockingCount,
            findingsCount: stageFindingsCount,
          })).catch(() => {})
        }
      }

      return await runJudgeAndFinalize({
        started,
        outputDir,
        workRoot,
        evidenceDir,
        workspace,
        envCtx,
        options: effectiveOptions,
        laneRecords: allRecords,
        errors: allErrors,
        pipelinePath: pipeline.sourcePath,
        failFastStoppedStage,
        judgeName: pipeline.judgeName,
        commitTimelineSummary,
        preAdjudications,
        preJudgeUsages,
      })
    }

    // Legacy default 4-lane routing when repo has no `.devilci/pipeline.yaml`.
    const plan = buildReviewPlan({
      changedPaths: workspace.changedPaths,
      mode: effectiveMode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
      maxPathsPerShard: options.maxPathsPerShard,
      maxShardsPerLane: options.maxShardsPerLane,
    })
    const activeLanes = [...new Set(plan.map((s) => s.lane))]
    const stepNames: Record<string, string> = {}
    for (const lane of activeLanes) {
      stepNames[lane] = LEGACY_STEP_NAMES[lane] ?? lane
    }
    if (options.onStageEvent) {
      await Promise.resolve(options.onStageEvent({
        type: 'plan_done',
        changedPaths: workspace.changedPaths.length,
        activeLanes,
        stepNames,
        judgeName: '6. Judge & Gate',
        pipelinePath: null,
      })).catch(() => {})
    }

    if (plan.length === 0) {
      const verdict: DevilVerdict = {
        schema_version: 1,
        conclusion: 'pass',
        mode: effectiveMode,
        base_sha: workspace.baseSha,
        head_sha: workspace.headSha,
        merge_base_sha: workspace.mergeBaseSha,
        review_tree_sha: workspace.reviewTreeSha,
        rules_path: workspace.rulesPath,
        pipeline_path: null,
        fail_fast_stopped_stage: null,
        rules_sha256: envCtx.rulesSha256,
        context_sha256: envCtx.contextSha256,
        changed_paths: workspace.changedPaths,
        target_only_paths: workspace.targetOnlyPaths,
        lanes: [],
        total_usage: sumUsage([]),
        blocking_findings: [],
        advisory_findings: [],
        dismissed_findings: [],
        unresolved_prior_ids: [],
        errors: [],
        duration_ms: Date.now() - started,
      }
      await persistOutputs(outputDir, verdict)
      return verdict
    }

    const { records, errors } = await executeShards(plan, workspace, envCtx, effectiveOptions, workRoot, evidenceDir, promptExtras)
    return await runJudgeAndFinalize({
      started,
      outputDir,
      workRoot,
      evidenceDir,
      workspace,
      envCtx,
      options: effectiveOptions,
      laneRecords: records,
      errors,
      commitTimelineSummary,
    })
  } finally {
    await workspace.cleanup()
  }
}

async function persistOutputs(outputDir: string, verdict: DevilVerdict): Promise<void> {
  const markdown = renderMarkdownReport(verdict)
  await Promise.all([
    writeFile(join(outputDir, 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }),
    writeFile(join(outputDir, 'summary.md'), markdown, { encoding: 'utf8', mode: 0o600 }),
  ])
}
