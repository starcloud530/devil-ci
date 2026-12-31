import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { runDevilReview } from './engine.ts'
import {
  defaultStateDir,
  inspectLocalQuota,
  recordChannelRun,
  resolveChannelConfig,
  type ChannelResolution,
  type QuotaSnapshot,
  type ReviewChannelId,
} from './quota.ts'
import { extractPriorFindingsFromComment } from './render.ts'
import type { DevilMode, DevilStageEvent, DevilVerdict, PrBackground, PriorFinding } from './types.ts'

export const DEFAULT_GATE_CONTEXT = 'devil-ci / 6. Judge & Gate'

export const STAGE_STATUS_CONTEXTS = {
  plan: 'devil-ci / 1. Plan',
  judge: DEFAULT_GATE_CONTEXT,
} as const

function stepStatusContext(stepName: string): string {
  return `devil-ci / ${stepName}`
}

const execFileAsync = promisify(execFile)

export type PrMetadata = {
  repo: string
  number: number
  title: string
  body: string
  author: string
  url: string
  isDraft: boolean
  baseRefName: string
  headRefName: string
  baseSha: string
  headSha: string
  changedFiles: number
}

export type RunPrReviewOptions = {
  repo: string
  prNumber: number
  channel: ReviewChannelId
  mode?: DevilMode
  publishStatus?: boolean
  granularStatus?: boolean
  statusContext?: string
  concurrency?: number
  timeoutMs?: number
  stateDir?: string
  onProgress?: (message: string) => void
}

export type RunPrReviewResult = {
  pr: PrMetadata
  resolution: ChannelResolution
  quotaBefore: QuotaSnapshot
  quotaAfter: QuotaSnapshot
  verdict: DevilVerdict
  reportMarkdown: string
  reportPath: string
  commentUrl?: string
  statusState?: 'success' | 'failure' | 'error'
}

