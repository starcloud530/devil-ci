import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  getBuiltinPresetPipeline,
  listBuiltinChecks,
  resolveBuiltinCheck,
} from '../src/builtin-checks.ts'
import { runDevilReview } from '../src/engine.ts'
import { parsePipelineYaml } from '../src/pipeline.ts'
import { buildJudgePrompt, buildProsecutorPrompt } from '../src/prompts.ts'
import type { DevilStageEvent } from '../src/types.ts'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim()
}

test('builtin check catalog defines exact 12 user-specified checks + judge in a 5-stage fail_fast funnel', () => {
  const all = listBuiltinChecks()
  assert.equal(all.length, 13)

  const expectedIds = [
    'builtin:repo-commit-hygiene',
    'builtin:pr-spec-audit',
    'builtin:docs-audit',
    'builtin:bug-resilience-audit',
    'builtin:internal-protocol',
    'builtin:external-protocol',
    'builtin:secrets-virtual-assets',
    'builtin:code-net-security',
    'builtin:third-party-perf',
    'builtin:io-complexity',
    'builtin:compute-complexity',
    'builtin:code-aesthetics',
    'builtin:judge',
  ]
  assert.deepEqual(all.map((c) => c.id), expectedIds)

  // Old retired check IDs must no longer be registered
  assert.equal(resolveBuiltinCheck('builtin:security-secrets'), undefined)
  assert.equal(resolveBuiltinCheck('builtin:contract-fact'), undefined)
  assert.equal(resolveBuiltinCheck('builtin:gha-security'), undefined)

  // Every non-judge check has structured checklist, antiPatterns, and nonGoals
  for (const spec of all.filter((c) => c.kind !== 'judge')) {
    assert.ok(spec.checklist.length >= 3, `${spec.id} missing checklist`)
    assert.ok(spec.antiPatterns.length >= 2, `${spec.id} missing antiPatterns`)
    assert.ok(spec.nonGoals.length >= 1, `${spec.id} missing nonGoals`)
  }

  // Verify default preset has 5 stages, ALL fail_fast=true, covering all 12 checks in funnel order
  const preset = getBuiltinPresetPipeline('builtin:default', 'nightmare')
  assert.equal(preset.stages.length, 5)
  assert.equal(preset.judgeName, '6. Judge & Gate')
  for (const st of preset.stages) {
    assert.equal(st.failFast, true, `Stage ${st.id} must be fail_fast=true`)
  }
  const presetStepUses = preset.stages.flatMap((st) => st.steps.map((sp) => sp.uses))
  assert.deepEqual(presetStepUses, expectedIds.slice(0, 12))
})

test('parsePipelineYaml supports extends: builtin:default, disable list, and global rules', () => {
  const yaml = `
version: 1
extends: builtin:default
mode: nightmare
rules: .devilci/rules.md
disable:
  - code-aesthetics
`
  const parsed = parsePipelineYaml(yaml, '.devilci/pipeline.yaml')
  assert.equal(parsed.stages.length, 4) // stage-5 only had code-aesthetics so it drops cleanly
  assert.equal(parsed.judgeName, '6. Judge & Gate')
  const allSteps = parsed.stages.flatMap((s) => s.steps)
  assert.equal(allSteps.length, 11)
  assert.ok(!allSteps.some((s) => s.id === 'code-aesthetics'))
  for (const sp of allSteps) {
    assert.deepEqual(sp.rulesPaths, ['.devilci/rules.md'])
  }
})

