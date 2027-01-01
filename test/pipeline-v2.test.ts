import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  - id: stage-1
    name: "1. Delivery Gate"
    fail_fast: true
    steps:
      - id: pr-spec
        name: "1a. PR Spec Audit"
        uses: builtin:pr-spec-audit
        rules: .devilci/rules/delivery.md
        paths:
          - "packages/server/**"
          - ".github/**"
      - id: custom-sql
        name: "1b. Custom SQL Rule"
        focus:
          - "Verify no destructive DROP TABLE without backfill"
  - id: stage-2
    name: "2. Core Bug Audit"
    fail_fast: true
    steps:
      - id: bugs
        name: "2a. Bug & Resilience"
        uses: builtin:bug-resilience-audit
  - id: final-judge
    name: "6. Custom Judge Gate"
    uses: builtin:judge
`
  const parsed = parsePipelineYaml(yaml, '.devilci/pipeline.yaml')
  assert.equal(parsed.version, 1)
  assert.equal(parsed.mode, 'nightmare')
  assert.equal(parsed.judgeName, '6. Custom Judge Gate')
  assert.equal(parsed.stages.length, 2)
  assert.equal(parsed.stages[0]?.failFast, true)
  assert.equal(parsed.stages[0]?.steps.length, 2)
  assert.equal(parsed.stages[0]?.steps[0]?.uses, 'builtin:pr-spec-audit')
  assert.deepEqual(parsed.stages[0]?.steps[0]?.rulesPaths, ['.devilci/rules/delivery.md'])
  assert.deepEqual(parsed.stages[0]?.steps[0]?.paths, ['packages/server/**', '.github/**'])
  assert.deepEqual(parsed.stages[0]?.steps[1]?.focus, ['Verify no destructive DROP TABLE without backfill'])
  assert.equal(parsed.stages[1]?.failFast, true)
  assert.equal(parsed.stages[1]?.steps[0]?.name, '2a. Bug & Resilience')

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
    name: "1. Delivery Gate"
    fail_fast: true
    steps:
      - id: pr-spec
        name: "1a. PR Spec Audit"
        uses: builtin:pr-spec-audit
  - id: stage-2
    name: "2. Core Audit"
    fail_fast: true
    steps:
      - id: bug-audit
        name: "2a. Bug Audit"
        uses: builtin:bug-resilience-audit
  - id: final-judge
    name: "6. Judge & Gate"
    uses: builtin:judge
`,
      'utf8',
    )
    await writeFile(join(repo, 'src', 'app.ts'), 'export const ok = true\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])

    // PR tries to weaken pipeline.yaml (ignored because base-locked!)
    git(repo, ['checkout', '-b', 'feat/incomplete'])
    await writeFile(join(repo, '.devilci', 'pipeline.yaml'), 'version: 1\nstages:\n  - id: noop\n    steps:\n      - id: noop\n        uses: builtin:code-aesthetics\n', 'utf8')
    await writeFile(join(repo, 'src', 'app.ts'), 'export const ok = false\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'pr'])
    const headSha = git(repo, ['rev-parse', 'HEAD'])

    const mockAgy = join(root, 'mock-agy.mjs')
    const executedLabelsFile = join(root, 'executed.log')
    const judgePromptCapture = join(root, 'judge-prompt.txt')
    await writeFile(
      mockAgy,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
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
  writeFileSync(${JSON.stringify(judgePromptCapture)}, prompt, 'utf8')
  const out = {
    schema_version: 1,
    rules_sha256: rulesSha,
    context_sha256: ctxSha,
    summary: 'Confirmed P1 incomplete PR spec in Stage 1',
    adjudications: [{
      finding_id: 'pr-spec-s0-f1',
      verdict: 'block',
      confidence: 0.96,
      final_priority: 1,
      reason: 'Verified PR body claims feature X but code does not implement it',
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
  decision: lane === 'pr-spec' ? 'changes_requested' : 'pass',
  summary: 'Mock prosecutor',
  findings: lane === 'pr-spec' ? [{
    id: 'pr-spec-s0-f1',
    path: 'src/app.ts',
    line: 1,
    priority: 1,
    category: 'pr-spec-mismatch',
    title: 'Missing required behavior stated in PR body',
    trigger: 'Compare PR body against src/app.ts',
    impact: 'Declared requirement unimplemented',
    evidence: 'src/app.ts:1',
    required_fix: 'Implement declared requirement and add test',
    missing_test: 'Add unit test for feature X',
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
      prBackground: {
        number: 42,
        title: 'feat: implement feature X',
        body: 'Must implement feature X with full regression test coverage.',
      },
      backend: 'agy',
      agyBinary: mockAgy,
      onStageEvent: (ev) => { events.push(ev) },
    })

    assert.equal(verdict.conclusion, 'blocked')
    assert.equal(verdict.pipeline_path, '.devilci/pipeline.yaml')
    assert.equal(verdict.fail_fast_stopped_stage, '1. Delivery Gate')
    assert.equal(verdict.blocking_findings.length, 1)

    // Stage 2 (`bug-audit`) MUST be skipped and never invoked!
    const bugLane = verdict.lanes.find((l) => l.lane === 'bug-audit')
    assert.equal(bugLane?.status, 'skipped')
    const executedLines = (await readFile(executedLabelsFile, 'utf8')).trim().split('\n')
    assert.ok(executedLines.some((l) => l.includes('pr-spec')))
    assert.ok(!executedLines.some((l) => l.includes('bug-audit')))

    // Layer 2 Judge MUST also receive the PR body (wrapped in untrusted boundary) and commit timeline!
    const judgePrompt = await readFile(judgePromptCapture, 'utf8')
    assert.match(judgePrompt, /<untrusted_pr_content>/)
    assert.match(judgePrompt, /Must implement feature X/)
    assert.match(judgePrompt, /PR 提交时间线/)

    const failFastEv = events.find((e) => e.type === 'fail_fast_triggered')
    assert.ok(failFastEv && failFastEv.type === 'fail_fast_triggered')
    assert.deepEqual(failFastEv.skippedLanes, [{ lane: 'bug-audit', stepName: '2a. Bug Audit' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('parsePipelineYaml parses and strictly validates base-locked merge policy', () => {
  const valid = parsePipelineYaml(
    [
      'version: 1',
      'extends: builtin:default',
      'merge:',
      '  auto: true',
      '  method: rebase',
      '  delete_branch: false',
    ].join('\n'),
    '.devilci/pipeline.yaml',
  )
  assert.deepEqual(valid.merge, {
    auto: true,
    method: 'rebase',
    deleteBranch: false,
  })

  assert.throws(
    () => parsePipelineYaml(
      ['version: 1', 'extends: builtin:default', 'merge:', '  auto: yes'].join('\n'),
      '.devilci/pipeline.yaml',
    ),
    /merge\.auto/,
  )
  assert.throws(
    () => parsePipelineYaml(
      ['version: 1', 'extends: builtin:default', 'merge:', '  method: fast-forward'].join('\n'),
      '.devilci/pipeline.yaml',
    ),
    /merge\.method/,
  )
})
