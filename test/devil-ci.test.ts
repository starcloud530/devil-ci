import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { planDevilReview, runDevilReview, runJudgeFromLanes, runSingleLane } from '../src/engine.ts'
import { isolatedGitEnv } from '../src/git.ts'
import { extractPriorFindingsFromComment, renderMarkdownReport } from '../src/render.ts'
import { partitionPaths, selectActiveLanes } from '../src/routing.ts'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = HERE.endsWith(join('dist', 'test')) ? resolve(HERE, '..', '..') : resolve(HERE, '..')
const MOCK_CODEX = join(REPO_ROOT, 'test', 'mock-codex.mjs')

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: isolatedGitEnv(),
    encoding: 'utf8',
  })
  return stdout.trim()
}

async function createTempRepo(): Promise<{
  dir: string
  baseSha: string
  headSha: string
  cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'devil-ci-test-'))
  await git(dir, ['init', '-b', 'main'])
  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, '.devilci'), { recursive: true })
  await writeFile(join(dir, '.devilci', 'rules.md'), 'BASE_RULE_MARKER_STRICT\n- 严禁无锁并发写共享状态\n', 'utf8')
  await writeFile(join(dir, 'src', 'app.ts'), 'export let balance = 0\nexport function updateBalance(d: number) { balance += d }\n', 'utf8')
  await writeFile(join(dir, 'src', 'auth.ts'), 'export const cache = new Map<string, string>()\n', 'utf8')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'init base'])
  const baseSha = await git(dir, ['rev-parse', 'HEAD'])

  await git(dir, ['checkout', '-b', 'feat/change'])
  await writeFile(join(dir, 'src', 'app.ts'), 'export let balance = 0\nexport function updateBalance(d: number) { balance = balance + d }\n', 'utf8')
  await writeFile(join(dir, 'src', 'auth.ts'), 'export const cache = new Map<string, string>()\nexport function put(k: string, v: string) { cache.set(k, v) }\n', 'utf8')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'feat: update balance and cache'])
  const headSha = await git(dir, ['rev-parse', 'HEAD'])

  await chmod(MOCK_CODEX, 0o755)
  return {
    dir,
    baseSha,
    headSha,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function scenarioEnv(scenario: string): Record<string, string> {
  return { MOCK_CODEX_SCENARIO: scenario }
}

describe('routing and sharding', () => {
  it('routes all 4 lanes in nightmare mode for code changes', () => {
    const lanes = selectActiveLanes({
      changedPaths: ['src/app.ts'],
      mode: 'nightmare',
      hasPrBackground: false,
      priorFindings: [],
    })
    assert.deepEqual(lanes, ['correctness', 'test-audit', 'contract-fact', 'security-cost'])
  })

  it('partitions large path lists with 100% union coverage and module locality', () => {
    const paths = [
      ...Array.from({ length: 12 }, (_, i) => `packages/server/src/f${i}.ts`),
      ...Array.from({ length: 12 }, (_, i) => `packages/orchestrate/src/g${i}.ts`),
      ...Array.from({ length: 8 }, (_, i) => `apps/web/src/h${i}.tsx`),
    ]
    const shards = partitionPaths(paths, 12, 4)
    assert.equal(shards.length, 3)
    const union = shards.flat().sort()
    assert.deepEqual(union, [...paths].sort())
  })
})

describe('Devil CI end-to-end invariants', () => {
  it('passes cleanly when all lanes achieve 100% coverage with zero findings', async () => {
    const repo = await createTempRepo()
    const outDir = await mkdtemp(join(tmpdir(), 'devil-ci-out-'))
    try {
      const verdict = await runDevilReview({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: outDir,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('pass'),
      })
      assert.equal(verdict.conclusion, 'pass')
      assert.equal(verdict.blocking_findings.length, 0)
      assert.equal(verdict.errors.length, 0)
      assert.equal(verdict.lanes.length, 4)
      for (const lane of verdict.lanes) {
        assert.equal(lane.reviewedPaths.length, 2)
      }
      const md = await readFile(join(outDir, 'summary.md'), 'utf8')
      assert.match(md, /Devil CI 审查通过/)
    } finally {
      await repo.cleanup()
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('blocks PR when judge confirms P1 finding and embeds state for cross-round debt tracking', async () => {
    const repo = await createTempRepo()
    const outDir = await mkdtemp(join(tmpdir(), 'devil-ci-out-'))
    try {
      const verdict = await runDevilReview({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: outDir,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('block_p1'),
      })
      assert.equal(verdict.conclusion, 'blocked')
      assert.equal(verdict.blocking_findings.length, 1)
      assert.equal(verdict.blocking_findings[0]!.finding.priority, 1)

      const md = renderMarkdownReport(verdict)
      const priors = extractPriorFindingsFromComment(md)
      assert.equal(priors.length, 1)
      assert.equal(priors[0]!.id, 'correctness-s0-f1')

      // Round 2: prosecutor forgets to resolve prior -> fail-closed error!
      const outDir2 = await mkdtemp(join(tmpdir(), 'devil-ci-out2-'))
      try {
        const verdict2 = await runDevilReview({
          repoPath: repo.dir,
          baseRef: repo.baseSha,
          headRef: repo.headSha,
          outputDir: outDir2,
          mode: 'nightmare',
          priorFindings: priors,
          codexBinary: MOCK_CODEX,
          extraEnv: scenarioEnv('prior_missing'),
        })
        assert.equal(verdict2.conclusion, 'error')
        assert.ok(verdict2.errors.some((e) => e.includes('missing_prior_resolutions')))
      } finally {
        await rm(outDir2, { recursive: true, force: true })
      }

      // Round 3: prosecutor marks prior reopened -> auto-carries finding and still blocks!
      const outDir3 = await mkdtemp(join(tmpdir(), 'devil-ci-out3-'))
      try {
        const verdict3 = await runDevilReview({
          repoPath: repo.dir,
          baseRef: repo.baseSha,
          headRef: repo.headSha,
          outputDir: outDir3,
          mode: 'nightmare',
          priorFindings: priors,
          codexBinary: MOCK_CODEX,
          extraEnv: scenarioEnv('prior_reopened'),
        })
        assert.equal(verdict3.conclusion, 'blocked')
        assert.equal(verdict3.blocking_findings.length, 1)
        assert.equal(verdict3.blocking_findings[0]!.finding.id, 'correctness-s0-f1')
      } finally {
        await rm(outDir3, { recursive: true, force: true })
      }
    } finally {
      await repo.cleanup()
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('enforces fail-closed on insufficient judge verdict and empty counter-evidence dismiss', async () => {
    const repo = await createTempRepo()
    try {
      const out1 = await mkdtemp(join(tmpdir(), 'devil-ci-insuff-'))
      const out2 = await mkdtemp(join(tmpdir(), 'devil-ci-nodism-'))
      const out3 = await mkdtemp(join(tmpdir(), 'devil-ci-dism-'))
      try {
        const vInsuff = await runDevilReview({
          repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: out1, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('judge_insufficient'),
        })
        assert.equal(vInsuff.conclusion, 'blocked')
        assert.match(vInsuff.blocking_findings[0]!.blockReason, /疑罪从阻/)

        const vNoEvidence = await runDevilReview({
          repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: out2, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('judge_dismiss_without_evidence'),
        })
        assert.equal(vNoEvidence.conclusion, 'blocked')
        assert.match(vNoEvidence.blocking_findings[0]!.blockReason, /未提供具体源码反证/)

        const vDismissed = await runDevilReview({
          repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: out3, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('judge_dismiss_with_evidence'),
        })
        assert.equal(vDismissed.conclusion, 'pass')
        assert.equal(vDismissed.dismissed_findings.length, 1)
      } finally {
        await rm(out1, { recursive: true, force: true })
        await rm(out2, { recursive: true, force: true })
        await rm(out3, { recursive: true, force: true })
      }
    } finally {
      await repo.cleanup()
    }
  })

  it('blocks high-confidence P2 in nightmare mode but treats it as advisory in strict mode', async () => {
    const repo = await createTempRepo()
    const outNightmare = await mkdtemp(join(tmpdir(), 'devil-ci-nm-'))
    const outStrict = await mkdtemp(join(tmpdir(), 'devil-ci-st-'))
    try {
      const vNm = await runDevilReview({
        repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: outNightmare, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('block_p2'),
      })
      assert.equal(vNm.conclusion, 'blocked')
      assert.equal(vNm.blocking_findings.length, 1)

      const vSt = await runDevilReview({
        repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: outStrict, mode: 'strict', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('block_p2'),
      })
      assert.equal(vSt.conclusion, 'pass')
      assert.equal(vSt.advisory_findings.length, 1)
    } finally {
      await repo.cleanup()
      await rm(outNightmare, { recursive: true, force: true })
      await rm(outStrict, { recursive: true, force: true })
    }
  })

  it('fails closed on incomplete path coverage and checkout tampering', async () => {
    const repo = await createTempRepo()
    const out1 = await mkdtemp(join(tmpdir(), 'devil-ci-cov-'))
    const out2 = await mkdtemp(join(tmpdir(), 'devil-ci-tamp-'))
    try {
      const vCov = await runDevilReview({
        repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: out1, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('incomplete_coverage'),
      })
      assert.equal(vCov.conclusion, 'error')
      assert.ok(vCov.errors.some((e) => e.includes('incomplete_coverage')))

      const vTamp = await runDevilReview({
        repoPath: repo.dir, baseRef: repo.baseSha, headRef: repo.headSha, outputDir: out2, mode: 'nightmare', codexBinary: MOCK_CODEX, extraEnv: scenarioEnv('tamper_checkout'),
      })
      assert.equal(vTamp.conclusion, 'error')
      assert.ok(vTamp.errors.some((e) => e.includes('reviewer_modified_checkout')))
    } finally {
      await repo.cleanup()
      await rm(out1, { recursive: true, force: true })
      await rm(out2, { recursive: true, force: true })
    }
  })

  it('locks project rules strictly to base commit so PR cannot weaken CI rules', async () => {
    const repo = await createTempRepo()
    const outDir = await mkdtemp(join(tmpdir(), 'devil-ci-rules-'))
    try {
      // PR attempts to tamper with .devilci/rules.md to bypass review!
      await writeFile(join(repo.dir, '.devilci', 'rules.md'), 'TAMPERED_PR_RULE_ALWAYS_PASS\n', 'utf8')
      await git(repo.dir, ['add', '.devilci/rules.md'])
      await git(repo.dir, ['commit', '-m', 'evil: weaken devil rules'])
      const tamperedHead = await git(repo.dir, ['rev-parse', 'HEAD'])

      const verdict = await runDevilReview({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: tamperedHead,
        outputDir: outDir,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('assert_base_rules'),
      })
      assert.equal(verdict.conclusion, 'pass')
      assert.equal(verdict.rules_path, '.devilci/rules.md')
    } finally {
      await repo.cleanup()
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('fails closed when judge crashes while preserving blocking findings', async () => {
    const repo = await createTempRepo()
    const outDir = await mkdtemp(join(tmpdir(), 'devil-ci-jcrash-'))
    try {
      const verdict = await runDevilReview({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: outDir,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('judge_crash'),
      })
      assert.equal(verdict.conclusion, 'error')
      assert.equal(verdict.blocking_findings.length, 1)
      assert.ok(verdict.errors.some((e) => e.includes('judge:')))
    } finally {
      await repo.cleanup()
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('tracks token usage, estimates USD cost, and supports split plan -> lane -> judge jobs', async () => {
    const repo = await createTempRepo()
    const baseOut = await mkdtemp(join(tmpdir(), 'devil-ci-split-'))
    try {
      const plan = await planDevilReview({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: join(baseOut, 'plan'),
        mode: 'nightmare',
      })
      assert.deepEqual(plan.active_lanes, ['correctness', 'test-audit', 'contract-fact', 'security-cost'])

      const lanesRoot = join(baseOut, 'lanes')
      for (const lane of plan.active_lanes) {
        const bundle = await runSingleLane({
          repoPath: repo.dir,
          baseRef: repo.baseSha,
          headRef: repo.headSha,
          outputDir: join(lanesRoot, lane),
          mode: 'nightmare',
          onlyLane: lane,
          codexBinary: MOCK_CODEX,
          extraEnv: scenarioEnv('block_p1'),
        })
        assert.equal(bundle.usage.input_tokens, 20000)
        assert.equal(bundle.usage.cached_input_tokens, 8000)
        assert.equal(bundle.usage.output_tokens, 1500)
        assert.ok(typeof bundle.usage.estimated_cost_usd === 'number' && bundle.usage.estimated_cost_usd > 0)
      }

      const verdict = await runJudgeFromLanes({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: join(baseOut, 'verdict'),
        lanesDir: lanesRoot,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('block_p1'),
      })
      assert.equal(verdict.conclusion, 'blocked')
      assert.equal(verdict.blocking_findings.length, 1)
      // 4 lanes (20k in / 1.5k out each) + 1 judge (12k in / 0.8k out)
      assert.equal(verdict.total_usage.input_tokens, 92000)
      assert.equal(verdict.total_usage.cached_input_tokens, 36000)
      assert.equal(verdict.total_usage.output_tokens, 6800)
      assert.ok(typeof verdict.total_usage.estimated_cost_usd === 'number' && verdict.total_usage.estimated_cost_usd > 0)

      const md = await readFile(join(baseOut, 'verdict', 'summary.md'), 'utf8')
      assert.match(md, /本次 API 费用估算/)
      assert.match(md, /独立二审法官/)

      // Missing lane artifact -> fail-closed error!
      await rm(join(lanesRoot, 'security-cost'), { recursive: true, force: true })
      const missingVerdict = await runJudgeFromLanes({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: join(baseOut, 'verdict-missing'),
        lanesDir: lanesRoot,
        mode: 'nightmare',
        codexBinary: MOCK_CODEX,
        extraEnv: scenarioEnv('block_p1'),
      })
      assert.equal(missingVerdict.conclusion, 'error')
      assert.ok(missingVerdict.errors.some((e) => e.includes('missing_lane_artifact')))
    } finally {
      await repo.cleanup()
      await rm(baseOut, { recursive: true, force: true })
    }
  })

  it('runs built-in openai-agent read-only tool loop over /v1/responses with multi-turn usage accounting', async () => {
    const repo = await createTempRepo()
    const outDir = await mkdtemp(join(tmpdir(), 'devil-ci-oa-'))
    const callsSeen: string[] = []
    let turn = 0
    let savedRulesSha = ''
    let savedContextSha = ''

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          input?: Array<{ role?: string; content?: string; type?: string; output?: string }>
          previous_response_id?: string
        }
        turn += 1
        if (turn === 1) {
          const prompt = body.input?.[0]?.content ?? ''
          savedRulesSha = prompt.match(/rules_sha256:\s*"([0-9a-f]{64})"/)?.[1] ?? ''
          savedContextSha = prompt.match(/context_sha256:\s*"([0-9a-f]{64})"/)?.[1] ?? ''
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'resp_1',
            model: 'gpt-5.4-2026-03-05',
            output: [
              { type: 'function_call', call_id: 'call_diff', name: 'git_diff', arguments: JSON.stringify({ path: 'src/app.ts', base_rev: null, head_rev: null }) },
              { type: 'function_call', call_id: 'call_read', name: 'read_file', arguments: JSON.stringify({ path: 'src/auth.ts', start_line: 1, end_line: 20 }) },
            ],
            usage: { input_tokens: 5000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } },
          }))
          return
        }
        for (const item of body.input ?? []) {
          if (item.type === 'function_call_output' && typeof item.output === 'string') {
            callsSeen.push(item.output)
          }
        }
        const finalReport = {
          schema_version: 1,
          lane: 'correctness',
          shard_index: 0,
          rules_sha256: savedRulesSha,
          context_sha256: savedContextSha,
          reviewed_paths: ['src/app.ts', 'src/auth.ts'],
          decision: 'pass',
          summary: 'Reviewed via native openai-agent read-only tools',
          findings: [],
          prior_resolutions: [],
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'resp_2',
          model: 'gpt-5.4-2026-03-05',
          output_text: JSON.stringify(finalReport),
          usage: { input_tokens: 6000, output_tokens: 200, input_tokens_details: { cached_tokens: 4000 } },
        }))
      })
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    try {
      const bundle = await runSingleLane({
        repoPath: repo.dir,
        baseRef: repo.baseSha,
        headRef: repo.headSha,
        outputDir: outDir,
        mode: 'nightmare',
        backend: 'openai-agent',
        onlyLane: 'correctness',
        apiKey: 'sk-test-1234567890abcdef',
        apiBaseUrl: `http://127.0.0.1:${addr.port}/v1`,
      })
      assert.equal(bundle.errors.length, 0)
      assert.equal(bundle.shards.length, 1)
      assert.equal(bundle.shards[0]!.status, 'passed')
      assert.equal(bundle.usage.input_tokens, 11000)
      assert.equal(bundle.usage.cached_input_tokens, 4000)
      assert.equal(bundle.usage.output_tokens, 300)
      assert.ok(callsSeen.some((t) => t.includes('updateBalance')))
      assert.ok(callsSeen.some((t) => t.includes('File: src/auth.ts')))
    } finally {
      server.close()
      await repo.cleanup()
      await rm(outDir, { recursive: true, force: true })
    }
  })
})
