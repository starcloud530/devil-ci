import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { runDevilReview } from './engine.ts'
import {
  buildAnnotationsFromVerdict,
  GitHubAppClient,
  loadGitHubAppConfigFromEnv,
  type DeterministicMergeResult,
} from './github-app.ts'
import { loadBaseLockedPipeline, parsePipelineYaml } from './pipeline.ts'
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
import type { DevilMode, DevilStageEvent, DevilVerdict, MergeMethod, PipelineMergePolicy, PrBackground, PriorFinding } from './types.ts'

export const DEFAULT_MERGE_POLICY: PipelineMergePolicy = {
  auto: false,
  method: 'squash',
  deleteBranch: true,
}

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
  onProgress?: (message: string) => void
  onStageEvent?: (event: DevilStageEvent) => void | Promise<void>
  onStarted?: (info: {
    pr: PrMetadata
    resolution: ChannelResolution
    quotaBefore: QuotaSnapshot
    mergePolicy: PipelineMergePolicy
  }) => void | Promise<void>
}

export type BaseCheckCardItem = {
  name: string
  status: string
  conclusion: string | null
  durationMs: number | null
  htmlUrl?: string
}

export type StageCardItem = {
  id: string
  name: string
  status: 'passed' | 'blocked' | 'skipped' | 'error'
  durationMs: number
  subSummary: string
  detailsUrl?: string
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
  checkRunUrl?: string
  actionsRunUrl?: string
  statusState?: 'success' | 'failure' | 'error'
  mergePolicy: PipelineMergePolicy
  mergeResult?: DeterministicMergeResult
  mergedAt?: string
  baseChecks: BaseCheckCardItem[]
  stageSummaries: StageCardItem[]
  authMode: 'github-app' | 'gh-cli'
}

const appClientsByStateDir = new Map<string, GitHubAppClient | null>()

export function getGitHubAppClient(stateDir = defaultStateDir()): GitHubAppClient | null {
  if (appClientsByStateDir.has(stateDir)) {
    return appClientsByStateDir.get(stateDir) ?? null
  }
  const cfg = loadGitHubAppConfigFromEnv(process.env, stateDir)
  const client = cfg ? new GitHubAppClient(cfg) : null
  appClientsByStateDir.set(stateDir, client)
  return client
}

