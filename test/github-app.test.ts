import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { buildApprovalCard, buildMergeResultCard, buildResultCard, buildRunningCard } from '../src/feishu-cards.ts'
import {
  buildAnnotationsFromVerdict,
  createGitHubAppJwt,
  GitHubAppClient,
  type CheckRunAnnotation,
} from '../src/github-app.ts'
import { isPendingApprovalCommit, mergePrDeterministic } from '../src/pr.ts'
import type { DevilVerdict } from '../src/types.ts'

function generateTestRsaKeypair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

test('createGitHubAppJwt produces valid RS256 JWT verifiable with matching public key', () => {
  const { publicKey, privateKey } = generateTestRsaKeypair()
  const jwt = createGitHubAppJwt('123456', privateKey, 1_700_000_000)
  const parts = jwt.split('.')
  assert.equal(parts.length, 3)

  const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg: string; typ: string }
  const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { iss: string; iat: number; exp: number }
  assert.equal(header.alg, 'RS256')
  assert.equal(payload.iss, '123456')
  assert.equal(payload.iat, 1_700_000_000 - 60)
  assert.equal(payload.exp, 1_700_000_000 + 540)

  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  verifier.end()
  const ok = verifier.verify(publicKey, Buffer.from(parts[2]!, 'base64url'))
  assert.equal(ok, true)
})

