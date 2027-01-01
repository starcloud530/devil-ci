import assert from 'node:assert/strict'
import { createServer } from 'node:http'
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
import { runGeminiReadOnlyAgent } from '../src/gemini-agent.ts'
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

  // Strict 5-tier priority waterfall:
  // #1 agy-gemini (even if Claude has higher remaining %!)
  const rec1 = chooseRecommendedChannel({
    agyGemini: { name: 'Gemini Models', fiveHourPct: 50, weeklyPct: 50, minPct: 50 },
    agyClaude: { name: 'Claude and GPT models', fiveHourPct: 100, weeklyPct: 100, minPct: 100 },
    codexReady: true,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
    geminiApiConfigured: true,
  })
  assert.equal(rec1.channel, 'agy-gemini')

  // When #1 agy-gemini < 10%, falls to #2 agy-claude
  const lowGroup = { name: 'Low', fiveHourPct: 5, weeklyPct: 5, minPct: 5 }
  const rec1b = chooseRecommendedChannel({
    agyGemini: lowGroup,
    agyClaude: parsed.claude,
    codexReady: true,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
    geminiApiConfigured: true,
  })
  assert.equal(rec1b.channel, 'agy-claude')

  // When #1 and #2 < 10%, falls to #3 codex-local if ready and not rate-limited
  const rec2 = chooseRecommendedChannel({
    agyGemini: lowGroup,
    agyClaude: lowGroup,
    codexReady: true,
    codexRateLimitedRecently: false,
    openaiApiConfigured: true,
    geminiApiConfigured: true,
  })
  assert.equal(rec2.channel, 'codex-local')

  // When #1-#3 are all exhausted, `chooseBestFreeChannel` MUST return null (never silently spend paid API),
  // while `chooseRecommendedChannel` falls to #4 openai-api -> #5 gemini-api.
  const zeroGroup = { name: 'Zero', fiveHourPct: 0, weeklyPct: 0, minPct: 0 }
  const rec3 = chooseRecommendedChannel({
    agyGemini: zeroGroup,
    agyClaude: zeroGroup,
    codexReady: true,
    codexRateLimitedRecently: true,
    openaiApiConfigured: true,
    geminiApiConfigured: true,
  })
  assert.equal(rec3.channel, 'openai-api')

  const rec4 = chooseRecommendedChannel({
    agyGemini: zeroGroup,
    agyClaude: zeroGroup,
    codexReady: true,
    codexRateLimitedRecently: true,
    openaiApiConfigured: false,
    geminiApiConfigured: true,
  })
  assert.equal(rec4.channel, 'gemini-api')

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

  const neon = estimateCostUsd('gemini-4-neon', 1_000_000, 500_000, 100_000)
  // 0.5M * $3.00 + 0.5M * $0.15 + 0.1M * $15.00 = $1.50 + $0.075 + $1.50 = $3.075
  assert.equal(neon.cost, 3.075)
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
    geminiApiConfigured: true,
    geminiMonthlyEstimatedUsd: 0.5,
    recommended: 'agy-gemini',
    recommendedReason: '#1 反重力 Gemini Neon High 剩余 95%（按优先级首选）',
    recommendedFree: 'agy-gemini',
    recommendedFreeReason: '#1 反重力 Gemini Neon High 剩余 95%（按优先级首选）',
  }

  // Verify exact 5-tier model resolution
  const t1 = resolveChannelConfig('agy-gemini', snapshot)
  assert.equal(t1.tier, 1)
  assert.equal(t1.prosecutorModel, 'gemini-4-neon-high')
  assert.equal(t1.judgeModel, 'gemini-4-neon-high')

  const t2 = resolveChannelConfig('agy-claude', snapshot)
  assert.equal(t2.tier, 2)
  assert.equal(t2.prosecutorModel, 'claude-sonnet-5-5-high')
  assert.equal(t2.judgeModel, 'claude-opus-5-5-high')

  const t3 = resolveChannelConfig('codex-local', snapshot)
  assert.equal(t3.tier, 3)
  assert.equal(t3.prosecutorModel, 'gpt-6.3-astra')
  assert.equal(t3.prosecutorEffort, 'high')

  const t4 = resolveChannelConfig('openai-api', snapshot)
  assert.equal(t4.tier, 4)
  assert.equal(t4.prosecutorModel, 'gpt-6.2-sol')
  assert.equal(t4.prosecutorEffort, 'high')

  const t5 = resolveChannelConfig('gemini-api', snapshot)
  assert.equal(t5.tier, 5)
  assert.equal(t5.backend, 'gemini-agent')
  assert.equal(t5.prosecutorModel, 'gemini-4-neon')
  assert.equal(t5.prosecutorEffort, 'high')

  // auto-free picks #1 and rejects when no free channel is available
  assert.equal(resolveChannelConfig('auto-free', snapshot).channel, 'agy-gemini')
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
  assert.match(serialized, /"choice":"gemini-api"/)
  assert.match(serialized, /"choice":"skip"/)
  assert.match(serialized, /\$198\.6/)
  assert.match(serialized, /Codex PRO/)
  assert.match(serialized, /周余 \*\*20%\*\*/)

  const running = buildRunningCard({
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    channelLabel: '反重力 Gemini Neon High',
    approverId: 'ou_test',
  })
  assert.equal(running.schema, '2.0')

  const skipped = buildSkippedCard({ repo: pr.repo, prNumber: pr.number, headSha: pr.headSha })
  assert.equal(skipped.schema, '2.0')

  const resolved = resolveChannelConfig('auto', snapshot)
  assert.equal(resolved.backend, 'agy')
  assert.equal(resolved.channel, 'agy-gemini')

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
  assert.match(JSON.stringify(resultCard), /Checks Passed/)
  assert.match(JSON.stringify(resultCard), /反重力 Gemini Neon High/)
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
    await recordChannelRun({ channel: 'gemini-api', estimatedCostUsd: 0.25, ledgerPath, now })
    const ledger = await readQuotaLedger(ledgerPath)
    assert.equal(ledger.daily['2026-12-31']?.codexLocalRuns, 1)
    assert.ok(ledger.daily['2026-12-31']?.codexLastRateLimitedAt)
    assert.equal(ledger.daily['2026-12-31']?.openaiApiRuns, 2)
    assert.equal(ledger.daily['2026-12-31']?.geminiApiRuns, 1)
    assert.equal(ledger.monthlyOpenAiEstimatedUsd['2026-12'], 1)
    assert.equal(ledger.monthlyGeminiEstimatedUsd?.['2026-12'], 0.25)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runGeminiReadOnlyAgent executes multi-turn read-only tools, preserves thoughtSignature, and computes Neon pricing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-ci-gemini-agent-'))
  let turnCount = 0
  let sawThoughtSignatureInTurn2 = false
  let sawThinkingLevelHigh = false
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      contents?: Array<{ role: string; parts: Array<{ thoughtSignature?: string; functionResponse?: { response?: { result?: string } } }> }>
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } }
    }
    assert.equal(req.headers['x-goog-api-key'], 'test-gemini-key')
    if (body.generationConfig?.thinkingConfig?.thinkingLevel === 'HIGH') sawThinkingLevelHigh = true
    turnCount += 1
    res.setHeader('Content-Type', 'application/json')
    if (turnCount === 1) {
      res.end(JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              thoughtSignature: 'sig-turn-1',
              functionCall: { name: 'read_file', args: { path: 'hello.txt', start_line: 1, end_line: 10 } },
            }],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 50, thoughtsTokenCount: 150 },
      }))
      return
    }
    const serialized = JSON.stringify(body.contents ?? [])
    if (serialized.includes('sig-turn-1') && serialized.includes('hello from repo')) {
      sawThoughtSignatureInTurn2 = true
    }
    res.end(JSON.stringify({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ text: JSON.stringify({ ok: true, reviewed: 'hello.txt' }) }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1000, candidatesTokenCount: 100, thoughtsTokenCount: 100 },
    }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  try {
    await writeFile(join(dir, 'hello.txt'), 'hello from repo\n', 'utf8')
    const schemaPath = join(dir, 'schema.json')
    await writeFile(schemaPath, JSON.stringify({ type: 'object', properties: { ok: { type: 'boolean' } } }), 'utf8')
    const outPath = join(dir, 'out.json')
    const res = await runGeminiReadOnlyAgent({
      checkoutDir: dir,
      workDir: join(dir, 'work'),
      schemaPath,
      outputJsonPath: outPath,
      prompt: 'Inspect hello.txt',
      model: 'gemini-4-neon',
      thinkingLevel: 'high',
      apiKey: 'test-gemini-key',
      apiBaseUrl: `http://127.0.0.1:${addr.port}/v1beta`,
      timeoutMs: 15_000,
      label: 'test-gemini',
    })
    assert.deepEqual(res.rawJson, { ok: true, reviewed: 'hello.txt' })
    assert.equal(turnCount, 2)
    assert.equal(sawThinkingLevelHigh, true)
    assert.equal(sawThoughtSignatureInTurn2, true)
    assert.equal(res.usage.input_tokens, 3000)
    assert.equal(res.usage.cached_input_tokens, 1200)
    assert.equal(res.usage.output_tokens, 400)
    assert.ok((res.usage.estimated_cost_usd ?? 0) > 0)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
    await rm(dir, { recursive: true, force: true })
  }
})
