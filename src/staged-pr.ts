import { randomBytes } from 'node:crypto'
import { access, appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { isHybridBuiltin } from './builtin-checks.ts'
import type { TokenUsage } from './cost.ts'
import {
  buildChangeProfileSummary,
  buildCommitTimelineSummary,
  buildContextEnvelope,
  buildNearbyDocsSummary,
  executeShards,
  invokeReadOnlyReviewer,
  JUDGE_SCHEMA,
  runJudgeAndFinalize,
} from './engine.ts'
import { patchFeishuMessageCard, sendFeishuCard, type FeishuTarget } from './feishu-bridge.ts'
import {
  buildApprovalCard,
  buildErrorCard,
  buildResultCard,
  buildRunningCard,
  type RunningStageProgress,
} from './feishu-cards.ts'
import { captureWorkspaceFingerprint, fingerprintsEqual, prepareReviewWorkspace } from './git.ts'
import {
  buildAnnotationsFromVerdict,
  type DeterministicMergeResult,
} from './github-app.ts'
import { filterPathsForStep, loadBaseLockedPipeline } from './pipeline.ts'
import {
  DEFAULT_GATE_CONTEXT,
  DEFAULT_MERGE_POLICY,
  ensureBareRepoCache,
  fetchBaseChecksForCommit,
  fetchBaseLockedMergePolicy,
  fetchExistingDevilComment,
  fetchPrMetadata,
  getGitHubAppClient,
  mergePrDeterministic,
  parseCheckNameList,
  publishCommitStatus,
  publishPrComment,
  STAGE_STATUS_CONTEXTS,
  type PrMetadata,
  type StageCardItem,
} from './pr.ts'
import { buildJudgePrompt } from './prompts.ts'
import {
  defaultStateDir,
  inspectLocalQuota,
  recordChannelRun,
  resolveChannelConfig,
  type ChannelResolution,
  type ReviewChannelId,
} from './quota.ts'
import { extractPriorFindingsFromComment } from './render.ts'
import { buildReviewPlan, partitionPaths } from './routing.ts'
import { cleanupSubmitTicket, createSubmitTicket, DEFAULT_MAX_SUBMIT_ATTEMPTS } from './submit-report.ts'
import type {
  DevilMode,
  DevilReviewOptions,
  DevilVerdict,
  Finding,
  JudgeAdjudication,
  LaneExecutionRecord,
  PipelineMergePolicy,
  PrBackground,
  PriorFinding,
  ReviewLane,
  ReviewTaskShard,
} from './types.ts'
import { evaluateFindingDecision, isCandidateForJudge, validateJudgeReport } from './validate.ts'

const SESSION_ID_RE = /^[A-Za-z0-9._-]{4,120}$/

function stepStatusContext(stepName: string): string {
  return `devil-ci / ${stepName}`
}

export type StagedPlanStage = {
  index: number
  id: string
  name: string
  failFast: boolean
  stepIds: string[]
  stepNames: string[]
  shards: ReviewTaskShard[]
}

export type StagedSessionState = {
  schema_version: 1
  session_id: string
  created_at: string
  started_ms: number
  state_dir: string
  session_dir: string
  output_dir: string
  work_root: string
  evidence_dir: string
  bare_repo_path: string
  checkout_dir: string
  repo: string
  pr: PrMetadata
  mode: DevilMode
  channel: ReviewChannelId
  resolution: ChannelResolution
  quota_reason: string
  merge_policy: PipelineMergePolicy
  auth_mode: 'github-app' | 'gh-cli'
  publish_status: boolean
  require_github_app: boolean
  auto_merge_flag: boolean
  ignore_self_check?: string
  trigger_label: string
  actions_run_url?: string
  gate_context: string
  active_judge_context: string
  judge_name: string
  pipeline_path: string | null
  rules_path: string | null
  base_sha: string
  head_sha: string
  merge_base_sha: string
  review_tree_sha: string
  rules_sha256: string
  context_sha256: string
  merged_rules: string
  changed_paths: string[]
  target_only_paths: string[]
  prior_findings: PriorFinding[]
  existing_comment_rounds: number
  change_profile_summary: string
  commit_timeline_summary: string
  nearby_docs_summary: string
  concurrency: number
  timeout_ms: number
  stages: StagedPlanStage[]
  stage_progress: RunningStageProgress[]
  check_run_ids: Record<string, number>
  check_run_urls: Record<string, string>
  feishu_target?: FeishuTarget
  feishu_profile?: string
  feishu_message_id?: string
  feishu_finalized?: boolean
  completed_stages: number[]
  lane_records: LaneExecutionRecord[]
  errors: string[]
  pre_adjudications: Record<string, JudgeAdjudication>
  pre_judge_usages: TokenUsage[]
  fail_fast_stopped_stage: string | null
  recheck_result?: {
    verdict: DevilVerdict
    report_path: string
    comment_url?: string
    check_run_url?: string
    judge_duration_ms: number
  }
  merge_result?: DeterministicMergeResult
  merged_at?: string
}

async function pruneStaleSessions(stateDir: string, maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
  const sessionsRoot = join(stateDir, 'sessions')
  const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = join(sessionsRoot, entry.name)
    try {
      const info = await stat(full)
      if (now - info.mtimeMs > maxAgeMs) {
        await rm(full, { recursive: true, force: true }).catch(() => {})
      }
    } catch {
      continue
    }
  }
}

function resolveSessionPath(sessionId: string, stateDir: string): { sessionDir: string; sessionFile: string } {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid_session_id: ${sessionId}`)
  }
  const sessionDir = join(stateDir, 'sessions', sessionId)
  return { sessionDir, sessionFile: join(sessionDir, 'session.json') }
}

async function atomicWriteSession(sessionFile: string, state: StagedSessionState): Promise<void> {
  await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 })
  const tmp = `${sessionFile}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, sessionFile)
}

async function readSessionState(sessionId: string, stateDir: string): Promise<{ state: StagedSessionState; sessionFile: string }> {
  const { sessionFile } = resolveSessionPath(sessionId, stateDir)
  const raw = await readFile(sessionFile, 'utf8')
  return { state: JSON.parse(raw) as StagedSessionState, sessionFile }
}

