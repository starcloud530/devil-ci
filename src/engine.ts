import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runAgyReadOnly } from './agy.ts'
import { runCodexReadOnly } from './codex.ts'
import { sumUsage, type TokenUsage } from './cost.ts'
import {
  captureWorkspaceFingerprint,
  fingerprintsEqual,
  prepareReviewWorkspace,
  sha256Text,
} from './git.ts'
import { runOpenAiReadOnlyAgent } from './openai-agent.ts'
import { buildJudgePrompt, buildProsecutorPrompt } from './prompts.ts'
import { renderLaneSummary, renderMarkdownReport } from './render.ts'
import { buildReviewPlan, composeMergedRules, selectActiveLanes } from './routing.ts'
import type {
  DevilReviewOptions,
  DevilVerdict,
  Finding,
  JudgeAdjudication,
  LaneBundleArtifact,
  LaneExecutionRecord,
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
const PROSECUTOR_SCHEMA = join(REPO_ROOT, 'schemas', 'prosecutor-report.schema.json')
const JUDGE_SCHEMA = join(REPO_ROOT, 'schemas', 'judge-verdict.schema.json')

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

function buildContextEnvelope(
  mode: DevilReviewOptions['mode'],
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
  priorIds: readonly string[],
) {
  const mergedRules = composeMergedRules(workspace.baseRulesText, workspace.rulesPath)
  const rulesSha256 = sha256Text(mergedRules)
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

function resolveBackend(options: DevilReviewOptions): 'openai-agent' | 'codex' | 'agy' {
  if (options.backend) return options.backend
  if (options.agyBinary || process.env.DEVIL_CI_AGY_BIN) return 'agy'
  if (options.codexBinary || process.env.DEVIL_CI_CODEX_BIN) return 'codex'
  return 'openai-agent'
}

async function invokeReadOnlyReviewer(params: {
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
      extraEnv: options.extraEnv,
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
  })
}

async function executeShards(
  plan: readonly ReviewTaskShard[],
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>,
  envCtx: { mergedRules: string; rulesSha256: string; contextSha256: string },
  options: DevilReviewOptions,
  workRoot: string,
  evidenceDir: string,
): Promise<{ records: LaneExecutionRecord[]; errors: string[] }> {
  const concurrency = options.concurrency ?? 4
  const beforeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
  const errors: string[] = []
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
      await emit({
        type: 'lane_done',
        lane: rec.lane,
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
    if (!startedLanes.has(shard.lane)) {
      startedLanes.add(shard.lane)
      await emit({ type: 'lane_start', lane: shard.lane })
    }
    const laneStarted = Date.now()
    const label = `prosecutor-${shard.lane}-s${shard.shardIndex}`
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
      prBackground: options.prBackground,
    })
    const outJson = join(evidenceDir, `${label}.report.json`)
    try {
      const execResult = await invokeReadOnlyReviewer({
        options,
        checkoutDir: workspace.checkoutDir,
        workDir: join(workRoot, label),
        schemaPath: PROSECUTOR_SCHEMA,
        outputJsonPath: outJson,
        prompt,
        model: options.prosecutorModel,
        reasoningEffort: options.prosecutorReasoningEffort ?? 'high',
        label,
        defaultBaseSha: workspace.mergeBaseSha,
        defaultHeadSha: workspace.headSha,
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

      const rec: LaneExecutionRecord = {
        lane: shard.lane,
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
  })

  const postFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
  if (!fingerprintsEqual(beforeFingerprint, postFingerprint)) {
    errors.push('reviewer_modified_checkout: 审阅结束后工作区指纹发生变化')
  }

  return { records, errors }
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

async function runJudgeAndFinalize(params: {
  started: number
  outputDir: string
  workRoot: string
  evidenceDir: string
  workspace: Awaited<ReturnType<typeof prepareReviewWorkspace>>
  envCtx: { mergedRules: string; rulesSha256: string; contextSha256: string }
  options: DevilReviewOptions
  laneRecords: LaneExecutionRecord[]
  errors: string[]
}): Promise<DevilVerdict> {
  const { started, outputDir, workRoot, evidenceDir, workspace, envCtx, options, laneRecords, errors } = params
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

  const judgeCandidates = allFindings.filter((item) => isCandidateForJudge(item.finding, options.mode))
  const adjudicationMap = new Map<string, JudgeAdjudication>()
  let judgeUsage: TokenUsage | undefined

  if (judgeCandidates.length > 0) {
    if (options.onStageEvent) {
      await Promise.resolve(options.onStageEvent({ type: 'judge_start', candidateCount: judgeCandidates.length })).catch(() => {})
    }
    const judgePrompt = buildJudgePrompt({
      mode: options.mode,
      baseSha: workspace.baseSha,
      headSha: workspace.headSha,
      mergeBaseSha: workspace.mergeBaseSha,
      rulesSha256: envCtx.rulesSha256,
      contextSha256: envCtx.contextSha256,
      mergedRules: envCtx.mergedRules,
      candidates: judgeCandidates,
    })
    const judgeOutJson = join(evidenceDir, 'judge.report.json')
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
      })
      judgeUsage = judgeExec.usage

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
    }
  }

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
    const envCtx = buildContextEnvelope(options.mode, workspace, priorFindings.map((p) => p.id))
    await writeFile(
      join(outputDir, 'context.json'),
      JSON.stringify({ ...envCtx.contextPayload, context_sha256: envCtx.contextSha256 }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    )

    const plan = buildReviewPlan({
      changedPaths: workspace.changedPaths,
      mode: options.mode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
      maxPathsPerShard: options.maxPathsPerShard,
      maxShardsPerLane: options.maxShardsPerLane,
    })
    const activeLanes = [...new Set(plan.map((s) => s.lane))]
    if (options.onStageEvent) {
      await Promise.resolve(options.onStageEvent({
        type: 'plan_done',
        changedPaths: workspace.changedPaths.length,
        activeLanes,
      })).catch(() => {})
    }

    if (plan.length === 0) {
      const verdict: DevilVerdict = {
        schema_version: 1,
        conclusion: 'pass',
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

    const { records, errors } = await executeShards(plan, workspace, envCtx, options, workRoot, evidenceDir)
    return await runJudgeAndFinalize({
      started,
      outputDir,
      workRoot,
      evidenceDir,
      workspace,
      envCtx,
      options,
      laneRecords: records,
      errors,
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
