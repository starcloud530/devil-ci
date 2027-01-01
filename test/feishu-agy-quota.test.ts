import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runAgyReadOnly } from '../src/agy.ts'
import { estimateCostUsd } from '../src/cost.ts'
import {
  buildApprovalCard,
  buildResultCard,
  buildRunningCard,
  buildSkippedCard,
} from '../src/feishu-cards.ts'
import {
  chooseBestFreeChannel,
  chooseRecommendedChannel,
  parseAgyUsageJson,
  parseCodexRolloutRateLimits,
  readQuotaLedger,
  recordChannelRun,
  resolveChannelConfig,
  type QuotaSnapshot,
} from '../src/quota.ts'

test('parseAgyUsageJson and chooseRecommendedChannel pick highest remaining quota', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.954 },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.998 },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1.0 },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.6 },
            ],
          },
        ],
      },
    },
  })
  const parsed = parseAgyUsageJson(sample)
  assert.equal(parsed.gemini?.weeklyPct, 95)
  assert.equal(parsed.gemini?.fiveHourPct, 100)
  assert.equal(parsed.gemini?.minPct, 95)
  assert.equal(parsed.claude?.weeklyPct, 100)
  assert.equal(parsed.claude?.fiveHourPct, 60)
  assert.equal(parsed.claude?.minPct, 60)

  const rec1 = chooseRecommendedChannel({
    agyGemini: parsed.gemini,
    agyClaude: parsed.claude,
    codexReady: true,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
  })
  assert.equal(rec1.channel, 'agy-gemini')

  // When Antigravity is depleted, falls back to local Codex if ready and not rate-limited.
  const lowGroup = { name: 'Low', fiveHourPct: 5, weeklyPct: 5, minPct: 5 }
  const rec2 = chooseRecommendedChannel({
    agyGemini: lowGroup,
    agyClaude: lowGroup,
    codexReady: true,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
  })
  assert.equal(rec2.channel, 'codex-local')

  // When Antigravity is 0% and Codex was recently rate-limited, falls back to OpenAI API for `auto`,
  // but `chooseBestFreeChannel` MUST return null (never silently spend paid OpenAI API).
  const zeroGroup = { name: 'Zero', fiveHourPct: 0, weeklyPct: 0, minPct: 0 }
  const rec3 = chooseRecommendedChannel({
    agyGemini: zeroGroup,
    agyClaude: zeroGroup,
    codexReady: true,
    codexRateLimitedRecently: true,
    openaiApiConfigured: true,
  })
  assert.equal(rec3.channel, 'openai-api')

  const freeDepleted = chooseBestFreeChannel({
    agyGemini: zeroGroup,
    agyClaude: zeroGroup,
    codexReady: true,
    codexRateLimitedRecently: true,
  })
  assert.equal(freeDepleted.channel, null)
})

test('estimateCostUsd supports GPT-6, DeepSeek V4 Flash, and Kimi K3.2 Flash', () => {
  const terra = estimateCostUsd('gpt-6.1-terra', 1_000_000, 800_000, 100_000)
  // 0.2M * $1 + 0.8M * $0.10 + 0.1M * $5 = $0.20 + $0.08 + $0.50 = $0.78
  assert.equal(terra.cost, 0.78)

  const ds = estimateCostUsd('deepseek/deepseek-v4.1-flash', 1_000_000, 800_000, 100_000)
  // 0.2M * $0.30 + 0.8M * $0.006 + 0.1M * $1.20 = $0.06 + $0.0048 + $0.12 = $0.1848
  assert.equal(ds.cost, 0.1848)
})

