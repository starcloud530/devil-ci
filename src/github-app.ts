import { createSign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { redactSecrets } from './codex.ts'
import type { DevilVerdict, MergeMethod, ResolvedFindingDecision } from './types.ts'

export type GitHubAppConfig = {
  appId: string
  privateKeyPem: string
  apiBaseUrl?: string
}

export type CheckRunAnnotation = {
  path: string
  start_line: number
  end_line: number
  annotation_level: 'notice' | 'warning' | 'failure'
  title: string
  message: string
}

export type UpsertCheckRunParams = {
  repo: string
  name: string
  headSha: string
  checkRunId?: number
  status: 'queued' | 'in_progress' | 'completed'
  conclusion?: 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled' | 'action_required'
  detailsUrl?: string
  title: string
  summary: string
  text?: string
  annotations?: CheckRunAnnotation[]
}

export type DeterministicMergeResult = {
  merged: boolean
  sha?: string
  message: string
  branchDeleted?: boolean
  actor: 'github-app' | 'gh-cli'
}

type CachedToken = {
  installationId: number
  token: string
  expiresAtMs: number
}

const MAX_TOKEN_CACHE_ENTRIES = 64
const MAX_ANNOTATIONS_PER_REQUEST = 50
const DEFAULT_API_BASE = 'https://api.github.com'

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * Generates an RS256 GitHub App JWT using Node built-in `node:crypto` (zero external dependencies).
 */
export function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64UrlEncode(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + 540, // 9 minutes (< 10 min GitHub hard cap)
    iss: appId.trim(),
  }))
  const signingInput = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const sig = signer.sign(privateKeyPem)
  return `${signingInput}.${base64UrlEncode(sig)}`
}

export function loadGitHubAppConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  defaultDir = join(homedir(), '.devil-ci'),
): GitHubAppConfig | null {
  const appId = env.DEVIL_CI_GITHUB_APP_ID?.trim()
  if (!appId) return null

  let privateKeyPem = env.DEVIL_CI_GITHUB_APP_PRIVATE_KEY?.trim() ?? ''
  if (privateKeyPem && privateKeyPem.includes('\\n') && !privateKeyPem.includes('\n')) {
    privateKeyPem = privateKeyPem.replace(/\\n/g, '\n')
  }
  if (!privateKeyPem) {
    const keyPath = env.DEVIL_CI_GITHUB_APP_PRIVATE_KEY_PATH?.trim() || join(defaultDir, 'github-app.pem')
    const absPath = resolve(keyPath)
    if (!existsSync(absPath)) {
      throw new Error(`github_app_missing_key: 已配置 DEVIL_CI_GITHUB_APP_ID=${appId}，但找不到私钥文件 ${absPath}`)
    }
    privateKeyPem = readFileSync(absPath, 'utf8').trim()
  }
  if (!privateKeyPem.includes('PRIVATE KEY')) {
    throw new Error('github_app_invalid_key: GitHub App 私钥缺少 PEM PRIVATE KEY 标头')
  }

  return {
    appId,
    privateKeyPem,
    apiBaseUrl: env.DEVIL_CI_GITHUB_API_URL?.trim() || DEFAULT_API_BASE,
  }
}

export function buildAnnotationsFromVerdict(verdict: DevilVerdict): CheckRunAnnotation[] {
  const toAnnotation = (item: ResolvedFindingDecision, level: CheckRunAnnotation['annotation_level']): CheckRunAnnotation => {
    const f = item.finding
    const prio = item.adjudication ? item.adjudication.final_priority : f.priority
    const line = Math.max(1, Math.floor(f.line || 1))
    const msgParts = [
      `[P${prio}] ${f.title}`,
      `触发路径：${f.trigger}`,
      `实际后果：${f.impact}`,
      `修复要求：${f.required_fix}`,
    ]
    if (f.missing_test) msgParts.push(`需补测试：${f.missing_test}`)
    return {
      path: f.path,
      start_line: line,
      end_line: line,
      annotation_level: level,
      title: `Devil CI P${prio} (${f.category}) · ${f.id}`.slice(0, 250),
      message: msgParts.join('\n').slice(0, 4000),
    }
  }

  const out: CheckRunAnnotation[] = []
  for (const item of verdict.blocking_findings) {
    const prio = item.adjudication ? item.adjudication.final_priority : item.finding.priority
    out.push(toAnnotation(item, prio <= 1 ? 'failure' : 'warning'))
  }
  for (const item of verdict.advisory_findings) {
    out.push(toAnnotation(item, 'notice'))
  }
  return out
}