async function runGh(args: string[], stdinText?: string): Promise<string> {
  if (stdinText !== undefined) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = execFile('gh', args, { maxBuffer: 20 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${stderr || err.message}`))
          return
        }
        resolvePromise(stdout)
      })
      child.stdin?.end(stdinText)
    })
  }
  const { stdout } = await execFileAsync('gh', args, { maxBuffer: 20 * 1024 * 1024, timeout: 60_000 })
  return stdout
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 20 * 1024 * 1024,
    timeout: 120_000,
  })
  return stdout
}

export async function fetchPrMetadata(repo: string, prNumber: number): Promise<PrMetadata> {
  const raw = await runGh([
    'pr', 'view', String(prNumber),
    '--repo', repo,
    '--json', 'number,title,body,author,url,isDraft,baseRefName,headRefName,baseRefOid,headRefOid,changedFiles',
  ])
  const parsed = JSON.parse(raw) as {
    number: number
    title: string
    body?: string | null
    author?: { login?: string }
    url: string
    isDraft?: boolean
    baseRefName: string
    headRefName: string
    baseRefOid: string
    headRefOid: string
    changedFiles?: number
  }
  return {
    repo,
    number: parsed.number,
    title: parsed.title,
    body: parsed.body ?? '',
    author: parsed.author?.login ?? 'unknown',
    url: parsed.url,
    isDraft: Boolean(parsed.isDraft),
    baseRefName: parsed.baseRefName,
    headRefName: parsed.headRefName,
    baseSha: parsed.baseRefOid,
    headSha: parsed.headRefOid,
    changedFiles: typeof parsed.changedFiles === 'number' ? parsed.changedFiles : 0,
  }
}

async function ensureBareRepoCache(repo: string, baseSha: string, headSha: string, stateDir: string): Promise<string> {
  const [owner, name] = repo.split('/')
  if (!owner || !name) throw new Error(`非法仓库名（应为 owner/repo）: ${repo}`)
  const cachePath = join(stateDir, 'repos', owner, `${name}.git`)
  let exists = false
  try {
    await access(join(cachePath, 'HEAD'))
    exists = true
  } catch {
    exists = false
  }
  if (exists) {
    // Reject partial-clone caches (promisor remotes) because isolated git worktree cannot fetch blobs lazily.
    try {
      const promisor = (await runGit(['config', '--get', 'remote.origin.promisor'], cachePath)).trim()
      if (promisor === 'true') {
        await rm(cachePath, { recursive: true, force: true })
        exists = false
      }
    } catch {
      // Non-zero exit means not a promisor clone — good!
    }
  }
  if (!exists) {
    await mkdir(join(stateDir, 'repos', owner), { recursive: true, mode: 0o700 })
    const token = (await runGh(['auth', 'token'])).trim()
    const cloneUrl = token
      ? `https://x-access-token:${token}@github.com/${repo}.git`
      : `https://github.com/${repo}.git`
    await runGit(['clone', '--bare', cloneUrl, cachePath])
    // Remove embedded token from saved remote URL; subsequent fetches pass fresh gh token per call.
    await runGit(['remote', 'set-url', 'origin', `https://github.com/${repo}.git`], cachePath)
  }
  const token = (await runGh(['auth', 'token'])).trim()
  const fetchUrl = token
    ? `https://x-access-token:${token}@github.com/${repo}.git`
    : `https://github.com/${repo}.git`
  await runGit(['fetch', '--no-tags', fetchUrl, baseSha, headSha], cachePath)
  return cachePath
}

export async function fetchExistingDevilComment(
  repo: string,
  prNumber: number,
): Promise<{ id: number; body: string; roundCount: number } | null> {
  const raw = await runGh([
    'api',
    `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
  ])
  const comments = JSON.parse(raw) as Array<{ id: number; body?: string }>
  const devilComments = comments.filter(
    (c) => typeof c.body === 'string' && c.body.includes('<!-- devil-ci:state:v1'),
  )
  if (devilComments.length === 0) return null
  const latest = devilComments[devilComments.length - 1]!
  return { id: latest.id, body: latest.body!, roundCount: devilComments.length }
}

/**
 * Append-only PR comment publisher: always creates a new comment per round so historical reports are preserved.
 */
export async function publishPrComment(
  repo: string,
  prNumber: number,
  body: string,
): Promise<string> {
  const payload = JSON.stringify({ body })
  const raw = await runGh(
    ['api', '--method', 'POST', `repos/${repo}/issues/${prNumber}/comments`, '--input', '-'],
    payload,
  )
  const parsed = JSON.parse(raw) as { html_url?: string }
  return parsed.html_url ?? `https://github.com/${repo}/pull/${prNumber}`
}

export async function publishCommitStatus(params: {
  repo: string
  sha: string
  state: 'pending' | 'success' | 'failure' | 'error'
  description: string
  context?: string
  targetUrl?: string
}): Promise<void> {
  const body: Record<string, string> = {
    state: params.state,
    context: params.context ?? 'devil-ci/review',
    description: params.description.slice(0, 140),
  }
  if (params.targetUrl) body.target_url = params.targetUrl
  await runGh(
    ['api', '--method', 'POST', `repos/${params.repo}/statuses/${params.sha}`, '--input', '-'],
    JSON.stringify(body),
  )
}

export async function listPendingApprovalPrs(
  repo: string,
  statusContext = DEFAULT_GATE_CONTEXT,
): Promise<PrMetadata[]> {
  const acceptedContexts = new Set([statusContext, DEFAULT_GATE_CONTEXT, 'devil-ci/review'])
  const raw = await runGh([
    'pr', 'list',
    '--repo', repo,
    '--state', 'open',
    '--limit', '30',
    '--json', 'number,title,body,author,url,isDraft,baseRefName,headRefName,baseRefOid,headRefOid,changedFiles',
  ])
  const prs = JSON.parse(raw) as Array<{
    number: number
    title: string
    body?: string | null
    author?: { login?: string }
    url: string
    isDraft?: boolean
    baseRefName: string
    headRefName: string
    baseRefOid: string
    headRefOid: string
    changedFiles?: number
  }>

  const pending: PrMetadata[] = []
  for (const pr of prs) {
    if (pr.isDraft) continue
    try {
      const statusRaw = await runGh(['api', `repos/${repo}/commits/${pr.headRefOid}/status`])
      const statusData = JSON.parse(statusRaw) as {
        statuses?: Array<{ context?: string; state?: string }>
      }
      const match = (statusData.statuses ?? []).find((s) => typeof s.context === 'string' && acceptedContexts.has(s.context))
      if (match?.state === 'pending') {
        pending.push({
          repo,
          number: pr.number,
          title: pr.title,
          body: pr.body ?? '',
          author: pr.author?.login ?? 'unknown',
          url: pr.url,
          isDraft: false,
          baseRefName: pr.baseRefName,
          headRefName: pr.headRefName,
          baseSha: pr.baseRefOid,
          headSha: pr.headRefOid,
          changedFiles: typeof pr.changedFiles === 'number' ? pr.changedFiles : 0,
        })
      }
    } catch {
      continue
    }
  }
  return pending
}

export async function runPrReview(options: RunPrReviewOptions): Promise<RunPrReviewResult> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const ledgerPath = join(stateDir, 'quota-ledger.json')

  options.onProgress?.(`正在查询 ${options.repo}#${options.prNumber} 元数据与本机额度...`)
  const [pr, quotaBefore, existingComment] = await Promise.all([
    fetchPrMetadata(options.repo, options.prNumber),
    inspectLocalQuota({ ledgerPath }),
    fetchExistingDevilComment(options.repo, options.prNumber).catch(() => null),
  ])

  const resolution = resolveChannelConfig(options.channel, quotaBefore)
  if (resolution.channel === 'codex-local' && !quotaBefore.codexBinary) {
    throw new Error('本机未检测到 codex CLI 可执行文件，请安装 @openai/codex 或设置 DEVIL_CI_CODEX_BIN，或在飞书卡片选择反重力/OpenAI 通道')
  }
  if (resolution.channel === 'openai-api' && !process.env.OPENAI_API_KEY?.trim()) {
    throw new Error('未检测到 OPENAI_API_KEY，无法使用云端 OpenAI 赠金通道')
  }

  options.onProgress?.(`正在拉取 ${pr.repo}#${pr.number} (${pr.baseSha.slice(0, 7)}..${pr.headSha.slice(0, 7)}) 到隔离缓存仓...`)
  const bareRepoPath = await ensureBareRepoCache(pr.repo, pr.baseSha, pr.headSha, stateDir)

  const outputDir = join(stateDir, 'runs', `${pr.repo.replace('/', '_')}-pr-${pr.number}-${Date.now()}`)
  await mkdir(outputDir, { recursive: true, mode: 0o700 })

  const priorFindings: PriorFinding[] = existingComment
    ? extractPriorFindingsFromComment(existingComment.body)
    : []

  const prBackground: PrBackground = {
    number: pr.number,
    title: pr.title,
    body: pr.body,
    author: pr.author,
    url: pr.url,
  }

  const gateContext = options.statusContext ?? DEFAULT_GATE_CONTEXT
  const publishGranular = options.publishStatus === true && options.granularStatus !== false

  const safeStatus = async (params: {
    context: string
    state: 'pending' | 'success' | 'failure' | 'error'
    description: string
    targetUrl?: string
  }) => {
    if (!options.publishStatus) return
    await publishCommitStatus({
      repo: pr.repo,
      sha: pr.headSha,
      context: params.context,
      state: params.state,
      description: params.description,
      targetUrl: params.targetUrl ?? pr.url,
    }).catch(() => {})
  }

  let activeJudgeContext = gateContext
  const onStageEvent = async (ev: DevilStageEvent): Promise<void> => {
    if (!publishGranular) return
    if (ev.type === 'plan_done') {
      activeJudgeContext = stepStatusContext(ev.judgeName)
      const pipelineNote = ev.pipelinePath ? ` · ${ev.pipelinePath}` : ''
      await safeStatus({
        context: STAGE_STATUS_CONTEXTS.plan,
        state: 'success',
        description: `${ev.changedPaths} file(s) · ${ev.activeLanes.length} step(s)${pipelineNote}`,
      })
      for (const lane of ev.activeLanes) {
        const name = ev.stepNames[lane] ?? lane
        await safeStatus({
          context: stepStatusContext(name),
          state: 'pending',
          description: `Queued (${resolution.label})`,
        })
      }
      await safeStatus({
        context: activeJudgeContext,
        state: 'pending',
        description: `Waiting for ${ev.activeLanes.length} step(s)...`,
      })
      if (activeJudgeContext !== gateContext) {
        await safeStatus({
          context: gateContext,
          state: 'pending',
          description: `Running ${ev.activeLanes.length} step(s) via ${resolution.label}...`,
        })
      }
      return
    }
    if (ev.type === 'lane_start') {
      await safeStatus({
        context: stepStatusContext(ev.stepName),
        state: 'pending',
        description: `Running via ${resolution.label}...`,
      })
      return
    }
    if (ev.type === 'lane_done') {
      const sec = (ev.durationMs / 1000).toFixed(0)
      await safeStatus({
        context: stepStatusContext(ev.stepName),
        state: ev.ok ? 'success' : 'error',
        description: ev.ok
          ? `${ev.reviewed}/${ev.assigned} paths · ${ev.findings} finding(s) (${sec}s)`
          : `Failed: ${(ev.error ?? 'unknown error').slice(0, 100)}`,
      })
      return
    }
    if (ev.type === 'fail_fast_triggered') {
      for (const skipped of ev.skippedLanes) {
        await safeStatus({
          context: stepStatusContext(skipped.stepName),
          state: 'success',
          description: `Skipped (fail-fast stopped at ${ev.stageName})`,
        })
      }
      return
    }
    if (ev.type === 'judge_start') {
      await safeStatus({
        context: activeJudgeContext,
        state: 'pending',
        description: `Judge adjudicating ${ev.candidateCount} finding(s) via ${resolution.label}...`,
      })
    }
  }

  options.onProgress?.(`正在使用「${resolution.label}」执行只读魔鬼审阅...`)
  let verdict: DevilVerdict
  try {
    verdict = await runDevilReview({
      repoPath: bareRepoPath,
      baseRef: pr.baseSha,
      headRef: pr.headSha,
      outputDir,
      mode: options.mode ?? 'nightmare',
      backend: resolution.backend,
      agyBinary: resolution.agyBinary,
      codexBinary: resolution.codexBinary,
      codexUseLocalLogin: resolution.codexUseLocalLogin,
      apiKey: resolution.backend === 'openai-agent' ? process.env.OPENAI_API_KEY : undefined,
      apiBaseUrl: process.env.OPENAI_BASE_URL,
      prosecutorModel: resolution.prosecutorModel,
      prosecutorReasoningEffort: resolution.prosecutorEffort,
      judgeModel: resolution.judgeModel,
      judgeReasoningEffort: resolution.judgeEffort,
      prBackground,
      priorFindings,
      concurrency: options.concurrency ?? (resolution.backend === 'agy' ? 2 : 4),
      timeoutMs: options.timeoutMs ?? 600_000,
      onStageEvent,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    await safeStatus({
      context: gateContext,
      state: 'error',
      description: `Devil CI error: ${msg.slice(0, 100)}`,
    })
    throw err
  }

  const reportPath = join(outputDir, 'summary.md')
  const reportMarkdown = await readFile(reportPath, 'utf8')

  const hitRateLimit = verdict.errors.some((e) => /429|rate.?limit|quota/i.test(e))
  await recordChannelRun({
    channel: resolution.channel,
    estimatedCostUsd: verdict.total_usage.estimated_cost_usd,
    rateLimited: hitRateLimit,
    ledgerPath,
  })

  let commentUrl: string | undefined
  let statusState: 'success' | 'failure' | 'error' | undefined
  if (options.publishStatus) {
    options.onProgress?.(`正在追加 GitHub PR 评论并回写 Check 状态...`)
    const roundNum = (existingComment?.roundCount ?? 0) + 1
    const headerNote = `> 第 **${roundNum}** 轮魔鬼审阅 · 提交 \`${pr.headSha.slice(0, 7)}\` · 引擎：**${resolution.label}**（本机人工审批触发）\n\n`
    commentUrl = await publishPrComment(
      pr.repo,
      pr.number,
      headerNote + reportMarkdown,
    )
    statusState = verdict.conclusion === 'pass'
      ? 'success'
      : verdict.conclusion === 'blocked'
        ? 'failure'
        : 'error'
    const desc = verdict.conclusion === 'pass'
      ? `Devil CI passed via ${resolution.label}`
      : verdict.conclusion === 'blocked'
        ? `Devil CI blocked: ${verdict.blocking_findings.length} blocking finding(s)`
        : `Devil CI error (${verdict.errors.length} error(s))`
    await publishCommitStatus({
      repo: pr.repo,
      sha: pr.headSha,
      state: statusState,
      description: desc,
      context: activeJudgeContext,
      targetUrl: commentUrl,
    })
    if (activeJudgeContext !== gateContext) {
      await publishCommitStatus({
        repo: pr.repo,
        sha: pr.headSha,
        state: statusState,
        description: desc,
        context: gateContext,
        targetUrl: commentUrl,
      })
    }
  }

  // Clean temporary worktrees under outputDir if any remain while keeping report.md & verdict.json.
  await rm(join(outputDir, '_work'), { recursive: true, force: true }).catch(() => {})

  const quotaAfter = await inspectLocalQuota({ ledgerPath })
  return {
    pr,
    resolution,
    quotaBefore,
    quotaAfter,
    verdict,
    reportMarkdown,
    reportPath,
    commentUrl,
    statusState,
  }
}
