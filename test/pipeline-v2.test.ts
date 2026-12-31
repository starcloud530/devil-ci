import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runDevilReview } from '../src/engine.ts'
import { filterPathsForStep, parsePipelineYaml } from '../src/pipeline.ts'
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

test('parsePipelineYaml parses multi-stage pipeline with builtin:* checks, custom focus, paths, and fail_fast', () => {
  const yaml = `
version: 1
mode: nightmare
stages:
  - id: fast-gate
    name: "1. Fast Security Gate"
    fail_fast: true
    steps:
      - id: sec-tenant
        name: "1a. Tenant Security"
        uses: builtin:security-secrets
        rules: .devilci/rules/security.md
        paths:
          - "packages/server/**"
          - ".github/**"
      - id: custom-sql
        name: "1b. SQL Migration Check"
        focus:
          - "Verify no destructive DROP TABLE without backfill"
  - id: deep
    name: "2. Deep Audit"
    steps:
      - id: correctness
        name: "2a. Correctness"
        uses: builtin:correctness
  - id: final-judge
    name: "3. Custom Judge Gate"
    uses: builtin:judge
`
  const parsed = parsePipelineYaml(yaml, '.devilci/pipeline.yaml')
  assert.equal(parsed.version, 1)
  assert.equal(parsed.mode, 'nightmare')
  assert.equal(parsed.judgeName, '3. Custom Judge Gate')
  assert.equal(parsed.stages.length, 2)
  assert.equal(parsed.stages[0]?.failFast, true)
  assert.equal(parsed.stages[0]?.steps.length, 2)
  assert.equal(parsed.stages[0]?.steps[0]?.uses, 'builtin:security-secrets')
  assert.deepEqual(parsed.stages[0]?.steps[0]?.rulesPaths, ['.devilci/rules/security.md'])
  assert.deepEqual(parsed.stages[0]?.steps[0]?.paths, ['packages/server/**', '.github/**'])
  assert.deepEqual(parsed.stages[0]?.steps[1]?.focus, ['Verify no destructive DROP TABLE without backfill'])
  assert.equal(parsed.stages[1]?.failFast, false)
  assert.equal(parsed.stages[1]?.steps[0]?.name, '2a. Correctness')

  // Glob filtering
  assert.deepEqual(
    filterPathsForStep(['packages/server/src/auth.ts', 'apps/web/src/App.tsx', '.github/workflows/ci.yml'], ['packages/server/**', '.github/**']),
    ['packages/server/src/auth.ts', '.github/workflows/ci.yml'],
  )
})