async function resolveOwnerGhToken(repo: string): Promise<string | null> {
  const owner = repo.split('/')[0]?.trim()
  if (owner) {
    try {
      const { stdout } = await execFileAsync('gh', ['auth', 'token', '--user', owner], {
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
      })
      const tok = stdout.trim()
      if (tok) return tok
    } catch {
      // Owner may be an org rather than a personal login; fall through to active gh account.
    }
  }
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function runGh(args: string[], stdinText?: string, repoForToken?: string): Promise<string> {
  let env = process.env
  if (repoForToken) {
    const scopedToken = await resolveOwnerGhToken(repoForToken)
    if (scopedToken) {
      env = { ...process.env, GH_TOKEN: scopedToken }
    }
  }
  if (stdinText !== undefined) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = execFile('gh', args, { env, maxBuffer: 20 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${stderr || err.message}`))
          return
        }
        resolvePromise(stdout)
      })
      child.stdin?.end(stdinText)
    })
  }
  const { stdout } = await execFileAsync('gh', args, { env, maxBuffer: 20 * 1024 * 1024, timeout: 60_000 })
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

export async function fetchPrMetadata(
  repo: string,
  prNumber: number,
  stateDir = defaultStateDir(),
): Promise<PrMetadata> {
  const appClient = getGitHubAppClient(stateDir)
  if (appClient) {
    const parsed = await appClient.repoRequest<{
      number: number
      title: string
      body?: string | null
      user?: { login?: string }
      html_url: string
      draft?: boolean
      base: { ref: string; sha: string }
      head: { ref: string; sha: string }
      changed_files?: number
    }>(repo, 'GET', `/repos/${repo}/pulls/${prNumber}`)
    return {
      repo,
      number: parsed.number,
      title: parsed.title,
      body: parsed.body ?? '',
      author: parsed.user?.login ?? 'unknown',
      url: parsed.html_url,
      isDraft: Boolean(parsed.draft),
      baseRefName: parsed.base.ref,
      headRefName: parsed.head.ref,
      baseSha: parsed.base.sha,
      headSha: parsed.head.sha,
      changedFiles: typeof parsed.changed_files === 'number' ? parsed.changed_files : 0,
    }
  }

  const raw = await runGh([
    'pr', 'view', String(prNumber),
    '--repo', repo,
    '--json', 'number,title,body,author,url,isDraft,baseRefName,headRefName,baseRefOid,headRefOid,changedFiles',
  ], undefined, repo)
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

export async function ensureBareRepoCache(
  repo: string,
  baseSha: string,
  headSha: string,
  stateDir: string,
  appClient: GitHubAppClient | null,
): Promise<string> {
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
  const token = appClient
    ? await appClient.getInstallationToken(repo)
    : await resolveOwnerGhToken(repo)
  if (!exists) {
    await mkdir(join(stateDir, 'repos', owner), { recursive: true, mode: 0o700 })
    const cloneUrl = token
      ? `https://x-access-token:${token}@github.com/${repo}.git`
      : `https://github.com/${repo}.git`
    await runGit(['clone', '--bare', cloneUrl, cachePath])
    // Remove embedded token from saved remote URL; subsequent fetches pass fresh token per call.
    await runGit(['remote', 'set-url', 'origin', `https://github.com/${repo}.git`], cachePath)
  }
  const fetchUrl = token
    ? `https://x-access-token:${token}@github.com/${repo}.git`
    : `https://github.com/${repo}.git`
  await runGit(['fetch', '--no-tags', fetchUrl, baseSha, headSha], cachePath)
  return cachePath
}

export async function fetchExistingDevilComment(
  repo: string,
  prNumber: number,
  stateDir = defaultStateDir(),
): Promise<{ id: number; body: string; roundCount: number } | null> {
  const appClient = getGitHubAppClient(stateDir)
  let comments: Array<{ id: number; body?: string }>
  if (appClient) {
    comments = await appClient.repoRequest<Array<{ id: number; body?: string }>>(
      repo,
      'GET',
      `/repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    )
  } else {
    const raw = await runGh([
      'api',
      `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    ], undefined, repo)
    comments = JSON.parse(raw) as Array<{ id: number; body?: string }>
  }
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
  stateDir = defaultStateDir(),
): Promise<string> {
  const appClient = getGitHubAppClient(stateDir)
  if (appClient) {
    const parsed = await appClient.repoRequest<{ html_url?: string }>(
      repo,
      'POST',
      `/repos/${repo}/issues/${prNumber}/comments`,
      { body },
    )
    return parsed.html_url ?? `https://github.com/${repo}/pull/${prNumber}`
  }
  const payload = JSON.stringify({ body })
  const raw = await runGh(
    ['api', '--method', 'POST', `repos/${repo}/issues/${prNumber}/comments`, '--input', '-'],
    payload,
    repo,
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
  stateDir?: string
}): Promise<void> {
  const body: Record<string, string> = {
    state: params.state,
    context: params.context ?? 'devil-ci/review',
    description: params.description.slice(0, 140),
  }
  if (params.targetUrl) body.target_url = params.targetUrl
  const appClient = getGitHubAppClient(params.stateDir ?? defaultStateDir())
  if (appClient) {
    await appClient.repoRequest(params.repo, 'POST', `/repos/${params.repo}/statuses/${params.sha}`, body)
    return
  }
  await runGh(
    ['api', '--method', 'POST', `repos/${params.repo}/statuses/${params.sha}`, '--input', '-'],
    JSON.stringify(body),
    params.repo,
  )
}

export function parseCheckNameList(raw?: string): string[] {
  if (!raw?.trim()) return []
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
}

/**
 * Determines whether a PR head commit is genuinely awaiting Feishu bridge approval/dispatch.
 * Returns false if a self-hosted `Devil CI` job or any `devil-ci / *` Check Run is already active/completed,
 * or if the pending status description indicates an execution already in flight (prevents duplicate runs).
 */
export function isPendingApprovalCommit(params: {
  statuses: ReadonlyArray<{ context?: string; state?: string; description?: string }>
  checkRuns: ReadonlyArray<{ name?: string; status?: string; conclusion?: string | null; app?: { slug?: string } }>
  acceptedContexts: ReadonlySet<string>
}): boolean {
  const match = params.statuses.find((s) => typeof s.context === 'string' && params.acceptedContexts.has(s.context))
  if (!match || match.state !== 'pending') return false
  const desc = (match.description ?? '').trim()
  if (/^(Running |Waiting for |Judge adjudicating )/i.test(desc)) return false

  const activeSelfHostedNames = new Set(['Devil CI', 'Prepare Workspace', 'Recheck'])
  // If self-hosted Devil CI or any devil-ci Check Run is already queued/in_progress/completed on this SHA, do NOT re-trigger.
  const hasActiveDevilCheckRun = params.checkRuns.some((cr) => {
    const name = cr.name ?? ''
    if (name.startsWith('devil-ci /') && cr.conclusion !== 'skipped') return true
    if ((activeSelfHostedNames.has(name) || name.startsWith('Devil CI /')) && (cr.app?.slug === undefined || cr.app.slug === 'github-actions') && cr.conclusion !== 'skipped') {
      return true
    }
    return false
  })
  return !hasActiveDevilCheckRun
}

export async function listPendingApprovalPrs(
  repo: string,
  statusContext = DEFAULT_GATE_CONTEXT,
  stateDir = defaultStateDir(),
): Promise<PrMetadata[]> {
  const acceptedContexts = new Set([statusContext, DEFAULT_GATE_CONTEXT, 'devil-ci/review'])
  const appClient = getGitHubAppClient(stateDir)
  let prs: Array<{
    number: number
    title: string
    body?: string | null
    authorLogin: string
    url: string
    isDraft: boolean
    baseRefName: string
    headRefName: string
    baseSha: string
    headSha: string
    changedFiles: number
  }>

  if (appClient) {
    const rawPrs = await appClient.repoRequest<Array<{
      number: number
      title: string
      body?: string | null
      user?: { login?: string }
      html_url: string
      draft?: boolean
      base: { ref: string; sha: string }
      head: { ref: string; sha: string }
    }>>(repo, 'GET', `/repos/${repo}/pulls?state=open&per_page=30`)
    prs = rawPrs.map((p) => ({
      number: p.number,
      title: p.title,
      body: p.body ?? '',
      authorLogin: p.user?.login ?? 'unknown',
      url: p.html_url,
      isDraft: Boolean(p.draft),
      baseRefName: p.base.ref,
      headRefName: p.head.ref,
      baseSha: p.base.sha,
      headSha: p.head.sha,
      changedFiles: 0,
    }))
  } else {
    const raw = await runGh([
      'pr', 'list',
      '--repo', repo,
      '--state', 'open',
      '--limit', '30',
      '--json', 'number,title,body,author,url,isDraft,baseRefName,headRefName,baseRefOid,headRefOid,changedFiles',
    ], undefined, repo)
    const parsed = JSON.parse(raw) as Array<{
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
    prs = parsed.map((p) => ({
      number: p.number,
      title: p.title,
      body: p.body ?? '',
      authorLogin: p.author?.login ?? 'unknown',
      url: p.url,
      isDraft: Boolean(p.isDraft),
      baseRefName: p.baseRefName,
      headRefName: p.headRefName,
      baseSha: p.baseRefOid,
      headSha: p.headRefOid,
      changedFiles: typeof p.changedFiles === 'number' ? p.changedFiles : 0,
    }))
  }

  const pending: PrMetadata[] = []
  for (const pr of prs) {
    if (pr.isDraft) continue
    try {
      const [statusData, checkRunsData] = appClient
        ? await Promise.all([
          appClient.repoRequest<{ statuses?: Array<{ context?: string; state?: string; description?: string }> }>(
            repo,
            'GET',
            `/repos/${repo}/commits/${pr.headSha}/status`,
          ),
          appClient.repoRequest<{ check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null; app?: { slug?: string } }> }>(
            repo,
            'GET',
            `/repos/${repo}/commits/${pr.headSha}/check-runs?per_page=100`,
          ).catch(() => ({ check_runs: [] })),
        ])
        : await Promise.all([
          runGh(['api', `repos/${repo}/commits/${pr.headSha}/status`], undefined, repo).then((s) => JSON.parse(s) as {
            statuses?: Array<{ context?: string; state?: string; description?: string }>
          }),
          runGh(['api', `repos/${repo}/commits/${pr.headSha}/check-runs?per_page=100`], undefined, repo)
            .then((s) => JSON.parse(s) as { check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null; app?: { slug?: string } }> })
            .catch(() => ({ check_runs: [] })),
        ])
      if (isPendingApprovalCommit({
        statuses: statusData.statuses ?? [],
        checkRuns: checkRunsData.check_runs ?? [],
        acceptedContexts,
      })) {
        pending.push({
          repo,
          number: pr.number,
          title: pr.title,
          body: pr.body ?? '',
          author: pr.authorLogin,
          url: pr.url,
          isDraft: false,
          baseRefName: pr.baseRefName,
          headRefName: pr.headRefName,
          baseSha: pr.baseSha,
          headSha: pr.headSha,
          changedFiles: pr.changedFiles,
        })
      }
    } catch {
      continue
    }
  }
  return pending
}

