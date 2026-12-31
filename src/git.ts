import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type GitResult = {
  stdout: string
  stderr: string
}

export type WorkspaceFingerprint = {
  headSha: string
  statusPorcelain: string
  diffHeadSha256: string
  diffCachedSha256: string
}

export type PreparedWorkspace = {
  repoPath: string
  checkoutDir: string
  baseSha: string
  headSha: string
  mergeBaseSha: string
  reviewTreeSha: string
  changedPaths: string[]
  targetOnlyPaths: string[]
  rulesPath: string | null
  baseRulesText: string | null
  cleanup: () => Promise<void>
}

export function isolatedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SYSTEMROOT', 'TMPDIR', 'TMP', 'TEMP']) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_SYSTEM = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_CONFIG_COUNT = '2'
  env.GIT_CONFIG_KEY_0 = 'credential.helper'
  env.GIT_CONFIG_VALUE_0 = ''
  env.GIT_CONFIG_KEY_1 = 'core.hooksPath'
  env.GIT_CONFIG_VALUE_1 = '/dev/null'
  env.GIT_AUTHOR_NAME = 'devil-ci'
  env.GIT_AUTHOR_EMAIL = 'devil-ci@local.invalid'
  env.GIT_AUTHOR_DATE = '1970-01-01T00:00:00Z'
  env.GIT_COMMITTER_NAME = 'devil-ci'
  env.GIT_COMMITTER_EMAIL = 'devil-ci@local.invalid'
  env.GIT_COMMITTER_DATE = '1970-01-01T00:00:00Z'
  return env
}

export async function runGit(repoPath: string, args: string[], allowFailure = false): Promise<GitResult & { code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', repoPath, ...args], {
      env: isolatedGitEnv(),
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
    })
    return { stdout, stderr, code: 0 }
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string }
    if (allowFailure) {
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? ''),
        code: typeof e.code === 'number' ? e.code : 1,
      }
    }
    throw new Error(`git ${args.join(' ')} failed: ${e.stderr || e.message || String(err)}`)
  }
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function assertSafeRelativePath(candidate: string): string {
  const normalized = candidate.trim().replace(/^\/+/, '')
  if (!normalized || normalized.includes('..') || normalized.startsWith('-') || normalized.includes('\0')) {
    throw new Error(`Invalid relative rules path: ${candidate}`)
  }
  return normalized
}

export async function readFileAtCommit(repoPath: string, commitSha: string, relPath: string): Promise<string | null> {
  const safePath = assertSafeRelativePath(relPath)
  const res = await runGit(repoPath, ['show', `${commitSha}:${safePath}`], true)
  if (res.code !== 0) return null
  return res.stdout
}

export async function captureWorkspaceFingerprint(checkoutDir: string): Promise<WorkspaceFingerprint> {
  const head = (await runGit(checkoutDir, ['rev-parse', 'HEAD'])).stdout.trim()
  const status = (await runGit(checkoutDir, ['status', '--porcelain', '-z', '--untracked-files=all'])).stdout
  const diffHead = (await runGit(checkoutDir, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--binary'])).stdout
  const diffCached = (await runGit(checkoutDir, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary'])).stdout
  return {
    headSha: head,
    statusPorcelain: status,
    diffHeadSha256: sha256Text(diffHead),
    diffCachedSha256: sha256Text(diffCached),
  }
}

export function fingerprintsEqual(a: WorkspaceFingerprint, b: WorkspaceFingerprint): boolean {
  return (
    a.headSha === b.headSha
    && a.statusPorcelain === b.statusPorcelain
    && a.diffHeadSha256 === b.diffHeadSha256
    && a.diffCachedSha256 === b.diffCachedSha256
  )
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export async function prepareReviewWorkspace(options: {
  repoPath: string
  baseRef: string
  headRef: string
  workRoot: string
  rulesPath?: string
  skipMergeTree?: boolean
}): Promise<PreparedWorkspace> {
  const repoPath = resolve(options.repoPath)
  const baseSha = (await runGit(repoPath, ['rev-parse', `${options.baseRef}^{commit}`])).stdout.trim()
  const headSha = (await runGit(repoPath, ['rev-parse', `${options.headRef}^{commit}`])).stdout.trim()
  const mergeBaseRes = await runGit(repoPath, ['merge-base', baseSha, headSha], true)
  const mergeBaseSha = mergeBaseRes.code === 0 ? mergeBaseRes.stdout.trim() : baseSha

  // Changed files introduced by PR relative to merge-base (3-dot semantics).
  const changedRaw = (
    await runGit(repoPath, ['diff', '--name-only', '--diff-filter=ACDMR', mergeBaseSha, headSha])
  ).stdout
  const changedPaths = [...new Set(parseLines(changedRaw))].sort()

  // Files modified on target branch since branching, used for merge-impact analysis.
  const targetOnlyRaw = mergeBaseSha === baseSha
    ? ''
    : (await runGit(repoPath, ['diff', '--name-only', '--diff-filter=ACDMR', mergeBaseSha, baseSha])).stdout
  const targetOnlyPaths = [...new Set(parseLines(targetOnlyRaw))].sort()

  // Build simulated merge commit so reviewers inspect the real post-merge tree.
  let reviewTreeSha = headSha
  if (!options.skipMergeTree && baseSha !== headSha) {
    const mergeTreeRes = await runGit(repoPath, ['merge-tree', '--write-tree', baseSha, headSha], true)
    if (mergeTreeRes.code !== 0) {
      throw new Error(`merge_conflict: 无法将 ${options.headRef} 无冲突合并到 ${options.baseRef}，请先同步目标分支并解决冲突后再审。\n${mergeTreeRes.stdout || mergeTreeRes.stderr}`)
    }
    const treeHash = mergeTreeRes.stdout.trim().split(/\s+/)[0] ?? ''
    if (!/^[0-9a-f]{40}$/.test(treeHash)) {
      throw new Error(`merge_tree_invalid: unexpected git merge-tree output: ${mergeTreeRes.stdout}`)
    }
    const commitRes = await runGit(repoPath, [
      'commit-tree', treeHash, '-p', baseSha, '-p', headSha, '-m', 'devil-ci test-merge',
    ])
    reviewTreeSha = commitRes.stdout.trim()
  }

  // CRITICAL ANTI-CHEAT: Load project review rules strictly from baseSha, never from PR head!
  const candidateRulesPath = options.rulesPath?.trim() || '.devilci/rules.md'
  const baseRulesText = await readFileAtCommit(repoPath, baseSha, candidateRulesPath)
  const rulesPath = baseRulesText !== null ? assertSafeRelativePath(candidateRulesPath) : null

  const checkoutDir = join(resolve(options.workRoot), 'checkout')
  await mkdir(resolve(options.workRoot), { recursive: true, mode: 0o700 })
  await runGit(repoPath, ['worktree', 'prune'], true)
  await runGit(repoPath, ['worktree', 'add', '--detach', checkoutDir, reviewTreeSha])

  const cleanup = async () => {
    await runGit(repoPath, ['worktree', 'remove', '--force', checkoutDir], true)
    await runGit(repoPath, ['worktree', 'prune'], true)
    await rm(checkoutDir, { recursive: true, force: true }).catch(() => undefined)
  }

  return {
    repoPath,
    checkoutDir,
    baseSha,
    headSha,
    mergeBaseSha,
    reviewTreeSha,
    changedPaths,
    targetOnlyPaths,
    rulesPath,
    baseRulesText,
    cleanup,
  }
}