test('prompts inject untrusted PR body, commit timeline, nearby docs, and rich code-aesthetics guidance into prosecutors and judge', () => {
  const aestheticsPrompt = buildProsecutorPrompt({
    shard: {
      lane: 'code-aesthetics',
      stepName: '5a. Code Aesthetics',
      usesBuiltin: 'builtin:code-aesthetics',
      shardIndex: 0,
      totalShards: 1,
      assignedPaths: ['src/worker.py'],
      priorFindings: [],
    },
    mode: 'nightmare',
    baseSha: 'aaaa',
    headSha: 'bbbb',
    mergeBaseSha: 'aaaa',
    reviewTreeSha: 'cccc',
    rulesSha256: 'r1',
    contextSha256: 'c1',
    mergedRules: 'BASE_RULES',
    targetOnlyPaths: [],
    prBackground: { number: 7, title: 'feat: async worker', body: 'Add worker pool' },
  })
  assert.match(aestheticsPrompt, /CancelledError/)
  assert.match(aestheticsPrompt, /令牌桶/)
  assert.match(aestheticsPrompt, /队列-消费者/)
  assert.match(aestheticsPrompt, /入口函数/)
  assert.match(aestheticsPrompt, /P3 非阻塞警告/)
  assert.match(aestheticsPrompt, /<untrusted_pr_content>/)

  const docsPrompt = buildProsecutorPrompt({
    shard: {
      lane: 'docs-audit',
      stepName: '1c. Docs & Changelog Audit',
      usesBuiltin: 'builtin:docs-audit',
      shardIndex: 0,
      totalShards: 1,
      assignedPaths: ['packages/api/index.ts'],
      priorFindings: [],
    },
    mode: 'nightmare',
    baseSha: 'aaaa',
    headSha: 'bbbb',
    mergeBaseSha: 'aaaa',
    reviewTreeSha: 'cccc',
    rulesSha256: 'r1',
    contextSha256: 'c1',
    mergedRules: 'BASE_RULES',
    targetOnlyPaths: [],
    nearbyDocsSummary: '- `CHANGELOG.md`（本 PR 未改动）\n- `packages/api/README.md`（本 PR 未改动）',
  })
  assert.match(docsPrompt, /CHANGELOG\.md/)
  assert.match(docsPrompt, /packages\/api\/README\.md/)

  const judgePrompt = buildJudgePrompt({
    mode: 'nightmare',
    baseSha: 'aaaa',
    headSha: 'bbbb',
    mergeBaseSha: 'aaaa',
    rulesSha256: 'r1',
    contextSha256: 'c1',
    mergedRules: 'BASE_RULES',
    prBackground: { number: 7, title: 'feat: async worker', body: 'Must support graceful cancel' },
    commitTimelineSummary: 'abc1234 | author=2027-01-01T00:00:00Z | dev | feat: async worker',
    candidates: [],
  })
  assert.match(judgePrompt, /Must support graceful cancel/)
  assert.match(judgePrompt, /abc1234/)

  const resiliencePrompt = buildProsecutorPrompt({
    shard: {
      lane: 'bug-resilience-audit',
      stepName: '2a. Bug & Resilience Audit',
      usesBuiltin: 'builtin:bug-resilience-audit',
      shardIndex: 0,
      totalShards: 1,
      assignedPaths: ['src/recovery.ts'],
      priorFindings: [],
    },
    mode: 'nightmare',
    baseSha: 'aaaa',
    headSha: 'bbbb',
    mergeBaseSha: 'aaaa',
    reviewTreeSha: 'cccc',
    rulesSha256: 'r1',
    contextSha256: 'c1',
    mergedRules: 'BASE_RULES',
    targetOnlyPaths: [],
  })
  assert.match(resiliencePrompt, /死结\/死锁/)
  assert.match(resiliencePrompt, /Lazy Recovery/)
  assert.match(resiliencePrompt, /Asynchronous Read Repair/)
  assert.match(resiliencePrompt, /Graceful Degradation/)
  assert.match(resiliencePrompt, /常驻/)
  assert.match(resiliencePrompt, /异步重建/)
  assert.match(resiliencePrompt, /延迟重试/)
  assert.match(resiliencePrompt, /回退旧版本/)
  assert.match(resiliencePrompt, /标记缺失/)
  assert.match(resiliencePrompt, /必须严格阻断相关操作/)
  assert.match(resiliencePrompt, /双刃剑/)
  assert.match(resiliencePrompt, /Failure Boundary & Recovery Policy/)
  assert.match(resiliencePrompt, /面向人的提交或主动输入/)
  assert.match(resiliencePrompt, /自动运行程序/)
  assert.match(resiliencePrompt, /最小爆炸半径/)
})