export class GitHubAppClient {
  readonly appId: string
  private readonly privateKeyPem: string
  private readonly apiBaseUrl: string
  private readonly tokenCache = new Map<string, CachedToken>()
  private readonly inFlightTokens = new Map<string, Promise<CachedToken>>()

  constructor(config: GitHubAppConfig) {
    this.appId = config.appId.trim()
    this.privateKeyPem = config.privateKeyPem
    this.apiBaseUrl = (config.apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/g, '')
  }

  private async rawFetchJson<T>(
    method: string,
    path: string,
    authBearer: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const url = `${this.apiBaseUrl}${path.startsWith('/') ? path : `/${path}`}`
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${authBearer}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'devil-ci-github-app',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    let parsed: unknown = {}
    if (text.trim()) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { raw: text }
      }
    }
    if (!res.ok) {
      const safeDetail = redactSecrets(text, [authBearer, this.privateKeyPem]).slice(0, 400)
      throw new Error(`GitHub App API ${method} ${path} failed (HTTP ${res.status}): ${safeDetail}`)
    }
    return { status: res.status, data: parsed as T }
  }

  async getInstallationToken(repo: string): Promise<string> {
    const key = repo.trim().toLowerCase()
    const cached = this.tokenCache.get(key)
    const now = Date.now()
    if (cached && cached.expiresAtMs - now > 5 * 60 * 1000) {
      return cached.token
    }

    const existingPromise = this.inFlightTokens.get(key)
    if (existingPromise) {
      return (await existingPromise).token
    }

    const fetchPromise = (async (): Promise<CachedToken> => {
      const jwt = createGitHubAppJwt(this.appId, this.privateKeyPem)
      const instRes = await this.rawFetchJson<{ id: number }>(
        'GET',
        `/repos/${repo}/installation`,
        jwt,
      )
      const installationId = instRes.data.id
      if (!installationId) {
        throw new Error(`github_app_not_installed: GitHub App (${this.appId}) 尚未安装到仓库 ${repo}`)
      }
      const tokenRes = await this.rawFetchJson<{ token: string; expires_at: string }>(
        'POST',
        `/app/installations/${installationId}/access_tokens`,
        jwt,
        {},
      )
      const expiresAtMs = Date.parse(tokenRes.data.expires_at) || (Date.now() + 50 * 60 * 1000)
      const entry: CachedToken = { installationId, token: tokenRes.data.token, expiresAtMs }
      if (this.tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
        const oldestKey = this.tokenCache.keys().next().value
        if (oldestKey) this.tokenCache.delete(oldestKey)
      }
      this.tokenCache.set(key, entry)
      return entry
    })()

    this.inFlightTokens.set(key, fetchPromise)
    try {
      return (await fetchPromise).token
    } finally {
      this.inFlightTokens.delete(key)
    }
  }

  async repoRequest<T>(repo: string, method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.getInstallationToken(repo)
    const res = await this.rawFetchJson<T>(method, path, token, body)
    return res.data
  }

  /**
   * Creates or updates a native GitHub Check Run (with optional inline PR Files Changed annotations).
   * Automatically batches > 50 annotations to respect GitHub Checks API per-request limits.
   */
  async upsertCheckRun(params: UpsertCheckRunParams): Promise<{ id: number; htmlUrl?: string }> {
    const annotations = params.annotations ?? []
    const firstBatch = annotations.slice(0, MAX_ANNOTATIONS_PER_REQUEST)
    const output: Record<string, unknown> = {
      title: params.title.slice(0, 250),
      summary: params.summary.slice(0, 60_000),
    }
    if (params.text) {
      output.text = params.text.slice(0, 60_000)
    }
    if (firstBatch.length > 0) {
      output.annotations = firstBatch
    }

    const payload: Record<string, unknown> = {
      name: params.name,
      head_sha: params.headSha,
      status: params.status,
      output,
    }
    if (params.detailsUrl) payload.details_url = params.detailsUrl
    if (params.status === 'completed') {
      payload.conclusion = params.conclusion ?? 'neutral'
      payload.completed_at = new Date().toISOString()
    }

    let checkRunId = params.checkRunId
    let htmlUrl: string | undefined
    if (checkRunId) {
      const updated = await this.repoRequest<{ id: number; html_url?: string }>(
        params.repo,
        'PATCH',
        `/repos/${params.repo}/check-runs/${checkRunId}`,
        payload,
      )
      checkRunId = updated.id
      htmlUrl = updated.html_url
    } else {
      const created = await this.repoRequest<{ id: number; html_url?: string }>(
        params.repo,
        'POST',
        `/repos/${params.repo}/check-runs`,
        payload,
      )
      checkRunId = created.id
      htmlUrl = created.html_url
    }

    // Batch any remaining annotations beyond the first 50
    for (let offset = MAX_ANNOTATIONS_PER_REQUEST; offset < annotations.length; offset += MAX_ANNOTATIONS_PER_REQUEST) {
      const batch = annotations.slice(offset, offset + MAX_ANNOTATIONS_PER_REQUEST)
      await this.repoRequest(
        params.repo,
        'PATCH',
        `/repos/${params.repo}/check-runs/${checkRunId}`,
        {
          output: {
            title: params.title.slice(0, 250),
            summary: params.summary.slice(0, 60_000),
            annotations: batch,
          },
        },
      )
    }

    return { id: checkRunId, htmlUrl }
  }

  /**
   * Deterministic, fail-closed PR merge via GitHub App (`app/<slug>`).
   * Verifies PR open/non-draft/mergeable, head SHA match, zero failing/pending checks or statuses,
   * and uses GitHub's atomic `sha` CAS lock on `PUT /pulls/{n}/merge` to prevent TOCTOU races.
   *
   * When invoked from inside a GitHub Actions job (e.g. a self-hosted `devil` job in the same workflow),
   * `ignoreInProgressCheckNames` allows skipping ONLY that exact in-progress/queued check run name
   * (never a completed failure/cancelled check, and never any other check).
   */
  async deterministicMergePr(params: {
    repo: string
    prNumber: number
    expectedHeadSha: string
    expectedBaseRef?: string
    expectedBaseSha?: string
    method?: MergeMethod
    deleteBranch?: boolean
    ignoreInProgressCheckNames?: string[]
  }): Promise<DeterministicMergeResult> {
    const mergeMethod: MergeMethod = params.method ?? 'squash'
    const ignoreNames = new Set((params.ignoreInProgressCheckNames ?? []).map((n) => n.trim()).filter(Boolean))
    const pr = await this.repoRequest<{
      state: string
      draft: boolean
      mergeable: boolean | null
      mergeable_state?: string
      title: string
      head: { sha: string; ref: string; repo?: { full_name?: string } | null }
      base: { ref: string; sha?: string; repo?: { full_name?: string } | null }
    }>(params.repo, 'GET', `/repos/${params.repo}/pulls/${params.prNumber}`)

    if (pr.state !== 'open') {
      return { merged: false, message: `PR #${params.prNumber} 当前状态为 ${pr.state}，已跳过合并。`, actor: 'github-app' }
    }
    if (pr.draft) {
      return { merged: false, message: `PR #${params.prNumber} 仍为 Draft，拒绝自动合并。`, actor: 'github-app' }
    }
    if (pr.head.sha !== params.expectedHeadSha) {
      return {
        merged: false,
        message: `PR #${params.prNumber} 已有新提交（当前 ${pr.head.sha.slice(0, 7)} != 已审 ${params.expectedHeadSha.slice(0, 7)}），拒绝合入未经审阅的代码。`,
        actor: 'github-app',
      }
    }
    if (params.expectedBaseRef && pr.base.ref !== params.expectedBaseRef) {
      return {
        merged: false,
        message: `PR #${params.prNumber} 目标分支已变更（当前 ${pr.base.ref} != 已审 ${params.expectedBaseRef}），拒绝沿用旧分支策略合入。`,
        actor: 'github-app',
      }
    }
    if (params.expectedBaseSha && pr.base.sha && pr.base.sha !== params.expectedBaseSha) {
      return {
        merged: false,
        message: `PR #${params.prNumber} 目标分支基线已推进（当前 ${pr.base.sha.slice(0, 7)} != 已审 ${params.expectedBaseSha.slice(0, 7)}），需重新运行门禁后再合并。`,
        actor: 'github-app',
      }
    }
    if (pr.mergeable === false) {
      return { merged: false, message: `PR #${params.prNumber} 存在合并冲突，无法自动合并。`, actor: 'github-app' }
    }

    // Verify ALL check runs on expectedHeadSha are completed and green (success / skipped / neutral)
    const checkRunsRes = await this.repoRequest<{
      check_runs: Array<{ name: string; status: string; conclusion: string | null; app?: { slug?: string } }>
    }>(params.repo, 'GET', `/repos/${params.repo}/commits/${params.expectedHeadSha}/check-runs?per_page=100`)

    const badCheckRuns = (checkRunsRes.check_runs ?? []).filter((cr) => {
      if (cr.status !== 'completed') {
        const isSelfActionsJob = ignoreNames.has(cr.name)
          && (cr.app?.slug === undefined || cr.app.slug === 'github-actions')
        if (isSelfActionsJob) return false
        return true
      }
      return cr.conclusion !== 'success' && cr.conclusion !== 'skipped' && cr.conclusion !== 'neutral'
    })
    if (badCheckRuns.length > 0) {
      const summary = badCheckRuns.slice(0, 5).map((c) => `${c.name}(${c.status}/${c.conclusion ?? 'none'})`).join(', ')
      return { merged: false, message: `仍有未通过或进行中的 Check Run：${summary}`, actor: 'github-app' }
    }

    // Verify ALL commit statuses on expectedHeadSha are success
    const statusRes = await this.repoRequest<{
      state: string
      statuses: Array<{ context: string; state: string }>
    }>(params.repo, 'GET', `/repos/${params.repo}/commits/${params.expectedHeadSha}/status`)

    const badStatuses = (statusRes.statuses ?? []).filter((s) => s.state !== 'success')
    if (badStatuses.length > 0) {
      const summary = badStatuses.slice(0, 5).map((s) => `${s.context}(${s.state})`).join(', ')
      return { merged: false, message: `仍有未通过的 Commit Status：${summary}`, actor: 'github-app' }
    }

    // Atomic CAS merge locked to expectedHeadSha
    const mergeBody: Record<string, string> = {
      sha: params.expectedHeadSha,
      merge_method: mergeMethod,
    }
    if (mergeMethod === 'squash' || mergeMethod === 'merge') {
      mergeBody.commit_title = `${pr.title} (#${params.prNumber})`
    }
    const mergeRes = await this.repoRequest<{ merged: boolean; sha?: string; message?: string }>(
      params.repo,
      'PUT',
      `/repos/${params.repo}/pulls/${params.prNumber}/merge`,
      mergeBody,
    )

    if (!mergeRes.merged) {
      return {
        merged: false,
        message: `GitHub Merge API 未合入：${mergeRes.message ?? 'unknown'}`,
        actor: 'github-app',
      }
    }

    let branchDeleted = false
    let branchPreservedNote = ''
    const sameRepo = pr.head.repo?.full_name?.toLowerCase() === params.repo.toLowerCase()
    if (params.deleteBranch !== false && sameRepo && pr.head.ref && pr.head.ref !== pr.base.ref) {
      try {
        const encodedRef = pr.head.ref.split('/').map((seg) => encodeURIComponent(seg)).join('/')
        // Guard against deleting a branch that received a newer commit after merge completed.
        const currentRef = await this.repoRequest<{ object?: { sha?: string } }>(
          params.repo,
          'GET',
          `/repos/${params.repo}/git/ref/heads/${encodedRef}`,
        )
        if (currentRef.object?.sha === params.expectedHeadSha) {
          await this.repoRequest(params.repo, 'DELETE', `/repos/${params.repo}/git/refs/heads/${encodedRef}`)
          branchDeleted = true
        } else if (currentRef.object?.sha) {
          branchPreservedNote = `（源分支已推进至 ${currentRef.object.sha.slice(0, 7)}，已保留未合入提交）`
        }
      } catch {
        // Non-fatal: branch may already be auto-deleted by repo setting.
      }
    }

    const methodLabel = mergeMethod === 'squash' ? 'Squash' : mergeMethod === 'rebase' ? 'Rebase' : 'Merge'
    return {
      merged: true,
      sha: mergeRes.sha,
      message: `已由 GitHub App 原子 ${methodLabel} 合并到 ${pr.base.ref}（commit ${mergeRes.sha?.slice(0, 7) ?? 'unknown'}）${branchPreservedNote}`,
      branchDeleted,
      actor: 'github-app',
    }
  }

  async deterministicSquashMergePr(params: {
    repo: string
    prNumber: number
    expectedHeadSha: string
    deleteBranch?: boolean
    ignoreInProgressCheckNames?: string[]
  }): Promise<DeterministicMergeResult> {
    return this.deterministicMergePr({ ...params, method: 'squash' })
  }
}