test('GitHubAppClient caches installation tokens, batches >50 Check Run annotations, and enforces deterministic merge gates', async () => {
  const { privateKey } = generateTestRsaKeypair()
  let tokenMintCount = 0
  let checkRunPostCount = 0
  let checkRunPatchCount = 0
  const annotationBatchSizes: number[] = []
  let mergePayloadReceived: Record<string, unknown> | null = null
  let deletedBranchRef: string | null = null

  let mockPrState: {
    state: string
    draft: boolean
    mergeable: boolean | null
    headSha: string
    baseRef: string
    baseSha: string
    headRefLiveSha: string
    checkRuns: Array<{ name: string; status: string; conclusion: string | null }>
    statuses: Array<{ context: string; state: string }>
  } = {
    state: 'open',
    draft: false,
    mergeable: true,
    headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    baseRef: 'main',
    baseSha: '1111111111111111111111111111111111111111',
    headRefLiveSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    checkRuns: [
      { name: '0a. Core & Audit', status: 'completed', conclusion: 'success' },
      { name: 'devil-ci / 6. Judge & Gate', status: 'completed', conclusion: 'success' },
    ],
    statuses: [{ context: 'devil-ci / 6. Judge & Gate', state: 'success' }],
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const ch of req) chunks.push(ch as Buffer)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {}
    const url = req.url ?? ''

    if (req.method === 'GET' && url === '/repos/example/demo/installation') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 9001 }))
      return
    }
    if (req.method === 'POST' && url === '/app/installations/9001/access_tokens') {
      tokenMintCount += 1
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        token: 'ghs_mock_installation_token_001',
        expires_at: new Date(Date.now() + 55 * 60 * 1000).toISOString(),
      }))
      return
    }
    if (req.method === 'POST' && url === '/repos/example/demo/check-runs') {
      checkRunPostCount += 1
      const output = body.output as { annotations?: unknown[] } | undefined
      annotationBatchSizes.push(output?.annotations?.length ?? 0)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 777, html_url: 'https://github.com/example/demo/runs/777' }))
      return
    }
    if (req.method === 'PATCH' && url === '/repos/example/demo/check-runs/777') {
      checkRunPatchCount += 1
      const output = body.output as { annotations?: unknown[] } | undefined
      annotationBatchSizes.push(output?.annotations?.length ?? 0)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 777, html_url: 'https://github.com/example/demo/runs/777' }))
      return
    }
    if (req.method === 'GET' && url === '/repos/example/demo/pulls/42') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        state: mockPrState.state,
        draft: mockPrState.draft,
        mergeable: mockPrState.mergeable,
        title: 'feat: awesome change',
        head: { sha: mockPrState.headSha, ref: 'feat/awesome', repo: { full_name: 'example/demo' } },
        base: { ref: mockPrState.baseRef, sha: mockPrState.baseSha, repo: { full_name: 'example/demo' } },
      }))
      return
    }
    if (req.method === 'GET' && url.startsWith('/repos/example/demo/git/ref/heads/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: { sha: mockPrState.headRefLiveSha } }))
      return
    }
    if (req.method === 'GET' && url.startsWith('/repos/example/demo/commits/') && url.includes('/check-runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ check_runs: mockPrState.checkRuns }))
      return
    }
    if (req.method === 'GET' && url.startsWith('/repos/example/demo/commits/') && url.endsWith('/status')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ state: 'success', statuses: mockPrState.statuses }))
      return
    }
    if (req.method === 'PUT' && url === '/repos/example/demo/pulls/42/merge') {
      mergePayloadReceived = body
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ merged: true, sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', message: 'Pull Request successfully merged' }))
      return
    }
    if (req.method === 'DELETE' && url.startsWith('/repos/example/demo/git/refs/heads/')) {
      deletedBranchRef = url
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end(JSON.stringify({ message: `unhandled ${req.method} ${url}` }))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as AddressInfo
  const client = new GitHubAppClient({
    appId: '123456',
    privateKeyPem: privateKey,
    apiBaseUrl: `http://127.0.0.1:${addr.port}`,
  })

  try {
    // 1. Concurrent token requests deduplicate via singleflight and cache cleanly
    const [t1, t2] = await Promise.all([
      client.getInstallationToken('example/demo'),
      client.getInstallationToken('example/demo'),
    ])
    assert.equal(t1, 'ghs_mock_installation_token_001')
    assert.equal(t2, t1)
    assert.equal(tokenMintCount, 1)

    // 2. Check Run with 65 annotations batches cleanly into 50 (POST) + 15 (PATCH)
    const annotations: CheckRunAnnotation[] = Array.from({ length: 65 }, (_, i) => ({
      path: 'src/a.ts',
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: 'warning',
      title: `Finding ${i}`,
      message: 'detail',
    }))
    const cr = await client.upsertCheckRun({
      repo: 'example/demo',
      name: 'devil-ci / 6. Judge & Gate',
      headSha: mockPrState.headSha,
      status: 'completed',
      conclusion: 'failure',
      title: 'Blocked',
      summary: 'Summary',
      annotations,
    })
    assert.equal(cr.id, 777)
    assert.equal(checkRunPostCount, 1)
    assert.equal(checkRunPatchCount, 1)
    assert.deepEqual(annotationBatchSizes, [50, 15])

    // 3. Negative fail-closed merge gates:
    // 3a. Head SHA mismatch (new unreviewed commit)
    const shaMismatch = await client.deterministicSquashMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: 'cccccccccccccccccccccccccccccccccccccccc',
    })
    assert.equal(shaMismatch.merged, false)
    assert.match(shaMismatch.message, /已有新提交/)

    // 3b. Failing check run blocks merge
    mockPrState.checkRuns = [{ name: '0c. Server Tests', status: 'completed', conclusion: 'failure' }]
    const failingCr = await client.deterministicSquashMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
    })
    assert.equal(failingCr.merged, false)
    assert.match(failingCr.message, /0c\. Server Tests/)

    // 3c. Pending commit status blocks merge
    mockPrState.checkRuns = [{ name: '0a. Core & Audit', status: 'completed', conclusion: 'success' }]
    mockPrState.statuses = [{ context: 'devil-ci / 6. Judge & Gate', state: 'pending' }]
    const pendingSt = await client.deterministicSquashMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
    })
    assert.equal(pendingSt.merged, false)
    assert.match(pendingSt.message, /Commit Status/)

    // 3d. Self-hosted Actions job in_progress: blocked without ignoreInProgressCheckNames,
    // allowed ONLY for that exact in-progress job when specified, NEVER allowed if another check is in_progress or if it failed!
    mockPrState.statuses = [{ context: 'devil-ci / 6. Judge & Gate', state: 'success' }]
    mockPrState.checkRuns = [
      { name: '0a. Core & Audit', status: 'completed', conclusion: 'success' },
      { name: 'devil', status: 'in_progress', conclusion: null },
    ]
    const blockedBySelf = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
    })
    assert.equal(blockedBySelf.merged, false)
    assert.match(blockedBySelf.message, /devil/)

    // Even with ignoreInProgressCheckNames=['devil'], a DIFFERENT in_progress check must still block!
    mockPrState.checkRuns = [
      { name: 'Gitleaks secret scan', status: 'in_progress', conclusion: null },
      { name: 'devil', status: 'in_progress', conclusion: null },
    ]
    const blockedByOther = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      ignoreInProgressCheckNames: ['devil'],
    })
    assert.equal(blockedByOther.merged, false)
    assert.match(blockedByOther.message, /Gitleaks/)

    // Even with ignoreInProgressCheckNames=['devil'], a COMPLETED FAILURE on 'devil' must still block!
    mockPrState.checkRuns = [
      { name: '0a. Core & Audit', status: 'completed', conclusion: 'success' },
      { name: 'devil', status: 'completed', conclusion: 'failure' },
    ]
    const blockedByFailedSelf = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      ignoreInProgressCheckNames: ['devil'],
    })
    assert.equal(blockedByFailedSelf.merged, false)
    assert.match(blockedByFailedSelf.message, /devil/)

    // 3e. Target branch (base.ref) changed during review while headSha stayed identical -> MUST refuse merge!
    mockPrState.statuses = [{ context: 'devil-ci / 6. Judge & Gate', state: 'success' }]
    mockPrState.checkRuns = [{ name: '0a. Core & Audit', status: 'completed', conclusion: 'success' }]
    mockPrState.baseRef = 'release'
    const baseRefChanged = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      expectedBaseRef: 'main',
      expectedBaseSha: mockPrState.baseSha,
    })
    assert.equal(baseRefChanged.merged, false)
    assert.match(baseRefChanged.message, /目标分支已变更/)
    mockPrState.baseRef = 'main'

    // 3f. Target branch base SHA advanced during review -> MUST refuse merge!
    const baseShaChanged = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      expectedBaseRef: 'main',
      expectedBaseSha: '9999999999999999999999999999999999999999',
    })
    assert.equal(baseShaChanged.merged, false)
    assert.match(baseShaChanged.message, /目标分支基线已推进/)

    // 4a. Post-merge branch deletion safety: if source branch advanced to newer commit B after merge,
    // branch MUST be preserved (DELETE never called)!
    mockPrState.checkRuns = [
      { name: '0a. Core & Audit', status: 'completed', conclusion: 'success' },
      { name: 'devil', status: 'in_progress', conclusion: null },
    ]
    mockPrState.headRefLiveSha = 'dddddddddddddddddddddddddddddddddddddddd'
    deletedBranchRef = null
    const mergedPreservingBranch = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      expectedBaseRef: 'main',
      expectedBaseSha: mockPrState.baseSha,
      method: 'squash',
      deleteBranch: true,
      ignoreInProgressCheckNames: ['devil'],
    })
    assert.equal(mergedPreservingBranch.merged, true)
    assert.equal(mergedPreservingBranch.branchDeleted, false)
    assert.equal(deletedBranchRef, null)
    assert.match(mergedPreservingBranch.message, /已保留未合入提交/)

    // 4b. Positive path: all green + branch still at expectedHeadSha -> atomic CAS merge + branch deleted!
    mockPrState.headRefLiveSha = mockPrState.headSha
    const merged = await client.deterministicMergePr({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: mockPrState.headSha,
      expectedBaseRef: 'main',
      expectedBaseSha: mockPrState.baseSha,
      method: 'squash',
      deleteBranch: true,
      ignoreInProgressCheckNames: ['devil'],
    })
    assert.equal(merged.merged, true)
    assert.equal(merged.actor, 'github-app')
    assert.equal(merged.branchDeleted, true)
    assert.ok(mergePayloadReceived)
    const mergeBody = mergePayloadReceived as Record<string, unknown>
    assert.equal(mergeBody.sha, mockPrState.headSha)
    assert.equal(mergeBody.merge_method, 'squash')
    assert.equal(deletedBranchRef, '/repos/example/demo/git/refs/heads/feat/awesome')
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('buildAnnotationsFromVerdict maps P0/P1 to failure, P2 to warning, P3 to notice, and Feishu cards include merge controls', () => {
  const verdict: DevilVerdict = {
    schema_version: 1,
    conclusion: 'pass',
    mode: 'nightmare',
    base_sha: '111',
    head_sha: '222',
    merge_base_sha: '111',
    review_tree_sha: '333',
    rules_path: null,
    rules_sha256: 'r',
    context_sha256: 'c',
    changed_paths: ['src/app.ts'],
    target_only_paths: [],
    lanes: [],
    total_usage: { model: null, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, pricing_note: '' },
    blocking_findings: [
      {
        lane: 'bug-resilience-audit',
        finding: {
          id: 'b-1', path: 'src/a.ts', line: 10, priority: 1, category: 'race',
          title: 'Race bug', trigger: 't', impact: 'i', evidence: 'e', required_fix: 'fix', missing_test: 'add test',
        },
        adjudication: { finding_id: 'b-1', verdict: 'block', confidence: 0.95, final_priority: 1, reason: 'ok', counter_evidence: null },
        blocking: true,
        blockReason: 'P1',
      },
      {
        lane: 'external-protocol',
        finding: {
          id: 'e-1', path: 'src/b.ts', line: 20, priority: 2, category: 'protocol',
          title: 'Ambiguous field', trigger: 't', impact: 'i', evidence: 'e', required_fix: 'fix', missing_test: null,
        },
        adjudication: { finding_id: 'e-1', verdict: 'block', confidence: 0.85, final_priority: 2, reason: 'ok', counter_evidence: null },
        blocking: true,
        blockReason: 'P2',
      },
    ],
    advisory_findings: [
      {
        lane: 'code-aesthetics',
        finding: {
          id: 'a-1', path: 'src/huge.ts', line: 1, priority: 3, category: 'large-source-file',
          title: 'Large file warning', trigger: 't', impact: 'i', evidence: 'e', required_fix: 'split', missing_test: null,
        },
        adjudication: null,
        blocking: false,
        blockReason: 'P3',
      },
    ],
    dismissed_findings: [],
    unresolved_prior_ids: [],
    errors: [],
    duration_ms: 1000,
  }

  const anns = buildAnnotationsFromVerdict(verdict)
  assert.equal(anns.length, 3)
  assert.equal(anns[0]?.annotation_level, 'failure')
  assert.equal(anns[1]?.annotation_level, 'warning')
  assert.equal(anns[2]?.annotation_level, 'notice')

  const pr = {
    repo: 'example/demo',
    number: 42,
    title: 'feat: test',
    body: '',
    author: 'dev',
    url: 'https://github.com/example/demo/pull/42',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feat/test',
    baseSha: '1111111',
    headSha: '2222222',
    changedFiles: 1,
  }
  const quota = {
    capturedAt: new Date().toISOString(),
    agyAvailable: true,
    agyBinary: 'agy',
    agyGemini: { name: 'Gemini', fiveHourPct: 90, weeklyPct: 90, minPct: 90 },
    agyClaude: { name: 'Claude', fiveHourPct: 95, weeklyPct: 95, minPct: 95 },
    codexBinary: null,
    codexLoggedIn: false,
    codexQuota: null,
    codexTodayRuns: 0,
    codexRateLimitedRecently: false,
    openaiApiConfigured: false,
    openaiMonthlyBudgetUsd: 200,
    openaiMonthlyEstimatedUsd: 0,
    geminiApiConfigured: true,
    geminiMonthlyEstimatedUsd: 0,
    recommended: 'agy-gemini' as const,
    recommendedReason: '#1 反重力 Gemini Neon High 剩余 90%',
    recommendedFree: 'agy-gemini' as const,
    recommendedFreeReason: '#1 反重力 Gemini Neon High 剩余 90%',
  }

  // Approval card no longer shows a per-click auto-merge button; instead it displays repo-level base-locked policy
  const approvalCard = JSON.stringify(buildApprovalCard({
    pr,
    quota,
    mergePolicy: { auto: true, method: 'squash', deleteBranch: true },
    degradedReason: '本机免费套餐均已见底',
  }))
  assert.doesNotMatch(approvalCard, /批准并通过后自动合并/)
  assert.match(approvalCard, /过审全绿后自动 Squash 合并并删分支/)
  assert.match(approvalCard, /已自动降级为人工审批/)

  const autoRunCard = JSON.stringify(buildRunningCard({
    repo: pr.repo,
    prNumber: pr.number,
    prTitle: pr.title,
    prAuthor: pr.author,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headSha: pr.headSha,
    channelLabel: '反重力 Gemini Neon High',
    channelTier: 1,
    autoDispatched: true,
    quotaReason: '#1 反重力 Gemini Neon High 剩余 90%',
    mergePolicy: { auto: true, method: 'squash', deleteBranch: true },
    actionsRunUrl: 'https://github.com/example/demo/actions/runs/999',
  }))
  assert.match(autoRunCard, /Devil CI Started/)
  assert.match(autoRunCard, /View Actions Run/)

  const passCard = JSON.stringify(buildResultCard({
    pr,
    resolution: { channel: 'agy-gemini', tier: 1, label: '反重力 Gemini Neon High', backend: 'agy', prosecutorEffort: 'high', judgeEffort: 'high' },
    verdict: { ...verdict, blocking_findings: [] },
    quotaAfter: quota,
    commentUrl: 'https://github.com/example/demo/pull/42#issuecomment-1',
    checkRunUrl: 'https://github.com/example/demo/runs/777',
    actionsRunUrl: 'https://github.com/example/demo/actions/runs/999',
    baseChecks: [
      { name: '0a. Core & Audit', status: 'completed', conclusion: 'success', durationMs: 77_000, htmlUrl: 'https://github.com/example/demo/runs/101' },
      { name: '0b. Orchestrate Tests', status: 'completed', conclusion: 'success', durationMs: 59_000, htmlUrl: 'https://github.com/example/demo/runs/102' },
    ],
    stageSummaries: [
      { id: 'stage-1', name: '1. 交付与文档', status: 'passed', durationMs: 34_000, subSummary: '1a · 1b · 1c (0 阻断)', detailsUrl: 'https://github.com/example/demo/runs/201' },
      { id: 'judge', name: '6. Judge & Gate', status: 'passed', durationMs: 18_000, subSummary: '0 blocking', detailsUrl: 'https://github.com/example/demo/runs/777' },
    ],
  }))
  assert.match(passCard, /devil_ci_merge/)
  assert.match(passCard, /一键 Squash 合并到 main/)
  assert.match(passCard, /0a\. Core & Audit/)
  assert.match(passCard, /1m17s/)
  assert.match(passCard, /Summary Report/)
  assert.match(passCard, /Checked Commit/)

  const mergedCard = JSON.stringify(buildResultCard({
    pr,
    resolution: { channel: 'agy-gemini', tier: 1, label: '反重力 Gemini Neon High', backend: 'agy', prosecutorEffort: 'high', judgeEffort: 'high' },
    verdict: { ...verdict, blocking_findings: [] },
    quotaAfter: quota,
    commentUrl: 'https://github.com/example/demo/pull/42#issuecomment-1',
    actionsRunUrl: 'https://github.com/example/demo/actions/runs/999',
    mergeResult: { merged: true, sha: 'abc1234567', message: 'merged', branchDeleted: true, actor: 'github-app' },
    mergedAt: '2027-01-02T02:18:42Z',
  }))
  assert.match(mergedCard, /Merged into main/)
  assert.match(mergedCard, /starcloud-devil-ci\[bot\]/)
  assert.match(mergedCard, /Merge Commit/)
  assert.doesNotMatch(mergedCard, /devil_ci_merge/)

  const mergeCard = JSON.stringify(buildMergeResultCard({
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    result: { merged: true, sha: 'abc1234', message: 'merged ok', branchDeleted: true, actor: 'github-app' },
  }))
  assert.match(mergeCard, /starcloud-devil-ci\[bot\]/)
  assert.match(mergeCard, /Merged/)
})

