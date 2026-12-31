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
import type { DevilMode, DevilVerdict, PrBackground, PriorFinding } from './types.ts'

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
): Promise<{ id: number; body: string } | null> {
  const raw = await runGh([
    'api',
    `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
  ])
  const comments = JSON.parse(raw) as Array<{ id: number; body?: string }>
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i]!
    if (typeof c.body === 'string' && c.body.includes('<!-- devil-ci:state:v1')) {
      return { id: c.id, body: c.body }
    }
  }
  return null
}

export async function publishPrComment(
  repo: string,
  prNumber: number,
  body: string,
  existingCommentId?: number,
): Promise<string> {
  const payload = JSON.stringify({ body })
  const raw = existingCommentId
    ? await runGh(['api', '--method', 'PATCH', `repos/${repo}/issues/comments/${existingCommentId}`, '--input', '-'], payload)
    : await runGh(['api', '--method', 'POST', `repos/${repo}/issues/${prNumber}/comments`, '--input', '-'], payload)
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
  statusContext = 'devil-ci/review',
): Promise<PrMetadata[]> {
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
      const match = (statusData.statuses ?? []).find((s) => s.context === statusContext)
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

  options.onProgress?.(`正在使用「${resolution.label}」执行只读魔鬼审阅...`)
  const verdict = await runDevilReview({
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
  })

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
    options.onProgress?.(`正在回写 GitHub PR 评论与 Check 状态...`)
    const headerNote = `> 审阅引擎：**${resolution.label}**（本机人工审批触发）\n\n`
    commentUrl = await publishPrComment(
      pr.repo,
      pr.number,
      headerNote + reportMarkdown,
      existingComment?.id,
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
      context: options.statusContext ?? 'devil-ci/review',
      targetUrl: commentUrl,
    })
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