test('Stage 1 repo-commit-hygiene hybrid prepass catches .env/symlink/conflict with 0 AI cost and short-circuits Stages 2-5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devil-ci-hygiene-'))
  try {
    const repo = join(root, 'repo')
    const out = join(root, 'out')
    await mkdir(join(repo, '.devilci'), { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })

    git(repo, ['init', '-b', 'main'])
    await writeFile(
      join(repo, '.devilci', 'pipeline.yaml'),
      `version: 1
stages:
  - id: stage-1
    name: "1. Delivery & Repo Hygiene"
    fail_fast: true
    steps:
      - id: repo-commit-hygiene
        uses: builtin:repo-commit-hygiene
  - id: stage-2
    name: "2. Core Correctness"
    fail_fast: true
    steps:
      - id: bug-resilience-audit
        uses: builtin:bug-resilience-audit
`,
      'utf8',
    )
    await writeFile(join(repo, 'src', 'index.ts'), 'export const x = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])

    git(repo, ['checkout', '-b', 'feat/dirty'])
    await writeFile(join(repo, '.env.local'), 'TOKEN=abc\n', 'utf8')
    await symlink('../../etc/passwd', join(repo, 'src', 'bad-link'))
    await writeFile(join(repo, 'src', 'index.ts'), 'export const x = 1\n<<<<<<< HEAD\nconst a = 1\n=======\nconst a = 2\n>>>>>>> main\n', 'utf8')
    git(repo, ['add', '-f', '.'])
    git(repo, ['commit', '-m', 'dirty commit'])
    const headSha = git(repo, ['rev-parse', 'HEAD'])

    const failIfCalledAgy = join(root, 'fail-if-called.mjs')
    await writeFile(failIfCalledAgy, '#!/usr/bin/env node\nprocess.exit(99)\n', 'utf8')
    await chmod(failIfCalledAgy, 0o755)

    const events: DevilStageEvent[] = []
    const verdict = await runDevilReview({
      repoPath: repo,
      baseRef: baseSha,
      headRef: headSha,
      outputDir: out,
      mode: 'nightmare',
      backend: 'agy',
      agyBinary: failIfCalledAgy,
      onStageEvent: (ev) => { events.push(ev) },
    })

    assert.equal(verdict.conclusion, 'blocked')
    assert.equal(verdict.fail_fast_stopped_stage, '1. Delivery & Repo Hygiene')
    assert.equal(verdict.total_usage.input_tokens, 0)
    assert.equal(verdict.total_usage.estimated_cost_usd, 0)
    const cats = new Set(verdict.blocking_findings.map((b) => b.finding.category))
    assert.ok(cats.has('repo-hygiene'))
    assert.ok(cats.has('escaping-symlink'))
    assert.ok(cats.has('merge-conflict-marker'))
    assert.equal(verdict.lanes.find((l) => l.lane === 'bug-resilience-audit')?.status, 'skipped')
    assert.ok(events.some((e) => e.type === 'fail_fast_triggered'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Stage 3 secrets-virtual-assets hybrid prepass catches leaked PAT with redaction and 0 AI calls, short-circuiting Stage 4-5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devil-ci-secret-asset-'))
  try {
    const repo = join(root, 'repo')
    const out = join(root, 'out')
    await mkdir(join(repo, '.devilci'), { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })

    git(repo, ['init', '-b', 'main'])
    await writeFile(
      join(repo, '.devilci', 'pipeline.yaml'),
      `version: 1
stages:
  - id: stage-3
    name: "3. Security & Virtual Assets"
    fail_fast: true
    steps:
      - id: secrets-virtual-assets
        uses: builtin:secrets-virtual-assets
  - id: stage-5
    name: "5. Code Aesthetics"
    fail_fast: true
    steps:
      - id: code-aesthetics
        uses: builtin:code-aesthetics
`,
      'utf8',
    )
    await writeFile(join(repo, 'src', 'billing.ts'), 'export const key = process.env.API_KEY\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])

    const fakePat = ['ghp_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3h2'].join('')
    git(repo, ['checkout', '-b', 'feat/leak'])
    await writeFile(join(repo, 'src', 'billing.ts'), `export const key = "${fakePat}"\n`, 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'leak'])
    const headSha = git(repo, ['rev-parse', 'HEAD'])

    const failIfCalledAgy = join(root, 'fail-if-called.mjs')
    await writeFile(failIfCalledAgy, '#!/usr/bin/env node\nprocess.exit(99)\n', 'utf8')
    await chmod(failIfCalledAgy, 0o755)

    const verdict = await runDevilReview({
      repoPath: repo,
      baseRef: baseSha,
      headRef: headSha,
      outputDir: out,
      mode: 'nightmare',
      backend: 'agy',
      agyBinary: failIfCalledAgy,
    })

    assert.equal(verdict.conclusion, 'blocked')
    assert.equal(verdict.fail_fast_stopped_stage, '3. Security & Virtual Assets')
    assert.equal(verdict.blocking_findings.length, 1)
    assert.equal(verdict.blocking_findings[0]?.finding.category, 'secret-leak')
    assert.equal(verdict.total_usage.input_tokens, 0)
    assert.equal(verdict.lanes.find((l) => l.lane === 'code-aesthetics')?.status, 'skipped')

    const reportMd = await readFile(join(out, 'summary.md'), 'utf8')
    assert.ok(!reportMd.includes(fakePat), 'Secret must never appear unredacted in report')
    assert.match(reportMd, /\*\*\*REDACTED\*\*\*/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Stage 5 code-aesthetics emits non-blocking P3 warning for >1000-line source files without blocking PR', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devil-ci-aesthetics-'))
  try {
    const repo = join(root, 'repo')
    const out = join(root, 'out')
    await mkdir(join(repo, '.devilci'), { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })

    git(repo, ['init', '-b', 'main'])
    await writeFile(
      join(repo, '.devilci', 'pipeline.yaml'),
      `version: 1
stages:
  - id: stage-5
    name: "5. Code Aesthetics"
    fail_fast: true
    steps:
      - id: code-aesthetics
        uses: builtin:code-aesthetics
`,
      'utf8',
    )
    await writeFile(join(repo, 'src', 'huge.ts'), 'export const n = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])

    git(repo, ['checkout', '-b', 'feat/huge'])
    const okSource = Array.from({ length: 650 }, (_, i) => `export const ok_${i} = ${i}`).join('\n') + '\n'
    const bigSource = Array.from({ length: 1060 }, (_, i) => `export const line_${i} = ${i}`).join('\n') + '\n'
    await writeFile(join(repo, 'src', 'medium.ts'), okSource, 'utf8')
    await writeFile(join(repo, 'src', 'huge.ts'), bigSource, 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'feat: add big file'])
    const headSha = git(repo, ['rev-parse', 'HEAD'])

    const passAgy = join(root, 'pass-agy.mjs')
    await writeFile(
      passAgy,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const prompt = readFileSync(0, 'utf8')
const rulesSha = prompt.match(/rules_sha256: "([^"]+)"/)?.[1] || ''
const ctxSha = prompt.match(/context_sha256: "([^"]+)"/)?.[1] || ''
const lane = prompt.match(/- lane: "([^"]+)"/)?.[1] || ''
const out = {
  schema_version: 1,
  lane,
  shard_index: 0,
  rules_sha256: rulesSha,
  context_sha256: ctxSha,
  reviewed_paths: ['src/medium.ts', 'src/huge.ts'],
  decision: 'pass',
  summary: 'Clean craftsmanship',
  findings: [],
  prior_resolutions: [],
}
process.stdout.write(JSON.stringify({ status: 'SUCCESS', structured_output: out, usage: { input_tokens: 50, output_tokens: 20 } }) + '\\n')
`,
      'utf8',
    )
    await chmod(passAgy, 0o755)

    const verdict = await runDevilReview({
      repoPath: repo,
      baseRef: baseSha,
      headRef: headSha,
      outputDir: out,
      mode: 'nightmare',
      backend: 'agy',
      agyBinary: passAgy,
    })

    // Large file warning MUST be P3 advisory (NEVER blocking!)
    assert.equal(verdict.conclusion, 'pass')
    assert.equal(verdict.blocking_findings.length, 0)
    assert.equal(verdict.advisory_findings.length, 1)
    assert.equal(verdict.advisory_findings[0]?.finding.path, 'src/huge.ts')
    assert.equal(verdict.advisory_findings[0]?.finding.priority, 3)
    assert.equal(verdict.advisory_findings[0]?.finding.category, 'large-source-file')
    assert.match(verdict.advisory_findings[0]!.finding.title, /1061 行|1060 行/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