export async function fetchBaseLockedMergePolicy(
  repo: string,
  baseSha: string,
  stateDir = defaultStateDir(),
  pipelinePath = '.devilci/pipeline.yaml',
): Promise<PipelineMergePolicy> {
  try {
    const appClient = getGitHubAppClient(stateDir)
    const encodedPath = pipelinePath.split('/').map((seg) => encodeURIComponent(seg)).join('/')
    const data = appClient
      ? await appClient.repoRequest<{ content?: string; encoding?: string }>(
        repo,
        'GET',
        `/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(baseSha)}`,
      )
      : JSON.parse(await runGh([
        'api',
        `repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(baseSha)}`,
      ], undefined, repo)) as { content?: string; encoding?: string }
    if (!data.content) return { ...DEFAULT_MERGE_POLICY }
    const yamlText = data.encoding === 'base64'
      ? Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8')
      : data.content
    const parsed = parsePipelineYaml(yamlText, pipelinePath)
    return parsed.merge ? { ...parsed.merge } : { ...DEFAULT_MERGE_POLICY }
  } catch {
    return { ...DEFAULT_MERGE_POLICY }
  }
}

/**
 * Deterministic fail-closed PR merge (never called by an AI agent — strictly invoked by host code).
 * Uses GitHub App Merge API when configured (shows `mergedBy: app/<slug>`), or falls back to
 * owner-scoped `gh pr merge --squash|--merge|--rebase --delete-branch --match-head-commit <expectedHeadSha>`.
 */