test('isPendingApprovalCommit ignores active self-hosted runs and mergePrDeterministic enforces requireGitHubApp', async () => {
  const accepted = new Set(['devil-ci / 6. Judge & Gate', 'devil-ci/review'])

  // 1. Genuine feishu-approval pending status with no devil-ci check runs -> true
  assert.equal(
    isPendingApprovalCommit({
      statuses: [{ context: 'devil-ci / 6. Judge & Gate', state: 'pending', description: 'Base tests passed; awaiting Feishu approval' }],
      checkRuns: [{ name: '0a. Core & Audit', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }],
      acceptedContexts: accepted,
    }),
    true,
  )

  // 2. Self-hosted `Devil CI` job running on same commit -> MUST return false (prevents duplicate bridge trigger!)
  assert.equal(
    isPendingApprovalCommit({
      statuses: [{ context: 'devil-ci / 6. Judge & Gate', state: 'pending', description: 'Base tests passed; awaiting Feishu approval' }],
      checkRuns: [{ name: 'Devil CI', status: 'in_progress', conclusion: null, app: { slug: 'github-actions' } }],
      acceptedContexts: accepted,
    }),
    false,
  )

  // 3. Active `devil-ci / *` Check Run or in-flight status description -> MUST return false
  assert.equal(
    isPendingApprovalCommit({
      statuses: [{ context: 'devil-ci / 6. Judge & Gate', state: 'pending', description: 'Waiting for 12 step(s)...' }],
      checkRuns: [],
      acceptedContexts: accepted,
    }),
    false,
  )
  assert.equal(
    isPendingApprovalCommit({
      statuses: [{ context: 'devil-ci / 6. Judge & Gate', state: 'pending', description: 'Pending' }],
      checkRuns: [{ name: 'devil-ci / 1. Plan', status: 'completed', conclusion: 'success', app: { slug: 'starcloud-devil-ci' } }],
      acceptedContexts: accepted,
    }),
    false,
  )

  // 4. requireGitHubApp refuses fallback to personal gh CLI when no GitHub App config is present
  const prevAppId = process.env.DEVIL_CI_GITHUB_APP_ID
  delete process.env.DEVIL_CI_GITHUB_APP_ID
  try {
    const res = await mergePrDeterministic({
      repo: 'example/demo',
      prNumber: 42,
      expectedHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      requireGitHubApp: true,
      stateDir: `/tmp/devil-ci-no-app-${Date.now()}`,
    })
    assert.equal(res.merged, false)
    assert.match(res.message, /github_app_required/)
  } finally {
    if (prevAppId !== undefined) process.env.DEVIL_CI_GITHUB_APP_ID = prevAppId
  }
})