test('Feishu Card 2.0 builders produce valid schema 2.0 cards with callback behaviors', () => {
  const snapshot: QuotaSnapshot = {
    capturedAt: '2026-12-31T14:00:00Z',
    agyAvailable: true,
    agyBinary: '/usr/local/bin/agy',
    agyGemini: { name: 'Gemini Models', fiveHourPct: 100, weeklyPct: 95, minPct: 95 },
    agyClaude: { name: 'Claude and GPT models', fiveHourPct: 100, weeklyPct: 100, minPct: 100 },
    codexBinary: '/opt/homebrew/bin/codex',
    codexLoggedIn: true,
    codexQuota: {
      planType: 'pro',
      primary: { windowLabel: '周', windowMinutes: 10080, usedPct: 80, remainingPct: 20 },
      secondary: null,
      minRemainingPct: 20,
    },
    codexTodayRuns: 1,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
    openaiMonthlyBudgetUsd: 200,
    openaiMonthlyEstimatedUsd: 1.37,
    recommended: 'agy-claude',
    recommendedReason: '反重力 Claude/GPT 剩余 100%（最充裕）',
    recommendedFree: 'agy-claude',
    recommendedFreeReason: '反重力 Claude/GPT 剩余 100%（最充裕）',
  }

  // auto-free picks the best free channel and rejects when no free channel is available
  assert.equal(resolveChannelConfig('auto-free', snapshot).channel, 'agy-claude')
  assert.throws(
    () => resolveChannelConfig('auto-free', {
      ...snapshot,
      recommended: 'openai-api',
      recommendedFree: null,
      recommendedFreeReason: '本机免费套餐均已见底',
    }),
    /no_free_channel_available/,
  )
  const pr = {
    repo: 'example/demo-repo',
    number: 171,
    title: 'ci: integrate Devil CI',
    body: '',
    author: 'maintainer',
    url: 'https://github.com/example/demo-repo/pull/171',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feat/devil-ci-integration',
    baseSha: '51e7e03bafd00000000000000000000000000000',
    headSha: 'f9501f628f980000000000000000000000000000',
    changedFiles: 3,
  }

  const approvalCard = buildApprovalCard({ pr, quota: snapshot })
  assert.equal(approvalCard.schema, '2.0')
  const serialized = JSON.stringify(approvalCard)
  assert.match(serialized, /"choice":"auto"/)
  assert.match(serialized, /"choice":"agy-gemini"/)
  assert.match(serialized, /"choice":"agy-claude"/)
  assert.match(serialized, /"choice":"codex-local"/)
  assert.match(serialized, /"choice":"openai-api"/)
  assert.match(serialized, /"choice":"skip"/)
  assert.match(serialized, /\$1\.37/)
  assert.match(serialized, /\$198\.6/)
  assert.match(serialized, /Codex PRO/)
  assert.match(serialized, /周余 \*\*20%\*\*/)

  const running = buildRunningCard({
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    channelLabel: '反重力 Claude/GPT',
    approverId: 'ou_test',
  })
  assert.equal(running.schema, '2.0')

  const skipped = buildSkippedCard({ repo: pr.repo, prNumber: pr.number, headSha: pr.headSha })
  assert.equal(skipped.schema, '2.0')

  const resolved = resolveChannelConfig('auto', snapshot)
  assert.equal(resolved.backend, 'agy')
  assert.equal(resolved.channel, 'agy-claude')

  const resultCard = buildResultCard({
    pr,
    resolution: resolved,
    verdict: {
      schema_version: 1,
      conclusion: 'pass',
      mode: 'nightmare',
      base_sha: pr.baseSha,
      head_sha: pr.headSha,
      merge_base_sha: pr.baseSha,
      review_tree_sha: pr.headSha,
      rules_path: null,
      rules_sha256: 'abc',
      context_sha256: 'def',
      changed_paths: ['a.ts'],
      target_only_paths: [],
      lanes: [],
      total_usage: {
        model: 'agy:claude-sonnet-5-5-medium',
        input_tokens: 1000,
        cached_input_tokens: 500,
        output_tokens: 200,
        estimated_cost_usd: 0,
        pricing_note: 'Antigravity',
      },
      blocking_findings: [],
      advisory_findings: [],
      dismissed_findings: [],
      unresolved_prior_ids: [],
      errors: [],
      duration_ms: 12300,
    },
    quotaAfter: snapshot,
    commentUrl: 'https://github.com/example/demo-repo/pull/171#issuecomment-1',
  })
  assert.equal(resultCard.schema, '2.0')
  assert.match(JSON.stringify(resultCard), /审阅放行/)
})