export async function mergePrDeterministic(params: {
  repo: string
  prNumber: number
  expectedHeadSha: string
  expectedBaseRef?: string
  expectedBaseSha?: string
  method?: MergeMethod
  deleteBranch?: boolean
  requireGitHubApp?: boolean
  ignoreInProgressCheckNames?: string[]
  stateDir?: string
}): Promise<DeterministicMergeResult> {
  const stateDir = params.stateDir ?? defaultStateDir()
  const mergeMethod: MergeMethod = params.method ?? 'squash'
  const appClient = getGitHubAppClient(stateDir)
  if (appClient) {
    return appClient.deterministicMergePr({
      repo: params.repo,
      prNumber: params.prNumber,
      expectedHeadSha: params.expectedHeadSha,
      expectedBaseRef: params.expectedBaseRef,
      expectedBaseSha: params.expectedBaseSha,
      method: mergeMethod,
      deleteBranch: params.deleteBranch,
      ignoreInProgressCheckNames: params.ignoreInProgressCheckNames,
    })
  }
  if (params.requireGitHubApp) {
    return {
      merged: false,
      message: 'github_app_required: 已强制要求 GitHub App 身份，未检测到有效 App 配置，禁止回退个人 gh CLI 合并。',
      actor: 'gh-cli',
    }
  }

  const ignoreNames = new Set((params.ignoreInProgressCheckNames ?? []).map((n) => n.trim()).filter(Boolean))
  // Fallback: owner-scoped gh CLI with the exact same deterministic checks + --match-head-commit CAS lock
  const prRaw = await runGh(
    ['api', `repos/${params.repo}/pulls/${params.prNumber}`],
    undefined,
    params.repo,
  )
  const pr = JSON.parse(prRaw) as {
    state: string
    draft: boolean
    mergeable: boolean | null
    head: { sha: string; ref: string; repo?: { full_name?: string } | null }
    base: { ref: string; sha?: string }
  }
  if (pr.state !== 'open') {
    return { merged: false, message: `PR #${params.prNumber} 当前状态为 ${pr.state}，已跳过合并。`, actor: 'gh-cli' }
  }
  if (pr.draft) {
    return { merged: false, message: `PR #${params.prNumber} 仍为 Draft，拒绝合并。`, actor: 'gh-cli' }
  }
  if (pr.head.sha !== params.expectedHeadSha) {
    return {
      merged: false,
      message: `PR #${params.prNumber} 已有新提交（当前 ${pr.head.sha.slice(0, 7)} != 已审 ${params.expectedHeadSha.slice(0, 7)}），拒绝合入未经审阅的代码。`,
      actor: 'gh-cli',
    }
  }
  if (params.expectedBaseRef && pr.base.ref !== params.expectedBaseRef) {
    return {
      merged: false,
      message: `PR #${params.prNumber} 目标分支已变更（当前 ${pr.base.ref} != 已审 ${params.expectedBaseRef}），拒绝沿用旧分支策略合入。`,
      actor: 'gh-cli',
    }
  }
  if (params.expectedBaseSha && pr.base.sha && pr.base.sha !== params.expectedBaseSha) {
    return {
      merged: false,
      message: `PR #${params.prNumber} 目标分支基线已推进（当前 ${pr.base.sha.slice(0, 7)} != 已审 ${params.expectedBaseSha.slice(0, 7)}），需重新运行门禁后再合并。`,
      actor: 'gh-cli',
    }
  }
  if (pr.mergeable === false) {
    return { merged: false, message: `PR #${params.prNumber} 存在合并冲突，无法合并。`, actor: 'gh-cli' }
  }

  const [crRaw, stRaw] = await Promise.all([
    runGh(['api', `repos/${params.repo}/commits/${params.expectedHeadSha}/check-runs?per_page=100`], undefined, params.repo),
    runGh(['api', `repos/${params.repo}/commits/${params.expectedHeadSha}/status`], undefined, params.repo),
  ])
  const crData = JSON.parse(crRaw) as { check_runs?: Array<{ name: string; status: string; conclusion: string | null; app?: { slug?: string } }> }
  const badCr = (crData.check_runs ?? []).filter((c) => {
    if (c.status !== 'completed') {
      const isSelfActionsJob = ignoreNames.has(c.name)
        && (c.app?.slug === undefined || c.app.slug === 'github-actions')
      if (isSelfActionsJob) return false
      return true
    }
    return c.conclusion !== 'success' && c.conclusion !== 'skipped' && c.conclusion !== 'neutral'
  })
  if (badCr.length > 0) {
    return {
      merged: false,
      message: `仍有未通过或进行中的 Check Run：${badCr.slice(0, 5).map((c) => `${c.name}(${c.status}/${c.conclusion ?? 'none'})`).join(', ')}`,
      actor: 'gh-cli',
    }
  }
  const stData = JSON.parse(stRaw) as { statuses?: Array<{ context: string; state: string }> }
  const badSt = (stData.statuses ?? []).filter((s) => s.state !== 'success')
  if (badSt.length > 0) {
    return {
      merged: false,
      message: `仍有未通过的 Commit Status：${badSt.slice(0, 5).map((s) => `${s.context}(${s.state})`).join(', ')}`,
      actor: 'gh-cli',
    }
  }

  const mergeMethodFlag = mergeMethod === 'merge' ? '--merge' : mergeMethod === 'rebase' ? '--rebase' : '--squash'
  const mergeArgs = [
    'pr', 'merge', String(params.prNumber),
    '--repo', params.repo,
    mergeMethodFlag,
    '--match-head-commit', params.expectedHeadSha,
  ]
  await runGh(mergeArgs, undefined, params.repo)

  let branchDeleted = false
  let branchPreservedNote = ''
  const sameRepo = pr.head.repo?.full_name?.toLowerCase() === params.repo.toLowerCase()
  if (params.deleteBranch !== false && sameRepo && pr.head.ref && pr.head.ref !== pr.base.ref) {
    try {
      const encodedRef = pr.head.ref.split('/').map((seg) => encodeURIComponent(seg)).join('/')
      const refRaw = await runGh(['api', `repos/${params.repo}/git/ref/heads/${encodedRef}`], undefined, params.repo)
      const currentRef = JSON.parse(refRaw) as { object?: { sha?: string } }
      if (currentRef.object?.sha === params.expectedHeadSha) {
        await runGh(['api', '--method', 'DELETE', `repos/${params.repo}/git/refs/heads/${encodedRef}`], undefined, params.repo)
        branchDeleted = true
      } else if (currentRef.object?.sha) {
        branchPreservedNote = `（源分支已推进至 ${currentRef.object.sha.slice(0, 7)}，已保留未合入提交）`
      }
    } catch {
      // Non-fatal: branch may already be auto-deleted.
    }
  }

  const postPrRaw = await runGh(['api', `repos/${params.repo}/pulls/${params.prNumber}`], undefined, params.repo)
  const postPr = JSON.parse(postPrRaw) as { merge_commit_sha?: string | null }
  const methodLabel = mergeMethod === 'squash' ? 'Squash' : mergeMethod === 'rebase' ? 'Rebase' : 'Merge'
  return {
    merged: true,
    sha: postPr.merge_commit_sha ?? undefined,
    message: `已由宿主程序通过 gh 原子 ${methodLabel} 合并到 ${pr.base.ref}${postPr.merge_commit_sha ? `（commit ${postPr.merge_commit_sha.slice(0, 7)}）` : ''}${branchPreservedNote}`,
    branchDeleted,
    actor: 'gh-cli',
  }
}