test('V2 pipeline enforces base-locked pipeline.yaml and short-circuits Stage 2 when Stage 1 fail_fast triggers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devil-ci-v2-e2e-'))
  try {
    const repo = join(root, 'repo')
    const out = join(root, 'out')
    await mkdir(join(repo, '.devilci'), { recursive: true })
    await mkdir(join(repo, 'src'), { recursive: true })

    git(repo, ['init', '-b', 'main'])
    await writeFile(
      join(repo, '.devilci', 'pipeline.yaml'),
      `version: 1
mode: nightmare
stages:
  - id: stage-1
    name: "1. Fast Security Gate"
    fail_fast: true
    steps:
      - id: sec-gate
        name: "1a. Security Gate"
        uses: builtin:security-secrets
  - id: stage-2
    name: "2. Deep Audit"
    steps:
      - id: deep-logic
        name: "2a. Deep Logic"
        uses: builtin:correctness
  - id: final-judge
    name: "3. Judge & Gate"
    uses: builtin:judge
`,
      'utf8',
    )
    await writeFile(join(repo, 'src', 'app.ts'), 'export const ok = true\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])

    // PR branch tries to disable fail_fast in pipeline.yaml (must be ignored because base-locked!) and modifies src/app.ts
    git(repo, ['checkout', '-b', 'feat/bad-secret'])
    await writeFile(join(repo, '.devilci', 'pipeline.yaml'), 'version: 1\nstages:\n  - id: noop\n    steps:\n      - id: noop\n        uses: builtin:correctness\n', 'utf8')
    await writeFile(join(repo, 'src', 'app.ts'), 'export const secret = "leaked"\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'pr'])
    const headSha = git(repo, ['rev-parse', 'HEAD'])

    // Mock agy binary that tracks which labels ran: sec-gate reports P0, judge blocks it, deep-logic MUST NEVER RUN!
    const mockAgy = join(root, 'mock-agy.mjs')
    const executedLabelsFile = join(root, 'executed.log')
    await writeFile(
      mockAgy,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const prompt = readFileSync(0, 'utf8')
const label = process.env.DEVIL_CI_LABEL || 'unknown'
appendFileSync(${JSON.stringify(executedLabelsFile)}, label + '\\n')
const rulesMatch = prompt.match(/rules_sha256: "([^"]+)"/)
const ctxMatch = prompt.match(/context_sha256: "([^"]+)"/)
const laneMatch = prompt.match(/- lane: "([^"]+)"/)
const rulesSha = rulesMatch?.[1] || ''
const ctxSha = ctxMatch?.[1] || ''
const lane = laneMatch?.[1] || ''

if (label.startsWith('judge')) {
  const out = {
    schema_version: 1,
    rules_sha256: rulesSha,
    context_sha256: ctxSha,
    summary: 'Confirmed P0 security blocker in Stage 1',
    adjudications: [{
      finding_id: 'sec-gate-s0-f1',
      verdict: 'block',
      confidence: 0.99,
      final_priority: 0,
      reason: 'Verified hardcoded secret in src/app.ts:1',
      counter_evidence: null,
    }],
  }
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', structured_output: out, usage: { input_tokens: 100, output_tokens: 50 } }) + '\\n')
  process.exit(0)
}

const assigned = [...prompt.matchAll(/^- ([^（\\n]+)$/gm)]
  .map((m) => m[1].trim())
  .filter((p) => p === '.devilci/pipeline.yaml' || p === 'src/app.ts')

const out = {
  schema_version: 1,
  lane,
  shard_index: 0,
  rules_sha256: rulesSha,
  context_sha256: ctxSha,
  reviewed_paths: assigned,
  decision: lane === 'sec-gate' ? 'changes_requested' : 'pass',
  summary: 'Mock prosecutor',
  findings: lane === 'sec-gate' ? [{
    id: 'sec-gate-s0-f1',
    path: 'src/app.ts',
    line: 1,
    priority: 0,
    category: 'security',
    title: 'Hardcoded secret',
    trigger: 'Import src/app.ts',
    impact: 'Credential exposure',
    evidence: 'src/app.ts:1',
    required_fix: 'Remove secret',
    missing_test: null,
  }] : [],
  prior_resolutions: [],
}
process.stdout.write(JSON.stringify({ status: 'SUCCESS', structured_output: out, usage: { input_tokens: 100, output_tokens: 50 } }) + '\\n')
`,
      'utf8',
    )
    await chmod(mockAgy, 0o755)

    const events: DevilStageEvent[] = []
    const verdict = await runDevilReview({
      repoPath: repo,
      baseRef: baseSha,
      headRef: headSha,
      outputDir: out,
      mode: 'nightmare',
      backend: 'agy',
      agyBinary: mockAgy,
      onStageEvent: (ev) => { events.push(ev) },
    })

    assert.equal(verdict.conclusion, 'blocked')
    assert.equal(verdict.pipeline_path, '.devilci/pipeline.yaml')
    assert.equal(verdict.fail_fast_stopped_stage, '1. Fast Security Gate')
    assert.equal(verdict.blocking_findings.length, 1)

    // Stage 2 (`deep-logic`) MUST be recorded as skipped and MUST NOT have invoked mockAgy!
    const deepLane = verdict.lanes.find((l) => l.lane === 'deep-logic')
    assert.equal(deepLane?.status, 'skipped')
    const executed = (await import('node:fs/promises')).readFile(executedLabelsFile, 'utf8')
    const executedLines = (await executed).trim().split('\n')
    assert.ok(executedLines.some((l) => l.includes('sec-gate')))
    assert.ok(!executedLines.some((l) => l.includes('deep-logic')), `Stage 2 should never run after fail_fast! ran=${executedLines.join(',')}`)

    const failFastEv = events.find((e) => e.type === 'fail_fast_triggered')
    assert.ok(failFastEv && failFastEv.type === 'fail_fast_triggered')
    assert.deepEqual(failFastEv.skippedLanes, [{ lane: 'deep-logic', stepName: '2a. Deep Logic' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