async function syncFeishuProgressCard(
  state: StagedSessionState,
  headerOverride?: { title: string; template: 'wathet' | 'green' | 'red' | 'orange' | 'grey' },
  larkBinary?: string,
): Promise<boolean> {
  if (!state.feishu_message_id) return false
  const card = buildRunningCard({
    repo: state.pr.repo,
    prNumber: state.pr.number,
    prTitle: state.pr.title,
    prAuthor: state.pr.author,
    headRefName: state.pr.headRefName,
    baseRefName: state.pr.baseRefName,
    headSha: state.pr.headSha,
    channelLabel: state.resolution.label,
    channelTier: state.resolution.tier,
    autoDispatched: true,
    triggerLabel: state.trigger_label,
    quotaReason: state.quota_reason,
    mergePolicy: state.merge_policy,
    actionsRunUrl: state.actions_run_url,
    prUrl: state.pr.url,
    stageProgress: state.stage_progress,
    headerStatusOverride: headerOverride,
  })
  try {
    await patchFeishuMessageCard({
      messageId: state.feishu_message_id,
      card,
      larkBinary,
      larkProfile: state.feishu_profile,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Single-card delivery (Scheme A): when a running progress Card 1 already exists (`feishu_message_id`),
 * patch it IN PLACE into the full final report/error card so one CI run produces only 1 Feishu card
 * from start to finish. Falls back to `sendFeishuCard` only if no Card 1 exists or patching fails.
 */
async function deliverFinalFeishuCard(
  state: StagedSessionState,
  card: Record<string, unknown>,
  larkBinary?: string,
): Promise<{ sent: boolean; mode: 'patched' | 'sent' | 'none' }> {
  if (state.feishu_message_id) {
    try {
      await patchFeishuMessageCard({
        messageId: state.feishu_message_id,
        card,
        larkBinary,
        larkProfile: state.feishu_profile,
      })
      return { sent: true, mode: 'patched' }
    } catch {
      // Fall through to sendFeishuCard so the final report is never dropped.
    }
  }
  if (state.feishu_target) {
    try {
      const msgId = await sendFeishuCard({
        target: state.feishu_target,
        card,
        larkBinary,
        larkProfile: state.feishu_profile,
      })
      if (msgId) state.feishu_message_id = msgId
      return { sent: true, mode: 'sent' }
    } catch {
      return { sent: false, mode: 'none' }
    }
  }
  return { sent: false, mode: 'none' }
}

/**
 * Supersede any earlier unfinished sessions for the same repo#pr when a new run starts:
 * - Patches zombie blue progress cards (e.g. runs cancelled mid-Prepare-Workspace before Report ran)
 *   in place to grey `⚪ Cancelled (Superseded)` so no stale "排队中" cards remain in Feishu.
 * - Cleans up abandoned worktrees immediately instead of waiting for 24h GC.
 */
export async function supersedeOpenSessionsForPr(params: {
  stateDir: string
  repo: string
  prNumber: number
  currentSessionId: string
  larkBinary?: string
}): Promise<string[]> {
  const sessionsRoot = join(params.stateDir, 'sessions')
  const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
  const supersededIds: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === params.currentSessionId) continue
    const prevFile = join(sessionsRoot, entry.name, 'session.json')
    let prev: StagedSessionState
    try {
      prev = JSON.parse(await readFile(prevFile, 'utf8')) as StagedSessionState
    } catch {
      continue
    }
    if (prev.repo !== params.repo || prev.pr?.number !== params.prNumber) continue
    if (prev.feishu_finalized === true) continue
    // Protect legacy sessions created before `feishu_finalized` existed that already completed Recheck.
    if (prev.feishu_finalized === undefined && prev.recheck_result) continue

    for (const p of prev.stage_progress ?? []) {
      if (p.status === 'running' || p.status === 'pending') {
        p.status = 'skipped'
        p.detail = '已被新运行替代'
      }
    }
    if (prev.feishu_message_id) {
      await syncFeishuProgressCard(
        prev,
        {
          title: `⚪ PR #${prev.pr.number} Cancelled (Superseded) · ${prev.repo.split('/').pop()}`,
          template: 'grey',
        },
        params.larkBinary,
      )
    }
    prev.feishu_finalized = true
    await atomicWriteSession(prevFile, prev).catch(() => {})
    if (prev.work_root) {
      await rm(prev.work_root, { recursive: true, force: true }).catch(() => {})
    }
    supersededIds.push(entry.name)
  }
  return supersededIds
}

async function upsertSessionCheck(
  state: StagedSessionState,
  params: {
    context: string
    state: 'pending' | 'success' | 'failure' | 'error'
    description: string
    targetUrl?: string
    checkStatus?: 'queued' | 'in_progress' | 'completed'
    checkConclusion?: 'success' | 'failure' | 'neutral' | 'skipped' | 'action_required'
  },
): Promise<void> {
  if (!state.publish_status) return
  const appClient = getGitHubAppClient(state.state_dir)
  if (appClient) {
    const status = params.checkStatus ?? (params.state === 'pending' ? 'in_progress' : 'completed')
    const conclusion = status === 'completed'
      ? (params.checkConclusion ?? (params.state === 'success' ? 'success' : params.state === 'failure' ? 'failure' : 'action_required'))
      : undefined
    try {
      const res = await appClient.upsertCheckRun({
        repo: state.pr.repo,
        name: params.context,
        headSha: state.pr.headSha,
        checkRunId: state.check_run_ids[params.context],
        status,
        conclusion,
        detailsUrl: params.targetUrl ?? state.pr.url,
        title: params.description,
        summary: params.description,
      })
      state.check_run_ids[params.context] = res.id
      if (res.htmlUrl) state.check_run_urls[params.context] = res.htmlUrl
    } catch {
      // Fall through to commit status
    }
    if (params.context !== state.gate_context && params.context !== state.active_judge_context) return
  }
  await publishCommitStatus({
    repo: state.pr.repo,
    sha: state.pr.headSha,
    context: params.context,
    state: params.state,
    description: params.description,
    targetUrl: params.targetUrl ?? state.pr.url,
    stateDir: state.state_dir,
  }).catch(() => {})
}

function buildReviewOptionsFromSession(state: StagedSessionState): DevilReviewOptions {
  const prBackground: PrBackground = {
    number: state.pr.number,
    title: state.pr.title,
    body: state.pr.body,
    author: state.pr.author,
    url: state.pr.url,
  }
  return {
    repoPath: state.bare_repo_path,
    baseRef: state.base_sha,
    headRef: state.head_sha,
    outputDir: state.output_dir,
    mode: state.mode,
    backend: state.resolution.backend,
    agyBinary: state.resolution.agyBinary,
    codexBinary: state.resolution.codexBinary,
    codexUseLocalLogin: state.resolution.codexUseLocalLogin,
    apiKey: state.resolution.backend === 'openai-agent' ? process.env.OPENAI_API_KEY : undefined,
    apiBaseUrl: process.env.OPENAI_BASE_URL,
    geminiApiKey: state.resolution.backend === 'gemini-agent' ? process.env.GEMINI_API_KEY : undefined,
    geminiApiBaseUrl: process.env.GEMINI_API_BASE_URL,
    prosecutorModel: state.resolution.prosecutorModel,
    prosecutorReasoningEffort: state.resolution.prosecutorEffort,
    judgeModel: state.resolution.judgeModel,
    judgeReasoningEffort: state.resolution.judgeEffort,
    prBackground,
    priorFindings: state.prior_findings,
    concurrency: state.concurrency,
    timeoutMs: state.timeout_ms,
  }
}

export async function runPrPlanSession(options: {
  repo: string
  prNumber: number
  sessionId: string
  channel: ReviewChannelId
  mode?: DevilMode
  publishStatus?: boolean
  autoMerge?: boolean
  expectedHeadSha?: string
  expectedBaseSha?: string
  expectedBaseRef?: string
  requireGitHubApp?: boolean
  ignoreSelfCheck?: string
  triggerLabel?: string
  statusContext?: string
  concurrency?: number
  timeoutMs?: number
  stateDir?: string
  feishuTarget?: FeishuTarget
  feishuProfile?: string
  actionsRunUrl?: string
  githubOutputPath?: string
}): Promise<{
  sessionId: string
  stageCount: number
  stages: Array<{ index: number; id: string; name: string; stepCount: number }>
  judgeName: string
  channelLabel: string
  awaitingPaidApproval?: boolean
}> {
  const startedMs = Date.now()
  const stateDir = options.stateDir ?? defaultStateDir()
  const ledgerPath = join(stateDir, 'quota-ledger.json')
  const appClient = getGitHubAppClient(stateDir)
  if (options.requireGitHubApp && !appClient) {
    throw new Error('github_app_required: 已启用 --require-github-app，但未配置有效的 DEVIL_CI_GITHUB_APP_ID / 私钥，禁止回退个人 gh 账号')
  }
  const authMode: 'github-app' | 'gh-cli' = appClient ? 'github-app' : 'gh-cli'

  const [pr, quotaBefore, existingComment] = await Promise.all([
    fetchPrMetadata(options.repo, options.prNumber, stateDir),
    inspectLocalQuota({ ledgerPath }),
    fetchExistingDevilComment(options.repo, options.prNumber, stateDir).catch(() => null),
  ])

  if (options.expectedHeadSha && pr.headSha !== options.expectedHeadSha) {
    throw new Error(`stale_pr_head_mismatch: 工作流事件提交 ${options.expectedHeadSha.slice(0, 7)} 与当前 PR head ${pr.headSha.slice(0, 7)} 不一致`)
  }
  if (options.expectedBaseRef && pr.baseRefName !== options.expectedBaseRef) {
    throw new Error(`stale_pr_base_ref_mismatch: 工作流事件目标分支 ${options.expectedBaseRef} 与当前 PR base ${pr.baseRefName} 不一致`)
  }
  if (options.expectedBaseSha && pr.baseSha !== options.expectedBaseSha) {
    throw new Error(`stale_pr_base_mismatch: 工作流事件基线 ${options.expectedBaseSha.slice(0, 7)} 与当前 PR base ${pr.baseSha.slice(0, 7)} 不一致`)
  }

  let resolution: ChannelResolution
  try {
    resolution = resolveChannelConfig(options.channel, quotaBefore)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('no_free_channel_available') && options.feishuTarget) {
      const mergePolicy = await fetchBaseLockedMergePolicy(pr.repo, pr.baseSha, stateDir)
      await sendFeishuCard({
        target: options.feishuTarget,
        larkProfile: options.feishuProfile,
        card: buildApprovalCard({
          pr,
          quota: quotaBefore,
          mergePolicy,
          degradedReason: quotaBefore.recommendedFreeReason,
        }),
      }).catch(() => {})
    }
    throw err
  }

  const bareRepoPath = await ensureBareRepoCache(pr.repo, pr.baseSha, pr.headSha, stateDir, appClient)
  await pruneStaleSessions(stateDir).catch(() => {})
  const { sessionDir, sessionFile } = resolveSessionPath(options.sessionId, stateDir)
  await rm(sessionDir, { recursive: true, force: true }).catch(() => {})
  const outputDir = join(sessionDir, 'output')
  const workRoot = join(sessionDir, 'work')
  const evidenceDir = join(outputDir, 'evidence')
  await Promise.all([
    mkdir(outputDir, { recursive: true, mode: 0o700 }),
    mkdir(workRoot, { recursive: true, mode: 0o700 }),
    mkdir(evidenceDir, { recursive: true, mode: 0o700 }),
  ])

  const workspace = await prepareReviewWorkspace({
    repoPath: bareRepoPath,
    baseRef: pr.baseSha,
    headRef: pr.headSha,
    workRoot,
  })

  try {
    const loadedPipeline = await loadBaseLockedPipeline({
      repoPath: bareRepoPath,
      baseSha: workspace.baseSha,
    })
    const effectiveMode: DevilMode = loadedPipeline.pipeline?.mode ?? options.mode ?? 'nightmare'
    const mergePolicy: PipelineMergePolicy = loadedPipeline.pipeline?.merge
      ? { ...loadedPipeline.pipeline.merge }
      : { ...DEFAULT_MERGE_POLICY }
    const priorFindings: PriorFinding[] = existingComment
      ? extractPriorFindingsFromComment(existingComment.body)
      : []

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

    const stages: StagedPlanStage[] = []
    if (loadedPipeline.pipeline) {
      const pipeline = loadedPipeline.pipeline
      const knownStepIds = new Set(pipeline.stages.flatMap((st) => st.steps.map((sp) => sp.id)))
      const orphanPriors = priorFindings.filter((p) => !knownStepIds.has(p.lane))
      let orphanAttached = false
      const hasNonHybridStep = pipeline.stages.some((st) => st.steps.some((sp) => !isHybridBuiltin(sp.uses)))

      for (const st of pipeline.stages) {
        const stageShards: ReviewTaskShard[] = []
        const stepIds: string[] = []
        const stepNames: string[] = []
        for (const step of st.steps) {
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
          stepIds.push(step.id)
          stepNames.push(step.name)
          const buckets = partitionPaths(effectivePaths, 25, 4)
          buckets.forEach((assignedPaths, shardIndex) => {
            const pathSet = new Set(assignedPaths)
            const shardPriors = stepPriors.filter((p) => pathSet.has(p.path) || shardIndex === 0)
            stageShards.push({
              lane: step.id,
              stepName: step.name,
              stageId: st.id,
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
        if (stageShards.length > 0) {
          stages.push({
            index: stages.length,
            id: st.id,
            name: st.name,
            failFast: st.failFast,
            stepIds,
            stepNames,
            shards: stageShards,
          })
        }
      }
    } else {
      const legacyShards = buildReviewPlan({
        changedPaths: workspace.changedPaths,
        mode: effectiveMode,
        hasPrBackground: Boolean(pr.title || pr.body),
        priorFindings,
      })
      if (legacyShards.length > 0) {
        stages.push({
          index: 0,
          id: 'legacy-review',
          name: 'Devil CI Core Review',
          failFast: false,
          stepIds: [...new Set(legacyShards.map((s) => s.lane))],
          stepNames: [...new Set(legacyShards.map((s) => s.stepName ?? s.lane))],
          shards: legacyShards,
        })
      }
    }

    const judgeName = loadedPipeline.pipeline?.judgeName ?? '6. Judge & Gate'
    const gateContext = options.statusContext ?? DEFAULT_GATE_CONTEXT
    const activeJudgeContext = stepStatusContext(judgeName)
    const quotaReason = options.channel === 'auto-free'
      ? quotaBefore.recommendedFreeReason
      : quotaBefore.recommendedReason

    const stageProgress: RunningStageProgress[] = [
      ...stages.map((st) => ({
        id: st.id,
        name: st.name,
        status: 'pending' as const,
      })),
      {
        id: 'judge',
        name: judgeName,
        status: 'pending' as const,
      },
    ]

    const sessionState: StagedSessionState = {
      schema_version: 1,
      session_id: options.sessionId,
      created_at: new Date().toISOString(),
      started_ms: startedMs,
      state_dir: stateDir,
      session_dir: sessionDir,
      output_dir: outputDir,
      work_root: workRoot,
      evidence_dir: evidenceDir,
      bare_repo_path: bareRepoPath,
      checkout_dir: workspace.checkoutDir,
      repo: pr.repo,
      pr,
      mode: effectiveMode,
      channel: options.channel,
      resolution,
      quota_reason: quotaReason,
      merge_policy: mergePolicy,
      auth_mode: authMode,
      publish_status: options.publishStatus === true,
      require_github_app: options.requireGitHubApp === true,
      auto_merge_flag: options.autoMerge === true,
      ignore_self_check: options.ignoreSelfCheck,
      trigger_label: options.triggerLabel ?? 'Self-Hosted Actions · Staged Pipeline',
      actions_run_url: options.actionsRunUrl,
      gate_context: gateContext,
      active_judge_context: activeJudgeContext,
      judge_name: judgeName,
      pipeline_path: loadedPipeline.pipeline?.sourcePath ?? null,
      rules_path: workspace.rulesPath,
      base_sha: workspace.baseSha,
      head_sha: workspace.headSha,
      merge_base_sha: workspace.mergeBaseSha,
      review_tree_sha: workspace.reviewTreeSha,
      rules_sha256: envCtx.rulesSha256,
      context_sha256: envCtx.contextSha256,
      merged_rules: envCtx.mergedRules,
      changed_paths: workspace.changedPaths,
      target_only_paths: workspace.targetOnlyPaths,
      prior_findings: priorFindings,
      existing_comment_rounds: existingComment?.roundCount ?? 0,
      change_profile_summary: changeProfileSummary,
      commit_timeline_summary: commitTimelineSummary,
      nearby_docs_summary: nearbyDocsSummary,
      concurrency: options.concurrency ?? (resolution.backend === 'agy' ? 2 : 4),
      timeout_ms: options.timeoutMs ?? 600_000,
      stages,
      stage_progress: stageProgress,
      check_run_ids: {},
      check_run_urls: {},
      feishu_target: options.feishuTarget,
      feishu_profile: options.feishuProfile,
      completed_stages: [],
      lane_records: [],
      errors: [],
      pre_adjudications: {},
      pre_judge_usages: [],
      fail_fast_stopped_stage: null,
    }

    // Publish Plan ✅ and queue step Check Runs on GitHub
    const totalStepCount = stages.reduce((sum, st) => sum + st.stepIds.length, 0)
    await upsertSessionCheck(sessionState, {
      context: STAGE_STATUS_CONTEXTS.plan,
      state: 'success',
      checkStatus: 'completed',
      checkConclusion: 'success',
      description: `${workspace.changedPaths.length} file(s) · ${stages.length} stage(s) · ${totalStepCount} step(s)`,
    })
    for (const st of stages) {
      for (const spName of st.stepNames) {
        await upsertSessionCheck(sessionState, {
          context: stepStatusContext(spName),
          state: 'pending',
          checkStatus: 'queued',
          description: `Queued (${resolution.label})`,
        })
      }
    }
    await upsertSessionCheck(sessionState, {
      context: activeJudgeContext,
      state: 'pending',
      checkStatus: 'queued',
      description: `Waiting for ${stages.length} stage(s)...`,
    })
    if (activeJudgeContext !== gateContext) {
      await upsertSessionCheck(sessionState, {
        context: gateContext,
        state: 'pending',
        checkStatus: 'in_progress',
        description: `Running ${stages.length} stage(s) via ${resolution.label}...`,
      })
    }

    // Grey out any earlier unfinished progress cards for the same repo#pr (zombie cards from runs
    // cancelled mid-Prepare-Workspace) before posting this run's single live card.
    await supersedeOpenSessionsForPr({
      stateDir,
      repo: pr.repo,
      prNumber: pr.number,
      currentSessionId: options.sessionId,
    }).catch(() => {})

    // Send Feishu Card 1 (single card per run: updated in place per stage and transformed in place into final report)
    if (options.feishuTarget) {
      const msgId = await sendFeishuCard({
        target: options.feishuTarget,
        larkProfile: options.feishuProfile,
        card: buildRunningCard({
          repo: pr.repo,
          prNumber: pr.number,
          prTitle: pr.title,
          prAuthor: pr.author,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          headSha: pr.headSha,
          channelLabel: resolution.label,
          channelTier: resolution.tier,
          autoDispatched: true,
          triggerLabel: sessionState.trigger_label,
          quotaReason,
          mergePolicy,
          actionsRunUrl: options.actionsRunUrl,
          prUrl: pr.url,
          stageProgress,
        }),
      }).catch(() => undefined)
      if (msgId) {
        sessionState.feishu_message_id = msgId
        sessionState.feishu_finalized = false
      }
    }

    await atomicWriteSession(sessionFile, sessionState)

    // Write GitHub Actions outputs if requested (both unified stages_matrix JSON and legacy has_stage_1..6)
    const ghOut = options.githubOutputPath ?? process.env.GITHUB_OUTPUT
    if (ghOut) {
      const stagesMatrix = stages.map((st) => ({
        index: st.index,
        id: st.id,
        name: st.name,
      }))
      const lines = [
        `session_id=${options.sessionId}`,
        `stage_count=${stages.length}`,
        `has_stages=${stages.length > 0 ? 'true' : 'false'}`,
        `stages_matrix=${JSON.stringify(stagesMatrix)}`,
        `auto_merge=${mergePolicy.auto ? 'true' : 'false'}`,
        `channel_label=${resolution.label}`,
        `judge_name=${judgeName}`,
      ]
      for (let i = 0; i < 8; i += 1) {
        const st = stages[i]
        lines.push(`has_stage_${i + 1}=${st ? 'true' : 'false'}`)
        lines.push(`stage_${i + 1}_id=${st?.id ?? ''}`)
        lines.push(`stage_${i + 1}_name=${st?.name ?? ''}`)
      }
      await appendFile(ghOut, lines.join('\n') + '\n', 'utf8')
    }

    return {
      sessionId: options.sessionId,
      stageCount: stages.length,
      stages: stages.map((st) => ({
        index: st.index,
        id: st.id,
        name: st.name,
        stepCount: st.stepIds.length,
      })),
      judgeName,
      channelLabel: resolution.label,
    }
  } catch (err) {
    await workspace.cleanup().catch(() => {})
    await rm(sessionDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

/**
 * Lazy Recovery: verifies `state.checkout_dir` still exists before a staged job reads it.
 * If a prior attempt cleaned up `work_root` and GitHub Actions ran "Re-run failed jobs"
 * reusing the cached `session_id`, transparently rebuilds the exact frozen test-merge worktree
 * from `base_sha` + `head_sha` and asserts `review_tree_sha` matches identically (Fail-Closed).
 */
export async function ensureSessionCheckout(
  state: StagedSessionState,
  sessionFile: string,
): Promise<{ recovered: boolean }> {
  try {
    await access(state.checkout_dir)
    return { recovered: false }
  } catch {
    // Missing checkout directory -> lazily rebuild from frozen SHAs.
  }

  const appClient = getGitHubAppClient(state.state_dir)
  await ensureBareRepoCache(state.pr.repo, state.base_sha, state.head_sha, state.state_dir, appClient).catch(() => {})
  await mkdir(state.work_root, { recursive: true, mode: 0o700 })
  const rebuilt = await prepareReviewWorkspace({
    repoPath: state.bare_repo_path,
    baseRef: state.base_sha,
    headRef: state.head_sha,
    workRoot: state.work_root,
    rulesPath: state.rules_path ?? undefined,
  })
  if (rebuilt.reviewTreeSha !== state.review_tree_sha) {
    await rebuilt.cleanup().catch(() => {})
    throw new Error(
      `lazy_recovery_tree_mismatch: 重建合入树指纹不一致 (${rebuilt.reviewTreeSha.slice(0, 12)} != ${state.review_tree_sha.slice(0, 12)})，按 Fail-Closed 拒绝继续`,
    )
  }
  state.checkout_dir = rebuilt.checkoutDir
  await atomicWriteSession(sessionFile, state)
  return { recovered: true }
}

export async function runPrStageSession(options: {
  sessionId: string
  stageIndex: number
  stateDir?: string
}): Promise<{
  status: 'passed' | 'blocked' | 'error' | 'skipped'
  stageId: string
  stageName: string
  blockingCount: number
  errorCount: number
  durationMs: number
}> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const { state, sessionFile } = await readSessionState(options.sessionId, stateDir)
  const stage = state.stages[options.stageIndex]
  if (!stage) {
    return {
      status: 'skipped',
      stageId: `stage-${options.stageIndex}`,
      stageName: `Stage ${options.stageIndex + 1}`,
      blockingCount: 0,
      errorCount: 0,
      durationMs: 0,
    }
  }

  // Support idempotent "Re-run failed jobs": if this stage previously failed or triggered fail_fast,
  // clear its stale records/errors and any downstream skipped records so Attempt 2 starts clean.
  const isRerunOfStage = state.completed_stages.includes(options.stageIndex)
  if (isRerunOfStage) {
    const affectedStageIds = new Set(state.stages.slice(options.stageIndex).map((s) => s.id))
    const affectedStepIds = new Set(state.stages.slice(options.stageIndex).flatMap((s) => s.stepIds))
    state.completed_stages = state.completed_stages.filter((idx) => idx < options.stageIndex)
    state.lane_records = state.lane_records.filter(
      (rec) => !(rec.stageId ? affectedStageIds.has(rec.stageId) : affectedStepIds.has(rec.lane)),
    )
    state.errors = state.errors.filter((err) => {
      for (const stepId of affectedStepIds) {
        if (err.startsWith(`prosecutor-${stepId}-`)) return false
      }
      for (const stId of affectedStageIds) {
        if (err.startsWith(`judge-${stId}:`)) return false
      }
      return true
    })
    if (state.fail_fast_stopped_stage && state.stages.slice(options.stageIndex).some((s) => s.name === state.fail_fast_stopped_stage)) {
      state.fail_fast_stopped_stage = null
    }
    state.recheck_result = undefined
    state.merge_result = undefined
    state.merged_at = undefined
    for (const st of state.stages.slice(options.stageIndex)) {
      const p = state.stage_progress.find((item) => item.id === st.id)
      if (p) {
        p.status = 'pending'
        p.durationMs = undefined
        p.detail = undefined
      }
    }
  } else if (state.fail_fast_stopped_stage) {
    return {
      status: 'skipped',
      stageId: stage.id,
      stageName: stage.name,
      blockingCount: 0,
      errorCount: 0,
      durationMs: 0,
    }
  }

  await ensureSessionCheckout(state, sessionFile)

  const stageStarted = Date.now()
  const progEntry = state.stage_progress.find((p) => p.id === stage.id)
  if (progEntry) {
    progEntry.status = 'running'
    progEntry.detail = `${stage.stepIds.length} 项并行审查中`
  }
  await atomicWriteSession(sessionFile, state)
  await syncFeishuProgressCard(state)

  const workspaceStub = {
    repoPath: state.bare_repo_path,
    checkoutDir: state.checkout_dir,
    baseSha: state.base_sha,
    headSha: state.head_sha,
    mergeBaseSha: state.merge_base_sha,
    reviewTreeSha: state.review_tree_sha,
    changedPaths: state.changed_paths,
    targetOnlyPaths: state.target_only_paths,
    rulesPath: state.rules_path,
    baseRulesText: null,
    cleanup: async () => {},
  }

  const envCtx = {
    mergedRules: state.merged_rules,
    rulesSha256: state.rules_sha256,
    contextSha256: state.context_sha256,
  }

  const baseReviewOptions = buildReviewOptionsFromSession(state)
  baseReviewOptions.onStageEvent = async (ev) => {
    if (ev.type === 'lane_start') {
      await upsertSessionCheck(state, {
        context: stepStatusContext(ev.stepName),
        state: 'pending',
        checkStatus: 'in_progress',
        description: `Running via ${state.resolution.label}...`,
      })
    } else if (ev.type === 'lane_done') {
      const sec = (ev.durationMs / 1000).toFixed(0)
      await upsertSessionCheck(state, {
        context: stepStatusContext(ev.stepName),
        state: ev.ok ? 'success' : 'error',
        checkStatus: 'completed',
        checkConclusion: ev.ok ? 'success' : 'failure',
        description: ev.ok
          ? `${ev.reviewed}/${ev.assigned} paths · ${ev.findings} finding(s) (${sec}s)`
          : `Failed: ${(ev.error ?? 'unknown error').slice(0, 100)}`,
      })
    }
  }

  const beforeFingerprint = await captureWorkspaceFingerprint(state.checkout_dir)
  const stageRes = await executeShards(
    stage.shards,
    workspaceStub,
    envCtx,
    baseReviewOptions,
    state.work_root,
    state.evidence_dir,
    {
      changeProfileSummary: state.change_profile_summary,
      commitTimelineSummary: state.commit_timeline_summary,
      nearbyDocsSummary: state.nearby_docs_summary,
    },
  )

  state.lane_records.push(...stageRes.records)
  state.errors.push(...stageRes.errors)
  for (const adj of stageRes.autoAdjudications) {
    state.pre_adjudications[adj.finding_id] = adj
  }

  let stageStatus: 'passed' | 'blocked' | 'error' = stageRes.errors.length > 0 ? 'error' : 'passed'
  let stageBlockingCount = 0
  const stageErrorCount = stageRes.errors.length

  if (stage.failFast) {
    const stageCandidates: Array<{ lane: ReviewLane; finding: Finding }> = []
    for (const rec of stageRes.records) {
      if (!rec.report) continue
      for (const f of rec.report.findings) {
        if (isCandidateForJudge(f, state.mode)) {
          stageCandidates.push({ lane: rec.lane, finding: f })
        }
      }
    }

    let stageHasBlocking = stageRes.errors.length > 0
      || stageCandidates.some((item) => {
        const adj = state.pre_adjudications[item.finding.id]
        return adj ? evaluateFindingDecision(item, adj, state.mode).blocking : false
      })

    const unjudgedCandidates = stageCandidates.filter((c) => !state.pre_adjudications[c.finding.id])
    if (!stageHasBlocking && unjudgedCandidates.length > 0) {
      const judgeOutJson = join(state.evidence_dir, `judge-stage-${stage.id}.report.json`)
      const stageJudgeTicket = await createSubmitTicket({
        label: `judge-${stage.id}`,
        outputJsonPath: judgeOutJson,
        maxAttempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
        expected: {
          kind: 'judge',
          rulesSha256: state.rules_sha256,
          contextSha256: state.context_sha256,
          candidateIds: unjudgedCandidates.map((c) => c.finding.id),
        },
      })
      const judgePrompt = buildJudgePrompt({
        mode: state.mode,
        baseSha: state.base_sha,
        headSha: state.head_sha,
        mergeBaseSha: state.merge_base_sha,
        rulesSha256: state.rules_sha256,
        contextSha256: state.context_sha256,
        mergedRules: state.merged_rules,
        prBackground: baseReviewOptions.prBackground,
        commitTimelineSummary: state.commit_timeline_summary,
        candidates: unjudgedCandidates,
        submitTicketId: stageJudgeTicket.ticket_id,
        maxSubmitAttempts: stageJudgeTicket.max_attempts,
      })
      try {
        const judgeExec = await invokeReadOnlyReviewer({
          options: baseReviewOptions,
          checkoutDir: state.checkout_dir,
          workDir: join(state.work_root, `judge-${stage.id}`),
          schemaPath: JUDGE_SCHEMA,
          outputJsonPath: judgeOutJson,
          prompt: judgePrompt,
          model: baseReviewOptions.judgeModel ?? baseReviewOptions.prosecutorModel,
          reasoningEffort: baseReviewOptions.judgeReasoningEffort ?? 'high',
          label: `judge-${stage.id}`,
          defaultBaseSha: state.merge_base_sha,
          defaultHeadSha: state.head_sha,
          submitTicket: stageJudgeTicket,
        })
        state.pre_judge_usages.push(judgeExec.usage)
        const postJudgeFp = await captureWorkspaceFingerprint(state.checkout_dir)
        if (!fingerprintsEqual(beforeFingerprint, postJudgeFp)) {
          throw new Error('reviewer_modified_checkout: 阶段二审法官越过只读沙箱修改了工作区文件')
        }
        const validated = validateJudgeReport(judgeExec.rawJson, {
          rulesSha256: state.rules_sha256,
          contextSha256: state.context_sha256,
          candidateIds: unjudgedCandidates.map((c) => c.finding.id),
        })
        for (const adj of validated.adjudications) {
          state.pre_adjudications[adj.finding_id] = adj
        }
        stageBlockingCount = stageCandidates.filter((item) => {
          const adj = state.pre_adjudications[item.finding.id] ?? null
          return evaluateFindingDecision(item, adj, state.mode).blocking
        }).length
        stageHasBlocking = stageBlockingCount > 0
      } catch (err: unknown) {
        state.errors.push(`judge-${stage.id}: ${err instanceof Error ? err.message : String(err)}`)
        stageStatus = 'error'
        stageHasBlocking = true
      } finally {
        await cleanupSubmitTicket(stageJudgeTicket.ticket_id)
      }
    } else {
      stageBlockingCount = stageCandidates.filter((item) => {
        const adj = state.pre_adjudications[item.finding.id]
        return adj ? evaluateFindingDecision(item, adj, state.mode).blocking : false
      }).length
    }

    if (stageStatus !== 'error' && stageBlockingCount > 0) {
      stageStatus = 'blocked'
    }

    if (stageHasBlocking) {
      state.fail_fast_stopped_stage = stage.name
      for (let rem = options.stageIndex + 1; rem < state.stages.length; rem += 1) {
        const remStage = state.stages[rem]!
        const remProg = state.stage_progress.find((p) => p.id === remStage.id)
        if (remProg) {
          remProg.status = 'skipped'
          remProg.detail = `fail_fast at ${stage.name}`
        }
        const seenSkip = new Set<string>()
        for (const remShard of remStage.shards) {
          state.lane_records.push({
            lane: remShard.lane,
            stepName: remShard.stepName,
            stageId: remStage.id,
            shardIndex: remShard.shardIndex,
            status: 'skipped',
            assignedPaths: remShard.assignedPaths,
            reviewedPaths: [],
            durationMs: 0,
          })
          if (!seenSkip.has(remShard.lane)) {
            seenSkip.add(remShard.lane)
            await upsertSessionCheck(state, {
              context: stepStatusContext(remShard.stepName ?? remShard.lane),
              state: 'success',
              checkStatus: 'completed',
              checkConclusion: 'skipped',
              description: `Skipped (fail-fast stopped at ${stage.name})`,
            })
          }
        }
      }
    }
  }

  const durationMs = Date.now() - stageStarted
  state.completed_stages.push(options.stageIndex)
  if (progEntry) {
    progEntry.status = stageStatus
    progEntry.durationMs = durationMs
    progEntry.detail = stageStatus === 'passed'
      ? '0 阻断'
      : stageStatus === 'blocked'
        ? `${stageBlockingCount} 阻断`
        : `${Math.max(1, stageErrorCount)} 项执行异常`
  }
  await atomicWriteSession(sessionFile, state)
  await syncFeishuProgressCard(state)

  return {
    status: stageStatus,
    stageId: stage.id,
    stageName: stage.name,
    blockingCount: stageBlockingCount,
    errorCount: stageErrorCount,
    durationMs,
  }
}

/**
 * Decoupled Step 5 (`Recheck`): independent Layer 2 adjudication, PR review comment,
 * GitHub Check Run inline annotations, and commit status gate (does NOT merge or send Card 2).
 */
export async function runPrRecheckSession(options: {
  sessionId: string
  stateDir?: string
}): Promise<{
  verdict: DevilVerdict
  commentUrl?: string
  checkRunUrl?: string
  reportPath: string
}> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const ledgerPath = join(stateDir, 'quota-ledger.json')
  const { state, sessionFile } = await readSessionState(options.sessionId, stateDir)
  await ensureSessionCheckout(state, sessionFile)
  const judgeStarted = Date.now()

  const judgeProg = state.stage_progress.find((p) => p.id === 'judge')
  if (judgeProg) {
    judgeProg.status = 'running'
    judgeProg.detail = '二审终裁与批注发布中'
  }
  await atomicWriteSession(sessionFile, state)
  await syncFeishuProgressCard(state)

  const workspaceStub = {
    repoPath: state.bare_repo_path,
    checkoutDir: state.checkout_dir,
    baseSha: state.base_sha,
    headSha: state.head_sha,
    mergeBaseSha: state.merge_base_sha,
    reviewTreeSha: state.review_tree_sha,
    changedPaths: state.changed_paths,
    targetOnlyPaths: state.target_only_paths,
    rulesPath: state.rules_path,
    baseRulesText: null,
    cleanup: async () => {},
  }

  const envCtx = {
    mergedRules: state.merged_rules,
    rulesSha256: state.rules_sha256,
    contextSha256: state.context_sha256,
  }

  const reviewOptions = buildReviewOptionsFromSession(state)
  const preAdjMap = new Map<string, JudgeAdjudication>(Object.entries(state.pre_adjudications))

  // Fail-Closed guard: if fail_fast did NOT stop early, every planned stage MUST have completed.
  if (!state.fail_fast_stopped_stage) {
    const completedSet = new Set(state.completed_stages)
    for (const st of state.stages) {
      if (!completedSet.has(st.index)) {
        state.errors.push(`missing_stage_execution: Stage ${st.index + 1} (${st.name}) 未完成执行，按 Fail-Closed 阻断`)
      }
    }
  }

  const verdict = await runJudgeAndFinalize({
    started: state.started_ms,
    outputDir: state.output_dir,
    workRoot: state.work_root,
    evidenceDir: state.evidence_dir,
    workspace: workspaceStub,
    envCtx,
    options: reviewOptions,
    laneRecords: state.lane_records,
    errors: state.errors,
    pipelinePath: state.pipeline_path,
    failFastStoppedStage: state.fail_fast_stopped_stage,
    judgeName: state.judge_name,
    commitTimelineSummary: state.commit_timeline_summary,
    preAdjudications: preAdjMap,
    preJudgeUsages: state.pre_judge_usages,
  })

  const judgeDurationMs = Date.now() - judgeStarted
  const reportPath = join(state.output_dir, 'summary.md')
  const reportMarkdown = await readFile(reportPath, 'utf8')

  const hitRateLimit = verdict.errors.some((e) => /429|rate.?limit|quota/i.test(e))
  await recordChannelRun({
    channel: state.resolution.channel,
    estimatedCostUsd: verdict.total_usage.estimated_cost_usd,
    rateLimited: hitRateLimit,
    ledgerPath,
  })

  const appClient = getGitHubAppClient(stateDir)
  let commentUrl: string | undefined
  let checkRunUrl: string | undefined

  if (state.publish_status) {
    const roundNum = state.existing_comment_rounds + 1
    const headerNote = `> 第 **${roundNum}** 轮魔鬼审阅 · 提交 \`${state.pr.headSha.slice(0, 7)}\` · 引擎：**${state.resolution.label}**（${state.trigger_label}）\n\n`
    commentUrl = await publishPrComment(state.pr.repo, state.pr.number, headerNote + reportMarkdown, stateDir)
    const statusState: 'success' | 'failure' | 'error' = verdict.conclusion === 'pass'
      ? 'success'
      : verdict.conclusion === 'blocked'
        ? 'failure'
        : 'error'
    const desc = verdict.conclusion === 'pass'
      ? `Devil CI passed via ${state.resolution.label}`
      : verdict.conclusion === 'blocked'
        ? `Devil CI blocked: ${verdict.blocking_findings.length} blocking finding(s)`
        : `Devil CI error (${verdict.errors.length} error(s))`

    if (appClient) {
      try {
        const annotations = buildAnnotationsFromVerdict(verdict)
        const checkConclusion = verdict.conclusion === 'pass'
          ? 'success'
          : verdict.conclusion === 'blocked'
            ? 'failure'
            : 'action_required'
        const cr = await appClient.upsertCheckRun({
          repo: state.pr.repo,
          name: state.active_judge_context,
          headSha: state.pr.headSha,
          checkRunId: state.check_run_ids[state.active_judge_context],
          status: 'completed',
          conclusion: checkConclusion,
          detailsUrl: commentUrl,
          title: desc,
          summary: reportMarkdown,
          annotations,
        })
        state.check_run_ids[state.active_judge_context] = cr.id
        checkRunUrl = cr.htmlUrl
      } catch {
        // Non-fatal
      }
    }

    await publishCommitStatus({
      repo: state.pr.repo,
      sha: state.pr.headSha,
      state: statusState,
      description: desc,
      context: state.active_judge_context,
      targetUrl: checkRunUrl ?? commentUrl,
      stateDir,
    })
    if (state.active_judge_context !== state.gate_context) {
      await publishCommitStatus({
        repo: state.pr.repo,
        sha: state.pr.headSha,
        state: statusState,
        description: desc,
        context: state.gate_context,
        targetUrl: checkRunUrl ?? commentUrl,
        stateDir,
      })
    }
  }

  state.recheck_result = {
    verdict,
    report_path: reportPath,
    comment_url: commentUrl,
    check_run_url: checkRunUrl,
    judge_duration_ms: judgeDurationMs,
  }
  if (judgeProg) {
    judgeProg.status = verdict.conclusion === 'pass' ? 'passed' : verdict.conclusion === 'blocked' ? 'blocked' : 'error'
    judgeProg.durationMs = judgeDurationMs
    judgeProg.detail = verdict.conclusion === 'pass'
      ? '二审放行'
      : verdict.conclusion === 'blocked'
        ? `${verdict.blocking_findings.length} 阻断`
        : `${verdict.errors.length} 异常`
  }
  await atomicWriteSession(sessionFile, state)
  await syncFeishuProgressCard(state)

  return { verdict, commentUrl, checkRunUrl, reportPath }
}

/**
 * Decoupled Step 6 (`Auto Merge`): deterministic host-side merge triggered ONLY when Recheck passed
 * and base-locked `merge.auto == true`. Supports comma-separated `ignoreSelfCheck` (e.g. "Auto Merge,Report").
 */
export async function runPrMergeSession(options: {
  sessionId: string
  stateDir?: string
  ignoreSelfCheck?: string
}): Promise<{
  skipped: boolean
  mergeResult?: DeterministicMergeResult
  mergedAt?: string
}> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const { state, sessionFile } = await readSessionState(options.sessionId, stateDir)
  const recheck = state.recheck_result
  const shouldAutoMerge = state.auto_merge_flag || state.merge_policy.auto

  if (!shouldAutoMerge) {
    return { skipped: true }
  }
  if (
    !recheck
    || recheck.verdict.conclusion !== 'pass'
    || recheck.verdict.errors.length > 0
    || recheck.verdict.blocking_findings.length > 0
    || recheck.verdict.unresolved_prior_ids.length > 0
  ) {
    const refused: DeterministicMergeResult = {
      merged: false,
      message: 'Recheck 未放行或存在阻断/未结旧债，拒绝自动合并。',
      actor: state.auth_mode,
    }
    state.merge_result = refused
    await atomicWriteSession(sessionFile, state)
    return { skipped: false, mergeResult: refused }
  }

  const ignoreRaw = options.ignoreSelfCheck?.trim()
    || state.ignore_self_check?.trim()
    || process.env.DEVIL_CI_SELF_CHECK_NAME?.trim()
    || 'Auto Merge,Report'

  let mergeResult: DeterministicMergeResult
  let mergedAt: string | undefined
  try {
    mergeResult = await mergePrDeterministic({
      repo: state.pr.repo,
      prNumber: state.pr.number,
      expectedHeadSha: state.pr.headSha,
      expectedBaseRef: state.pr.baseRefName,
      expectedBaseSha: state.pr.baseSha,
      method: state.merge_policy.method,
      deleteBranch: state.merge_policy.deleteBranch,
      requireGitHubApp: state.require_github_app,
      ignoreInProgressCheckNames: parseCheckNameList(ignoreRaw),
      stateDir,
    })
    if (mergeResult.merged) mergedAt = new Date().toISOString()
  } catch (err: unknown) {
    mergeResult = {
      merged: false,
      message: `自动合并异常：${err instanceof Error ? err.message : String(err)}`,
      actor: state.auth_mode,
    }
  }

  state.merge_result = mergeResult
  state.merged_at = mergedAt
  await atomicWriteSession(sessionFile, state)
  return { skipped: false, mergeResult, mergedAt }
}

/**
 * Decoupled Step 7 (`Report`): ALWAYS finalizes the single Feishu card IN PLACE (transforming
 * the live progress Card 1 into the full crush-services-grade final report card, with fallback
 * to sending a new card only if Card 1 is missing or patch fails) and cleans up temporary worktree.
 */
export async function runPrReportSession(options: {
  sessionId: string
  stateDir?: string
  githubCiResult?: string
  cancelled?: boolean
  ignoreSelfCheck?: string
  larkBinary?: string
}): Promise<{
  sentFeishu: boolean
  feishuDeliveryMode?: 'patched' | 'sent' | 'none'
  conclusion: string
}> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const ledgerPath = join(stateDir, 'quota-ledger.json')
  const { state, sessionFile } = await readSessionState(options.sessionId, stateDir)
  let shouldCleanWorkRoot = false

  try {
    if (options.cancelled) {
      shouldCleanWorkRoot = true
      for (const p of state.stage_progress) {
        if (p.status === 'running' || p.status === 'pending') {
          p.status = 'skipped'
          p.detail = '已取消'
        }
      }
      const patched = await syncFeishuProgressCard(
        state,
        {
          title: `⚪ PR #${state.pr.number} Cancelled (Superseded) · ${state.pr.repo.split('/').pop()}`,
          template: 'grey',
        },
        options.larkBinary,
      )
      state.feishu_finalized = true
      await atomicWriteSession(sessionFile, state).catch(() => {})
      return {
        sentFeishu: patched,
        feishuDeliveryMode: patched ? 'patched' : 'none',
        conclusion: 'cancelled',
      }
    }

    const recheck = state.recheck_result
    const mergeResult = state.merge_result
    const mergedAt = state.merged_at
    const ignoreRaw = options.ignoreSelfCheck?.trim() || state.ignore_self_check?.trim()

    // Early abort before Recheck (e.g. GitHub CI unit tests failed):
    // Keep work_root for "Re-run failed jobs" (lazily GC'd after 24h by pruneStaleSessions).
    if (!recheck) {
      const reason = options.githubCiResult && options.githubCiResult !== 'success'
        ? `GitHub CI 基础门禁未通过（${options.githubCiResult}），已跳过 Devil CI AI 审阅`
        : '流程在 Recheck 前终止，未生成二审裁决'
      const delivery = await deliverFinalFeishuCard(
        state,
        buildErrorCard({
          repo: state.pr.repo,
          prNumber: state.pr.number,
          headSha: state.pr.headSha,
          channelLabel: state.resolution.label,
          errorMessage: reason,
          actionsRunUrl: state.actions_run_url,
        }),
        options.larkBinary,
      )
      state.feishu_finalized = true
      await atomicWriteSession(sessionFile, state).catch(() => {})
      return {
        sentFeishu: delivery.sent,
        feishuDeliveryMode: delivery.mode,
        conclusion: 'base_ci_failed',
      }
    }

    const { verdict, comment_url: commentUrl, check_run_url: checkRunUrl, judge_duration_ms: judgeDurationMs } = recheck
    // Only clean work_root immediately on terminal pass (or merged); on blocked/error keep work_root
    // for instant GitHub Actions "Re-run failed jobs" (lazily GC'd after 24h + lazily rebuilt if missing).
    shouldCleanWorkRoot = verdict.conclusion === 'pass'
    const judgeProg = state.stage_progress.find((p) => p.id === 'judge')
    if (judgeProg && verdict.conclusion === 'pass' && mergeResult?.merged) {
      judgeProg.detail = '已自动合并'
    }

    let delivery: { sent: boolean; mode: 'patched' | 'sent' | 'none' } = { sent: false, mode: 'none' }
    if (state.feishu_message_id || state.feishu_target) {
      const [baseChecks, quotaAfter] = await Promise.all([
        fetchBaseChecksForCommit({
          repo: state.pr.repo,
          headSha: state.pr.headSha,
          stateDir,
          ignoreSelfCheck: ignoreRaw,
        }),
        inspectLocalQuota({ ledgerPath }),
      ])

      const blockingByLane = new Map<string, number>()
      for (const b of verdict.blocking_findings) {
        blockingByLane.set(b.lane, (blockingByLane.get(b.lane) ?? 0) + 1)
      }
      const advisoryByLane = new Map<string, number>()
      for (const a of verdict.advisory_findings) {
        advisoryByLane.set(a.lane, (advisoryByLane.get(a.lane) ?? 0) + 1)
      }

      const stageSummaries: StageCardItem[] = state.stages.map((st) => {
        const stepIds = new Set(st.stepIds)
        const stageLanes = verdict.lanes.filter((l) => l.stageId === st.id || stepIds.has(l.lane))
        const allSkipped = stageLanes.length > 0 && stageLanes.every((l) => l.status === 'skipped')
        const anyFailed = stageLanes.some((l) => l.status === 'failed')
        let blockingCount = 0
        let advisoryCount = 0
        let maxDur = 0
        let firstBlockingUrl: string | undefined
        let firstStepUrl: string | undefined
        for (let i = 0; i < st.stepIds.length; i += 1) {
          const id = st.stepIds[i]!
          const spName = st.stepNames[i] ?? id
          const bCount = blockingByLane.get(id) ?? 0
          blockingCount += bCount
          advisoryCount += advisoryByLane.get(id) ?? 0
          const url = state.check_run_urls[stepStatusContext(spName)]
          if (url && !firstStepUrl) firstStepUrl = url
          if (bCount > 0 && url && !firstBlockingUrl) firstBlockingUrl = url
        }
        for (const l of stageLanes) {
          if (l.durationMs > maxDur) maxDur = l.durationMs
        }
        const status: StageCardItem['status'] = anyFailed
          ? 'error'
          : allSkipped
            ? 'skipped'
            : blockingCount > 0
              ? 'blocked'
              : 'passed'
        const stepLabels = st.stepNames.map((n) => n.replace(/^\d+[a-z]\.\s*/i, '')).join(' · ')
        const subSummary = allSkipped
          ? `Skipped${verdict.fail_fast_stopped_stage ? ` (fail_fast stopped at ${verdict.fail_fast_stopped_stage})` : ''}`
          : anyFailed
            ? `${stepLabels} (执行异常)`
            : blockingCount > 0
              ? `${stepLabels} (${blockingCount} 阻断${advisoryCount > 0 ? ` · ${advisoryCount} P3 建议` : ''})`
              : `${stepLabels} (0 阻断${advisoryCount > 0 ? ` · ${advisoryCount} P3 建议` : ''})`
        return {
          id: st.id,
          name: st.name,
          status,
          durationMs: maxDur,
          subSummary,
          detailsUrl: firstBlockingUrl ?? firstStepUrl ?? checkRunUrl ?? commentUrl,
        }
      })
      stageSummaries.push({
        id: 'judge',
        name: state.judge_name,
        status: verdict.conclusion === 'pass' ? 'passed' : verdict.conclusion === 'blocked' ? 'blocked' : 'error',
        durationMs: judgeDurationMs,
        subSummary: `${verdict.blocking_findings.length} blocking · ${verdict.advisory_findings.length} advisory · ${verdict.unresolved_prior_ids.length} unresolved priors`,
        detailsUrl: checkRunUrl ?? commentUrl,
      })

      delivery = await deliverFinalFeishuCard(
        state,
        buildResultCard({
          pr: state.pr,
          resolution: state.resolution,
          verdict,
          quotaAfter,
          commentUrl,
          checkRunUrl,
          actionsRunUrl: state.actions_run_url,
          mergePolicy: state.merge_policy,
          mergeResult,
          mergedAt,
          baseChecks,
          stageSummaries,
        }),
        options.larkBinary,
      )
    }

    state.feishu_finalized = true
    await atomicWriteSession(sessionFile, state).catch(() => {})
    return { sentFeishu: delivery.sent, feishuDeliveryMode: delivery.mode, conclusion: verdict.conclusion }
  } finally {
    if (shouldCleanWorkRoot) {
      await rm(state.work_root, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * Backward-compatible combined finalizer: runs Recheck -> Auto Merge -> Report in sequence.
 */
export async function runPrJudgeSession(options: {
  sessionId: string
  stateDir?: string
  ignoreSelfCheck?: string
}): Promise<{
  verdict: DevilVerdict
  commentUrl?: string
  checkRunUrl?: string
  mergeResult?: DeterministicMergeResult
  reportPath: string
}> {
  const recheck = await runPrRecheckSession({
    sessionId: options.sessionId,
    stateDir: options.stateDir,
  })
  const merge = await runPrMergeSession({
    sessionId: options.sessionId,
    stateDir: options.stateDir,
    ignoreSelfCheck: options.ignoreSelfCheck,
  })
  await runPrReportSession({
    sessionId: options.sessionId,
    stateDir: options.stateDir,
    ignoreSelfCheck: options.ignoreSelfCheck,
  })
  return {
    verdict: recheck.verdict,
    commentUrl: recheck.commentUrl,
    checkRunUrl: recheck.checkRunUrl,
    mergeResult: merge.mergeResult,
    reportPath: recheck.reportPath,
  }
}