export async function fetchBaseChecksForCommit(params: {
  repo: string
  headSha: string
  stateDir: string
  ignoreSelfCheck?: string
}): Promise<BaseCheckCardItem[]> {
  try {
    const appClient = getGitHubAppClient(params.stateDir)
    const raw = appClient
      ? await appClient.repoRequest<{
        check_runs?: Array<{
          name: string
          status: string
          conclusion: string | null
          started_at?: string | null
          completed_at?: string | null
          html_url?: string
          app?: { slug?: string }
        }>
      }>(params.repo, 'GET', `/repos/${params.repo}/commits/${params.headSha}/check-runs?per_page=100`)
      : JSON.parse(await runGh(
        ['api', `repos/${params.repo}/commits/${params.headSha}/check-runs?per_page=100`],
        undefined,
        params.repo,
      )) as {
        check_runs?: Array<{
          name: string
          status: string
          conclusion: string | null
          started_at?: string | null
          completed_at?: string | null
          html_url?: string
          app?: { slug?: string }
        }>
      }

    const skipNames = new Set([
      'devil',
      'Devil Approval Gate',
      'check',
      'Entry',
      'Prepare Workspace',
      'Recheck',
      'Auto Merge',
      'Report',
      'Devil CI',
    ])
    for (const extra of parseCheckNameList(params.ignoreSelfCheck)) {
      skipNames.add(extra)
    }

    const byName = new Map<string, BaseCheckCardItem>()
    for (const cr of raw.check_runs ?? []) {
      if (!cr.name || cr.name.startsWith('devil-ci /') || cr.name.startsWith('Devil CI /') || skipNames.has(cr.name)) continue
      const startedMs = cr.started_at ? Date.parse(cr.started_at) : NaN
      const completedMs = cr.completed_at ? Date.parse(cr.completed_at) : NaN
      const durationMs = Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs
        ? completedMs - startedMs
        : null
      const candidate: BaseCheckCardItem = {
        name: cr.name,
        status: cr.status,
        conclusion: cr.conclusion,
        durationMs,
        htmlUrl: cr.html_url,
      }
      const prev = byName.get(cr.name)
      // Prefer non-skipped runs when a PR re-run or draft transition leaves an earlier skipped entry.
      if (!prev || (prev.conclusion === 'skipped' && candidate.conclusion !== 'skipped')) {
        byName.set(cr.name, candidate)
      }
    }
    return [...byName.values()]
      .filter((c) => c.conclusion !== 'skipped')
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

export async function runPrReview(options: RunPrReviewOptions): Promise<RunPrReviewResult> {
  const stateDir = options.stateDir ?? defaultStateDir()
  const ledgerPath = join(stateDir, 'quota-ledger.json')
  const appClient = getGitHubAppClient(stateDir)
  if (options.requireGitHubApp && !appClient) {
    throw new Error('github_app_required: 已启用 --require-github-app，但未配置有效的 DEVIL_CI_GITHUB_APP_ID / 私钥，禁止回退个人 gh 账号')
  }
  const authMode: 'github-app' | 'gh-cli' = appClient ? 'github-app' : 'gh-cli'

  options.onProgress?.(`正在查询 ${options.repo}#${options.prNumber} 元数据与本机额度 (${authMode})...`)
  const [pr, quotaBefore, existingComment] = await Promise.all([
    fetchPrMetadata(options.repo, options.prNumber, stateDir),
    inspectLocalQuota({ ledgerPath }),
    fetchExistingDevilComment(options.repo, options.prNumber, stateDir).catch(() => null),
  ])

  if (options.expectedHeadSha && pr.headSha !== options.expectedHeadSha) {
    throw new Error(
      `stale_pr_head_mismatch: 工作流事件提交 ${options.expectedHeadSha.slice(0, 7)} 与当前 PR head ${pr.headSha.slice(0, 7)} 不一致，已拒绝审阅过期工作流（防止误用旧基础门禁结果）`,
    )
  }
  if (options.expectedBaseRef && pr.baseRefName !== options.expectedBaseRef) {
    throw new Error(
      `stale_pr_base_ref_mismatch: 工作流事件目标分支 ${options.expectedBaseRef} 与当前 PR base ${pr.baseRefName} 不一致，已拒绝审阅`,
    )
  }
  if (options.expectedBaseSha && pr.baseSha !== options.expectedBaseSha) {
    throw new Error(
      `stale_pr_base_mismatch: 工作流事件基线 ${options.expectedBaseSha.slice(0, 7)} 与当前 PR base ${pr.baseSha.slice(0, 7)} 不一致，已拒绝审阅`,
    )
  }

  const resolution = resolveChannelConfig(options.channel, quotaBefore)
  if (resolution.channel === 'codex-local' && !quotaBefore.codexBinary) {
    throw new Error('本机未检测到 codex CLI 可执行文件，请安装 @openai/codex 或设置 DEVIL_CI_CODEX_BIN，或在飞书卡片选择反重力/OpenAI 通道')
  }
  if (resolution.channel === 'openai-api' && !process.env.OPENAI_API_KEY?.trim()) {
    throw new Error('未检测到 OPENAI_API_KEY，无法使用 #4 OpenAI API Sol 6.2 High 通道')
  }
  if (resolution.channel === 'gemini-api' && !process.env.GEMINI_API_KEY?.trim()) {
    throw new Error('未检测到 GEMINI_API_KEY，无法使用 #5 Gemini API Neon High 通道')
  }

  options.onProgress?.(`正在拉取 ${pr.repo}#${pr.number} (${pr.baseSha.slice(0, 7)}..${pr.headSha.slice(0, 7)}) 到隔离缓存仓...`)
  const bareRepoPath = await ensureBareRepoCache(pr.repo, pr.baseSha, pr.headSha, stateDir, appClient)

  const baseLocked = await loadBaseLockedPipeline({
    repoPath: bareRepoPath,
    baseSha: pr.baseSha,
  }).catch(() => ({ pipeline: null, rawYaml: null, stepRulesText: new Map<string, string>() }))
  const mergePolicy: PipelineMergePolicy = baseLocked.pipeline?.merge
    ? { ...baseLocked.pipeline.merge }
    : { ...DEFAULT_MERGE_POLICY }

  await options.onStarted?.({ pr, resolution, quotaBefore, mergePolicy })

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
  const checkRunIds = new Map<string, number>()
  const checkRunUrls = new Map<string, string>()
  let judgeStartedAt = 0
  let judgeDurationMs = 0

  const safeStatus = async (params: {
    context: string
    state: 'pending' | 'success' | 'failure' | 'error'
    description: string
    targetUrl?: string
    checkStatus?: 'queued' | 'in_progress' | 'completed'
    checkConclusion?: 'success' | 'failure' | 'neutral' | 'skipped' | 'action_required'
  }) => {
    if (!options.publishStatus) return
    if (appClient) {
      const status = params.checkStatus ?? (params.state === 'pending' ? 'in_progress' : 'completed')
      const conclusion = status === 'completed'
        ? (params.checkConclusion ?? (params.state === 'success' ? 'success' : params.state === 'failure' ? 'failure' : 'action_required'))
        : undefined
      try {
        const res = await appClient.upsertCheckRun({
          repo: pr.repo,
          name: params.context,
          headSha: pr.headSha,
          checkRunId: checkRunIds.get(params.context),
          status,
          conclusion,
          detailsUrl: params.targetUrl ?? pr.url,
          title: params.description,
          summary: params.description,
        })
        checkRunIds.set(params.context, res.id)
        if (res.htmlUrl) checkRunUrls.set(params.context, res.htmlUrl)
      } catch {
        // Fallback to commit status below
      }
      // Keep gateContext commit status synchronized so ci.yml devil-approval's pending dot closes cleanly
      if (params.context !== gateContext && params.context !== activeJudgeContext) return
    }
    await publishCommitStatus({
      repo: pr.repo,
      sha: pr.headSha,
      context: params.context,
      state: params.state,
      description: params.description,
      targetUrl: params.targetUrl ?? pr.url,
      stateDir,
    }).catch(() => {})
  }

  let activeJudgeContext = gateContext
  const onStageEvent = async (ev: DevilStageEvent): Promise<void> => {
    if (options.onStageEvent) {
      await Promise.resolve(options.onStageEvent(ev)).catch(() => {})
    }
    if (!publishGranular) return
    if (ev.type === 'plan_done') {
      activeJudgeContext = stepStatusContext(ev.judgeName)
      const pipelineNote = ev.pipelinePath ? ` · ${ev.pipelinePath}` : ''
      await safeStatus({
        context: STAGE_STATUS_CONTEXTS.plan,
        state: 'success',
        checkStatus: 'completed',
        checkConclusion: 'success',
        description: `${ev.changedPaths} file(s) · ${ev.activeLanes.length} step(s)${pipelineNote}`,
      })
      for (const lane of ev.activeLanes) {
        const name = ev.stepNames[lane] ?? lane
        await safeStatus({
          context: stepStatusContext(name),
          state: 'pending',
          checkStatus: 'queued',
          description: `Queued (${resolution.label})`,
        })
      }
      await safeStatus({
        context: activeJudgeContext,
        state: 'pending',
        checkStatus: 'queued',
        description: `Waiting for ${ev.activeLanes.length} step(s)...`,
      })
      if (activeJudgeContext !== gateContext) {
        await safeStatus({
          context: gateContext,
          state: 'pending',
          checkStatus: 'in_progress',
          description: `Running ${ev.activeLanes.length} step(s) via ${resolution.label}...`,
        })
      }
      return
    }
    if (ev.type === 'lane_start') {
      await safeStatus({
        context: stepStatusContext(ev.stepName),
        state: 'pending',
        checkStatus: 'in_progress',
        description: `Running via ${resolution.label}...`,
      })
      return
    }
    if (ev.type === 'lane_done') {
      const sec = (ev.durationMs / 1000).toFixed(0)
      await safeStatus({
        context: stepStatusContext(ev.stepName),
        state: ev.ok ? 'success' : 'error',
        checkStatus: 'completed',
        checkConclusion: ev.ok ? 'success' : 'failure',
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
          checkStatus: 'completed',
          checkConclusion: 'skipped',
          description: `Skipped (fail-fast stopped at ${ev.stageName})`,
        })
      }
      return
    }
    if (ev.type === 'judge_start') {
      judgeStartedAt = Date.now()
      await safeStatus({
        context: activeJudgeContext,
        state: 'pending',
        checkStatus: 'in_progress',
        description: `Judge adjudicating ${ev.candidateCount} finding(s) via ${resolution.label}...`,
      })
      return
    }
    if (ev.type === 'judge_done' && judgeStartedAt > 0) {
      judgeDurationMs = Math.max(0, Date.now() - judgeStartedAt)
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
      geminiApiKey: resolution.backend === 'gemini-agent' ? process.env.GEMINI_API_KEY : undefined,
      geminiApiBaseUrl: process.env.GEMINI_API_BASE_URL,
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
  let checkRunUrl: string | undefined
  let statusState: 'success' | 'failure' | 'error' | undefined
  if (options.publishStatus) {
    options.onProgress?.(`正在追加 GitHub PR 评论并回写 Check 状态 (${authMode})...`)
    const roundNum = (existingComment?.roundCount ?? 0) + 1
    const triggerText = options.triggerLabel ?? '本机审阅触发'
    const headerNote = `> 第 **${roundNum}** 轮魔鬼审阅 · 提交 \`${pr.headSha.slice(0, 7)}\` · 引擎：**${resolution.label}**（${triggerText}）\n\n`
    commentUrl = await publishPrComment(
      pr.repo,
      pr.number,
      headerNote + reportMarkdown,
      stateDir,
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

    // When GitHub App is configured, publish native Check Run with inline PR Files Changed annotations!
    if (appClient) {
      try {
        const annotations = buildAnnotationsFromVerdict(verdict)
        const checkConclusion = verdict.conclusion === 'pass'
          ? 'success'
          : verdict.conclusion === 'blocked'
            ? 'failure'
            : 'action_required'
        const cr = await appClient.upsertCheckRun({
          repo: pr.repo,
          name: activeJudgeContext,
          headSha: pr.headSha,
          checkRunId: checkRunIds.get(activeJudgeContext),
          status: 'completed',
          conclusion: checkConclusion,
          detailsUrl: commentUrl,
          title: desc,
          summary: reportMarkdown,
          annotations,
        })
        checkRunIds.set(activeJudgeContext, cr.id)
        checkRunUrl = cr.htmlUrl
      } catch {
        // Non-fatal: fall through to commit status update below
      }
    }

    await publishCommitStatus({
      repo: pr.repo,
      sha: pr.headSha,
      state: statusState,
      description: desc,
      context: activeJudgeContext,
      targetUrl: checkRunUrl ?? commentUrl,
      stateDir,
    })
    if (activeJudgeContext !== gateContext) {
      await publishCommitStatus({
        repo: pr.repo,
        sha: pr.headSha,
        state: statusState,
        description: desc,
        context: gateContext,
        targetUrl: checkRunUrl ?? commentUrl,
        stateDir,
      })
    }
  }

  let mergeResult: DeterministicMergeResult | undefined
  let mergedAt: string | undefined
  const shouldAutoMerge = options.autoMerge === true || mergePolicy.auto === true
  const ignoreSelfCheckName = options.ignoreSelfCheck?.trim() || process.env.DEVIL_CI_SELF_CHECK_NAME?.trim() || undefined
  if (
    shouldAutoMerge
    && verdict.conclusion === 'pass'
    && verdict.errors.length === 0
    && verdict.blocking_findings.length === 0
    && verdict.unresolved_prior_ids.length === 0
  ) {
    options.onProgress?.(`审阅放行，宿主程序正在执行确定性全绿校验并原子 ${mergePolicy.method} 合并 ${pr.repo}#${pr.number}...`)
    try {
      mergeResult = await mergePrDeterministic({
        repo: pr.repo,
        prNumber: pr.number,
        expectedHeadSha: pr.headSha,
        expectedBaseRef: pr.baseRefName,
        expectedBaseSha: pr.baseSha,
        method: mergePolicy.method,
        deleteBranch: mergePolicy.deleteBranch,
        requireGitHubApp: options.requireGitHubApp,
        ignoreInProgressCheckNames: parseCheckNameList(ignoreSelfCheckName),
        stateDir,
      })
      if (mergeResult.merged) mergedAt = new Date().toISOString()
    } catch (err: unknown) {
      mergeResult = {
        merged: false,
        message: `自动合并异常：${err instanceof Error ? err.message : String(err)}`,
        actor: authMode,
      }
    }
  }

  // Aggregate base CI checks (0a~0d, Gitleaks, etc.) and Devil CI stage summaries for Feishu report card.
  const baseChecks = await fetchBaseChecksForCommit({
    repo: pr.repo,
    headSha: pr.headSha,
    stateDir,
    ignoreSelfCheck: ignoreSelfCheckName,
  })

  const blockingByLane = new Map<string, number>()
  for (const b of verdict.blocking_findings) {
    blockingByLane.set(b.lane, (blockingByLane.get(b.lane) ?? 0) + 1)
  }
  const advisoryByLane = new Map<string, number>()
  for (const a of verdict.advisory_findings) {
    advisoryByLane.set(a.lane, (advisoryByLane.get(a.lane) ?? 0) + 1)
  }

  const stageSummaries: StageCardItem[] = []
  const pipelineStages = baseLocked.pipeline?.stages ?? []
  if (pipelineStages.length > 0) {
    for (const st of pipelineStages) {
      const stepIds = new Set(st.steps.map((s) => s.id))
      const stageLanes = verdict.lanes.filter((l) => l.stageId === st.id || stepIds.has(l.lane))
      const allSkipped = stageLanes.length > 0 && stageLanes.every((l) => l.status === 'skipped')
      const anyFailed = stageLanes.some((l) => l.status === 'failed')
      let blockingCount = 0
      let advisoryCount = 0
      let maxDur = 0
      let firstBlockingUrl: string | undefined
      let firstStepUrl: string | undefined
      for (const sp of st.steps) {
        const bCount = blockingByLane.get(sp.id) ?? 0
        blockingCount += bCount
        advisoryCount += advisoryByLane.get(sp.id) ?? 0
        const url = checkRunUrls.get(stepStatusContext(sp.name))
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
      const stepLabels = st.steps.map((sp) => sp.name.replace(/^\d+[a-z]\.\s*/i, '')).join(' · ')
      const subSummary = allSkipped
        ? `Skipped${verdict.fail_fast_stopped_stage ? ` (fail_fast stopped at ${verdict.fail_fast_stopped_stage})` : ''}`
        : anyFailed
          ? `${stepLabels} (执行异常)`
          : blockingCount > 0
            ? `${stepLabels} (${blockingCount} 阻断${advisoryCount > 0 ? ` · ${advisoryCount} P3 建议` : ''})`
            : `${stepLabels} (0 阻断${advisoryCount > 0 ? ` · ${advisoryCount} P3 建议` : ''})`
      stageSummaries.push({
        id: st.id,
        name: st.name,
        status,
        durationMs: maxDur,
        subSummary,
        detailsUrl: firstBlockingUrl ?? firstStepUrl ?? checkRunUrl ?? commentUrl,
      })
    }
  } else {
    // Legacy non-pipeline repo fallback: one row per lane
    for (const l of verdict.lanes) {
      const name = l.stepName ?? l.lane
      const bCount = blockingByLane.get(l.lane) ?? 0
      const status: StageCardItem['status'] = l.status === 'failed'
        ? 'error'
        : l.status === 'skipped'
          ? 'skipped'
          : bCount > 0
            ? 'blocked'
            : 'passed'
      stageSummaries.push({
        id: l.lane,
        name,
        status,
        durationMs: l.durationMs,
        subSummary: `${l.reviewedPaths.length}/${l.assignedPaths.length} paths · ${bCount} 阻断`,
        detailsUrl: checkRunUrls.get(stepStatusContext(name)) ?? checkRunUrl ?? commentUrl,
      })
    }
  }
  const judgeName = baseLocked.pipeline?.judgeName ?? '6. Judge & Gate'
  stageSummaries.push({
    id: 'judge',
    name: judgeName,
    status: verdict.conclusion === 'pass' ? 'passed' : verdict.conclusion === 'blocked' ? 'blocked' : 'error',
    durationMs: judgeDurationMs,
    subSummary: `${verdict.blocking_findings.length} blocking · ${verdict.advisory_findings.length} advisory · ${verdict.unresolved_prior_ids.length} unresolved priors`,
    detailsUrl: checkRunUrl ?? commentUrl,
  })

  const actionsRunUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : undefined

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
    checkRunUrl,
    actionsRunUrl,
    statusState,
    mergePolicy,
    mergeResult,
    mergedAt,
    baseChecks,
    stageSummaries,
    authMode,
  }
}