test('runAgyReadOnly omits --effort for effort-suffixed models, retries on --effort unsupported, and captures $0 usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-ci-agy-test-'))
  try {
    const mockAgy = join(dir, 'mock-agy.mjs')
    const schemaPath = join(dir, 'schema.json')
    const outPath = join(dir, 'out.json')
    await writeFile(schemaPath, '{"type":"object"}', 'utf8')
    await writeFile(
      mockAgy,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const stdin = readFileSync(0, 'utf8')
const args = process.argv.slice(2)
if (!args.includes('--json-schema') || !args.includes('--sandbox') || !stdin.includes('hello-prosecutor')) {
  process.stderr.write('bad args or stdin\\n')
  process.exit(2)
}
const modelIdx = args.indexOf('--model')
const model = modelIdx >= 0 ? args[modelIdx + 1] : ''
if (args.includes('--effort')) {
  process.stderr.write(\`error: invalid model selection (--model "\${model}" --effort "medium"): --effort is not supported for model "\${model}"\\n\`)
  process.exit(1)
}
process.stdout.write(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({ ok: true, echoed: 'yes', model }),
  structured_output: { ok: true, echoed: 'yes', model },
  usage: { input_tokens: 1200, output_tokens: 80, thinking_tokens: 40, cache_read_tokens: 600 },
}) + '\\n')
`,
      'utf8',
    )
    await chmod(mockAgy, 0o755)

    // 1. Model with embedded effort suffix must NOT pass --effort
    const res = await runAgyReadOnly({
      agyBinary: mockAgy,
      checkoutDir: dir,
      workDir: join(dir, 'work1'),
      schemaPath,
      outputJsonPath: outPath,
      prompt: 'hello-prosecutor',
      model: 'claude-sonnet-5-5-medium',
      reasoningEffort: 'medium',
      timeoutMs: 30_000,
      label: 'test-agy-suffixed',
    })
    assert.deepEqual(res.rawJson, { ok: true, echoed: 'yes', model: 'claude-sonnet-5-5-medium' })
    assert.equal(res.usage.estimated_cost_usd, 0)
    assert.equal(res.usage.input_tokens, 1200)
    assert.equal(res.usage.cached_input_tokens, 600)
    assert.equal(res.usage.output_tokens, 120)

    // 2. Model without suffix that still rejects --effort must auto-retry once without --effort
    const resRetry = await runAgyReadOnly({
      agyBinary: mockAgy,
      checkoutDir: dir,
      workDir: join(dir, 'work2'),
      schemaPath,
      outputJsonPath: outPath,
      prompt: 'hello-prosecutor',
      model: 'gemini-pro-orchestrator-neon',
      reasoningEffort: 'medium',
      timeoutMs: 30_000,
      label: 'test-agy-retry',
    })
    assert.deepEqual(resRetry.rawJson, { ok: true, echoed: 'yes', model: 'gemini-pro-orchestrator-neon' })

    // 3. Transient empty structured_output on attempt 1 must auto-retry once after backoff and succeed
    const flakyAgy = join(dir, 'flaky-agy.mjs')
    const counterFile = join(dir, 'flaky.count')
    await writeFile(
      flakyAgy,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
readFileSync(0, 'utf8')
const count = existsSync(${JSON.stringify(counterFile)}) ? Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0
writeFileSync(${JSON.stringify(counterFile)}, String(count + 1), 'utf8')
if (count === 0) {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: '' }) + '\\n')
  process.exit(0)
}
process.stdout.write(JSON.stringify({
  status: 'SUCCESS',
  structured_output: { ok: true, recovered: true },
  usage: { input_tokens: 500, output_tokens: 40 },
}) + '\\n')
`,
      'utf8',
    )
    await chmod(flakyAgy, 0o755)

    const resFlaky = await runAgyReadOnly({
      agyBinary: flakyAgy,
      checkoutDir: dir,
      workDir: join(dir, 'work3'),
      schemaPath,
      outputJsonPath: outPath,
      prompt: 'hello-prosecutor',
      model: 'gemini-4-neon-medium',
      reasoningEffort: 'medium',
      timeoutMs: 30_000,
      label: 'test-agy-flaky',
    })
    assert.deepEqual(resFlaky.rawJson, { ok: true, recovered: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseCodexRolloutRateLimits reads latest codex rate_limits and handles reset windows', () => {
  const activeJsonl = [
    JSON.stringify({ timestamp: '2026-12-31T14:00:00Z', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', plan_type: 'pro', primary: { used_percent: 79.0, window_minutes: 10080, resets_at: 1799204321 }, secondary: null } } }),
    JSON.stringify({ timestamp: '2026-12-31T14:32:10Z', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', plan_type: 'pro', primary: { used_percent: 80.0, window_minutes: 10080, resets_at: 1799204321 }, secondary: null } } }),
  ].join('\n')
  const parsed = parseCodexRolloutRateLimits(activeJsonl, new Date('2026-12-31T14:35:00Z'))
  assert.equal(parsed?.planType, 'pro')
  assert.equal(parsed?.primary?.windowLabel, '周')
  assert.equal(parsed?.primary?.remainingPct, 20)
  assert.equal(parsed?.minRemainingPct, 20)

  // After reset timestamp, remainingPct resets to 100%.
  const afterReset = parseCodexRolloutRateLimits(activeJsonl, new Date((1799204321 + 60) * 1000))
  assert.equal(afterReset?.primary?.remainingPct, 100)
})

test('recordChannelRun persists daily counts and monthly OpenAI spend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-ci-ledger-'))
  try {
    const ledgerPath = join(dir, 'quota-ledger.json')
    const now = new Date('2026-12-31T10:00:00Z')
    await recordChannelRun({ channel: 'codex-local', rateLimited: true, ledgerPath, now })
    await recordChannelRun({ channel: 'openai-api', estimatedCostUsd: 0.45, ledgerPath, now })
    await recordChannelRun({ channel: 'openai-api', estimatedCostUsd: 0.55, ledgerPath, now })
    const ledger = await readQuotaLedger(ledgerPath)
    assert.equal(ledger.daily['2026-12-31']?.codexLocalRuns, 1)
    assert.ok(ledger.daily['2026-12-31']?.codexLastRateLimitedAt)
    assert.equal(ledger.daily['2026-12-31']?.openaiApiRuns, 2)
    assert.equal(ledger.monthlyOpenAiEstimatedUsd['2026-12'], 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
