import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildRunningCard } from '../src/feishu-cards.ts'
import {
  buildRetryContinuationNotice,
  invokeReadOnlyReviewer,
  isNonRetryableReviewerError,
} from '../src/engine.ts'
import { runGeminiReadOnlyAgent } from '../src/gemini-agent.ts'
import { processMcpJsonRpcMessage } from '../src/mcp-submit.ts'
import { runOpenAiReadOnlyAgent } from '../src/openai-agent.ts'
import { parseCheckNameList } from '../src/pr.ts'
import {
  ensureSessionCheckout,
  runPrReportSession,
  supersedeOpenSessionsForPr,
  type StagedSessionState,
} from '../src/staged-pr.ts'
import { prepareReviewWorkspace } from '../src/git.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, chmod, mkdir } from 'node:fs/promises'
import {
  cleanupSubmitTicket,
  createSubmitTicket,
  formatSubmissionFailureDiagnostics,
  handleSubmitReportCall,
  readAcceptedSubmission,
} from '../src/submit-report.ts'
import type { ReviewTaskShard } from '../src/types.ts'
import { collectJudgeReportErrors, collectProsecutorReportErrors } from '../src/validate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = HERE.endsWith(join('dist', 'test')) ? resolve(HERE, '..', '..') : resolve(HERE, '..')
const CLI_JS = join(REPO_ROOT, 'dist', 'src', 'cli.js')
const PROSECUTOR_SCHEMA = join(REPO_ROOT, 'schemas', 'prosecutor-report.schema.json')

const RULES_SHA = 'a'.repeat(64)
const CONTEXT_SHA = 'b'.repeat(64)

function sampleShard(): ReviewTaskShard {
  return {
    lane: 'repo-commit-hygiene',
    stepName: '1a. Repo & Commit Hygiene',
    stageId: 'stage-1',
    shardIndex: 0,
    totalShards: 1,
    assignedPaths: ['src/app.ts', 'src/db.ts'],
    priorFindings: [
      {
        id: 'prior-1',
        lane: 'repo-commit-hygiene',
        path: 'src/app.ts',
        line: 10,
        priority: 1,
        title: 'Old leak',
        trigger: 'always',
        impact: 'secret exposure',
        evidence: 'src/app.ts:10',
      },
    ],
  }
}

function validProsecutorPayload() {
  return {
    schema_version: 1,
    lane: 'repo-commit-hygiene',
    shard_index: 0,
    rules_sha256: RULES_SHA,
    context_sha256: CONTEXT_SHA,
    reviewed_paths: ['src/app.ts', 'src/db.ts'],
    decision: 'pass',
    summary: 'All assigned files verified clean.',
    findings: [],
    prior_resolutions: [
      {
        prior_id: 'prior-1',
        status: 'resolved',
        evidence: 'src/app.ts:10 secret removed in current diff',
      },
    ],
  }
}

test('collectProsecutorReportErrors and collectJudgeReportErrors aggregate ALL 400/409/422 errors in one pass', () => {
  const shard = sampleShard()
  const bad = {
    schema_version: 2,
    lane: 'wrong-lane',
    shard_index: 9,
    rules_sha256: 'bad-rules',
    context_sha256: 'bad-context',
    reviewed_paths: ['src/app.ts'], // missing src/db.ts
    decision: 'changes_requested', // conflicts with empty findings
    summary: '',
    findings: [],
    prior_resolutions: [], // missing prior-1
    extra_unknown_key: true,
  }
  const res = collectProsecutorReportErrors(bad, {
    shard,
    rulesSha256: RULES_SHA,
    contextSha256: CONTEXT_SHA,
  })
  assert.equal(res.report, undefined)
  assert.ok(res.issues.length >= 8, `expected >= 8 aggregated issues, got ${res.issues.length}`)
  const codes = new Set(res.issues.map((i) => i.code))
  assert.ok(codes.has('unknown_field'))
  assert.ok(codes.has('fingerprint_mismatch'))
  assert.ok(codes.has('incomplete_coverage'))
  assert.ok(codes.has('missing_prior_resolutions'))
  const statuses = new Set(res.issues.map((i) => i.statusCode))
  assert.ok(statuses.has(400))
  assert.ok(statuses.has(409))
  assert.ok(statuses.has(422))

  const badJudge = {
    schema_version: 1,
    rules_sha256: 'wrong',
    context_sha256: CONTEXT_SHA,
    summary: '',
    adjudications: [
      {
        finding_id: 'f-1',
        verdict: 'dismiss',
        confidence: 0.9,
        final_priority: 1,
        reason: 'looks ok',
        counter_evidence: null,
      },
    ],
  }
  const jRes = collectJudgeReportErrors(badJudge, {
    rulesSha256: RULES_SHA,
    contextSha256: CONTEXT_SHA,
    candidateIds: ['f-1', 'f-2'],
    enforceDismissCounterEvidence: true,
  })
  const jCodes = new Set(jRes.issues.map((i) => i.code))
  assert.ok(jCodes.has('fingerprint_mismatch'))
  assert.ok(jCodes.has('incomplete_adjudication'))
  assert.ok(jCodes.has('dismiss_missing_counter_evidence'))
})

test('handleSubmitReportCall supports multi-attempt self-correction, atomic write, 409 duplicate guard, and 5-attempt exhaustion diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-submit-unit-'))
  const ticketDir = join(dir, 'tickets')
  try {
    // 1. Self-correction flow: 2 bad attempts -> 3rd valid -> 4th returns 409 already_submitted
    const outOk = join(dir, 'ok.report.json')
    const tOk = await createSubmitTicket({
      label: 'step-ok',
      outputJsonPath: outOk,
      ticketDir,
      maxAttempts: 5,
      expected: {
        kind: 'prosecutor',
        shard: sampleShard(),
        rulesSha256: RULES_SHA,
        contextSha256: CONTEXT_SHA,
      },
    })

    const badTicket = await handleSubmitReportCall({ ticketId: '../evil', report: {}, ticketDir })
    assert.equal(badTicket.status, 400)

    const notFound = await handleSubmitReportCall({ ticketId: 'missing_ticket_123456', report: {}, ticketDir })
    assert.equal(notFound.status, 404)

    const a1 = await handleSubmitReportCall({
      ticketId: tOk.ticket_id,
      report: { ...validProsecutorPayload(), reviewed_paths: ['src/app.ts'], summary: '' },
      ticketDir,
    })
    assert.equal(a1.ok, false)
    assert.equal(a1.status, 409)
    assert.equal(a1.attempt, 1)
    assert.equal(a1.remaining_attempts, 4)
    assert.ok(a1.aggregated_error_count >= 2)

    const a2 = await handleSubmitReportCall({
      ticketId: tOk.ticket_id,
      report: validProsecutorPayload(),
      ticketDir,
    })
    assert.equal(a2.ok, true)
    assert.equal(a2.status, 200)
    assert.equal(a2.attempt, 2)
    const persisted = await readAcceptedSubmission(outOk)
    assert.ok(persisted && (persisted as { decision?: string }).decision === 'pass')

    const dup = await handleSubmitReportCall({
      ticketId: tOk.ticket_id,
      report: validProsecutorPayload(),
      ticketDir,
    })
    assert.equal(dup.ok, false)
    assert.equal(dup.status, 409)
    assert.equal(dup.code, 'already_submitted')

    // 2. Exhaustion flow: 5 bad attempts -> submit_attempts_exhausted + formatted diagnostics
    const outFail = join(dir, 'fail.report.json')
    const tFail = await createSubmitTicket({
      label: 'step-exhaust',
      outputJsonPath: outFail,
      ticketDir,
      maxAttempts: 5,
      expected: {
        kind: 'prosecutor',
        shard: sampleShard(),
        rulesSha256: RULES_SHA,
        contextSha256: CONTEXT_SHA,
      },
    })

    for (let i = 1; i <= 5; i += 1) {
      const r = await handleSubmitReportCall({
        ticketId: tFail.ticket_id,
        report: { ...validProsecutorPayload(), reviewed_paths: ['src/app.ts'] },
        ticketDir,
      })
      assert.equal(r.ok, false)
      assert.equal(r.attempt, i)
      assert.equal(r.remaining_attempts, 5 - i)
      if (i === 5) assert.equal(r.code, 'submit_attempts_exhausted')
    }
    const diag = await formatSubmissionFailureDiagnostics(tFail.error_json_path, 'step-exhaust', 'fallback')
    assert.match(diag, /submit_attempts_exhausted/)
    assert.match(diag, /5\/5/)
    assert.match(diag, /HTTP 409/)
    assert.match(diag, /incomplete_coverage/)

    await cleanupSubmitTicket(tOk.ticket_id, ticketDir)
    await cleanupSubmitTicket(tFail.ticket_id, ticketDir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stdio MCP server (`devil-ci mcp-submit`) completes initialize, tools/list, and submit_report self-correction round-trip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-mcp-stdio-'))
  const ticketDir = join(dir, 'tickets')
  const outJson = join(dir, 'mcp.report.json')
  try {
    const ticket = await createSubmitTicket({
      label: 'mcp-roundtrip',
      outputJsonPath: outJson,
      ticketDir,
      expected: {
        kind: 'prosecutor',
        shard: sampleShard(),
        rulesSha256: RULES_SHA,
        contextSha256: CONTEXT_SHA,
      },
    })

    // Direct JSON-RPC sanity check
    const listResp = await processMcpJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.ok(listResp && Array.isArray((listResp.result as { tools?: unknown[] }).tools))

    // Spawn real stdio subprocess
    const responses = await new Promise<Array<Record<string, unknown>>>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [CLI_JS, 'mcp-submit'], {
        env: { ...process.env, DEVIL_CI_TICKET_DIR: ticketDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const lines: Array<Record<string, unknown>> = []
      let buf = ''
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
          idx = buf.indexOf('\n')
        }
      })
      child.on('error', rejectPromise)
      child.on('close', (code) => {
        if (code !== 0) rejectPromise(new Error(`mcp-submit exited with ${code}`))
        else resolvePromise(lines)
      })

      const msgs = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'submit_report',
            arguments: {
              ticket_id: ticket.ticket_id,
              report: { ...validProsecutorPayload(), reviewed_paths: ['src/app.ts'] },
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'submit_report',
            arguments: {
              ticket_id: ticket.ticket_id,
              report: validProsecutorPayload(),
            },
          },
        },
      ]
      child.stdin.end(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n')
    })

    assert.equal(responses.length, 4) // notification gets no reply
    const badCall = responses[2]!.result as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(badCall.isError, true)
    const badPayload = JSON.parse(badCall.content[0]!.text) as { status: number; code: string }
    assert.equal(badPayload.status, 409)
    assert.equal(badPayload.code, 'incomplete_coverage')

    const okCall = responses[3]!.result as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(okCall.isError, false)
    const okPayload = JSON.parse(okCall.content[0]!.text) as { ok: boolean; status: number }
    assert.equal(okPayload.ok, true)
    assert.equal(okPayload.status, 200)

    const saved = JSON.parse(await readFile(outJson, 'utf8')) as { decision: string }
    assert.equal(saved.decision, 'pass')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OpenAI and Gemini native agents self-correct via submit_report tool and abort Fail-Closed on 5 consecutive failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-native-submit-'))
  const checkoutDir = join(dir, 'repo')
  const prevTicketDir = process.env.DEVIL_CI_TICKET_DIR
  process.env.DEVIL_CI_TICKET_DIR = join(dir, 'tickets')
  await writeFile(join(dir, 'dummy.txt'), 'ok\n').catch(() => {})

  let openaiTurn = 0
  let geminiTurn = 0
  let openaiMode: 'self-correct' | 'exhaust' = 'self-correct'
  let currentTicketId = ''

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? ''
      res.setHeader('Content-Type', 'application/json')
      if (url.includes('/responses')) {
        openaiTurn += 1
        const badReport = { ...validProsecutorPayload(), reviewed_paths: ['src/app.ts'] }
        const reportToSend = openaiMode === 'self-correct' && openaiTurn >= 2 ? validProsecutorPayload() : badReport
        res.end(JSON.stringify({
          id: `resp_${openaiTurn}`,
          model: 'gpt-6.2-sol',
          output: [
            {
              type: 'function_call',
              call_id: `call_${openaiTurn}`,
              name: 'submit_report',
              arguments: JSON.stringify({ ticket_id: currentTicketId, report: reportToSend }),
            },
          ],
          usage: { input_tokens: 100, output_tokens: 50 },
        }))
        return
      }
      if (url.includes(':generateContent')) {
        geminiTurn += 1
        const reportToSend = geminiTurn >= 2
          ? validProsecutorPayload()
          : { ...validProsecutorPayload(), summary: '', reviewed_paths: ['src/app.ts'] }
        res.end(JSON.stringify({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{
                functionCall: {
                  id: `gcall_${geminiTurn}`,
                  name: 'submit_report',
                  args: { ticket_id: currentTicketId, report: reportToSend },
                },
              }],
            },
          }],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40 },
        }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    await import('node:fs/promises').then((fs) => fs.mkdir(checkoutDir, { recursive: true }))

    // 1) OpenAI self-corrects on attempt 2
    const t1 = await createSubmitTicket({
      label: 'oai-sc',
      outputJsonPath: join(dir, 'oai-ok.json'),
      expected: { kind: 'prosecutor', shard: sampleShard(), rulesSha256: RULES_SHA, contextSha256: CONTEXT_SHA },
    })
    currentTicketId = t1.ticket_id
    openaiTurn = 0
    openaiMode = 'self-correct'
    const oaiOk = await runOpenAiReadOnlyAgent({
      checkoutDir,
      workDir: join(dir, 'work-oai-ok'),
      schemaPath: PROSECUTOR_SCHEMA,
      outputJsonPath: t1.output_json_path,
      prompt: 'test',
      apiKey: 'sk-test-1234567890',
      apiBaseUrl: baseUrl,
      timeoutMs: 10_000,
      label: 'oai-sc',
      submitTicket: t1,
    })
    assert.equal(openaiTurn, 2)
    assert.equal((oaiOk.rawJson as { decision: string }).decision, 'pass')

    // 2) OpenAI exhausts 5/5 attempts -> Fail-Closed with HTTP 409 diagnostic
    const t2 = await createSubmitTicket({
      label: 'oai-exhaust',
      outputJsonPath: join(dir, 'oai-fail.json'),
      expected: { kind: 'prosecutor', shard: sampleShard(), rulesSha256: RULES_SHA, contextSha256: CONTEXT_SHA },
    })
    currentTicketId = t2.ticket_id
    openaiTurn = 0
    openaiMode = 'exhaust'
    await assert.rejects(
      () => runOpenAiReadOnlyAgent({
        checkoutDir,
        workDir: join(dir, 'work-oai-fail'),
        schemaPath: PROSECUTOR_SCHEMA,
        outputJsonPath: t2.output_json_path,
        prompt: 'test',
        apiKey: 'sk-test-1234567890',
        apiBaseUrl: baseUrl,
        timeoutMs: 10_000,
        label: 'oai-exhaust',
        submitTicket: t2,
      }),
      /submit_attempts_exhausted.*5\/5.*HTTP 409/,
    )
    assert.equal(openaiTurn, 5)

    // 3) Gemini self-corrects on attempt 2
    const t3 = await createSubmitTicket({
      label: 'gem-sc',
      outputJsonPath: join(dir, 'gem-ok.json'),
      expected: { kind: 'prosecutor', shard: sampleShard(), rulesSha256: RULES_SHA, contextSha256: CONTEXT_SHA },
    })
    currentTicketId = t3.ticket_id
    geminiTurn = 0
    const gemOk = await runGeminiReadOnlyAgent({
      checkoutDir,
      workDir: join(dir, 'work-gem-ok'),
      schemaPath: PROSECUTOR_SCHEMA,
      outputJsonPath: t3.output_json_path,
      prompt: 'test',
      apiKey: 'AIza-test-1234567890',
      apiBaseUrl: baseUrl,
      timeoutMs: 10_000,
      label: 'gem-sc',
      submitTicket: t3,
    })
    assert.equal(geminiTurn, 2)
    assert.equal((gemOk.rawJson as { decision: string }).decision, 'pass')
  } finally {
    server.close()
    if (prevTicketDir === undefined) delete process.env.DEVIL_CI_TICKET_DIR
    else process.env.DEVIL_CI_TICKET_DIR = prevTicketDir
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildRunningCard renders live per-stage progress rows for Feishu PATCH updates', () => {
  const card = buildRunningCard({
    repo: 'owner/demo',
    prNumber: 42,
    prTitle: 'feat: live streaming progress',
    headSha: 'abcdef1234567890',
    channelLabel: '反重力 Gemini Neon High',
    channelTier: 1,
    autoDispatched: true,
    stageProgress: [
      { id: 's1', name: 'Stage 1: Delivery', status: 'passed', durationMs: 38_000, detail: '0 阻断' },
      { id: 's2', name: 'Stage 2: Security', status: 'running', detail: '2 项审阅中' },
      { id: 's3', name: 'Stage 3: Bug', status: 'pending' },
    ],
  })
  const json = JSON.stringify(card)
  assert.match(json, /实时阶段进度/)
  assert.match(json, /✅ \*\*Stage 1: Delivery\*\* — Passed · 38s/)
  assert.match(json, /🟡 \*\*Stage 2: Security\*\* — 审阅中\.\.\./)
  assert.match(json, /⚪ \*\*Stage 3: Bug\*\* — 排队中/)
})

test('shared 3-attempt retry pool recovers from missing_submission and denied_actions with continuation prompt, fails fast on non-retryable errors, and preserves failure logs', async () => {
  assert.equal(isNonRetryableReviewerError('reviewer_modified_checkout: hacked'), true)
  assert.equal(isNonRetryableReviewerError('openai_missing_key: missing'), true)
  assert.equal(isNonRetryableReviewerError('OpenAI API HTTP 401: invalid key'), true)
  assert.equal(isNonRetryableReviewerError('agy_missing_submission: did not call submit_report'), false)
  assert.equal(isNonRetryableReviewerError('agy_denied_actions: denied_actions=[{"action":"bash"}]'), false)
  assert.equal(isNonRetryableReviewerError('submit_attempts_exhausted: 5/5'), false)
  assert.deepEqual(parseCheckNameList('Auto Merge, Report , '), ['Auto Merge', 'Report'])

  const noticeMissing = buildRetryContinuationNotice({
    attempt: 2,
    maxAttempts: 3,
    previousError: 'agy_missing_submission: 未调用 submit_report',
    ticketId: 'tkt_abc12345',
  })
  assert.match(noticeMissing, /必须.*submit_report/)
  assert.match(noticeMissing, /tkt_abc12345/)

  const noticeDenied = buildRetryContinuationNotice({
    attempt: 2,
    maxAttempts: 3,
    previousError: 'agy_denied_actions: denied_actions=[{"action":"command"}]',
    ticketId: 'tkt_abc12345',
  })
  assert.match(noticeDenied, /不在只读白名单/)

  const dir = await mkdtemp(join(tmpdir(), 'devil-retry-pool-'))
  const counterFile = join(dir, 'count.txt')
  const mockAgy = join(dir, 'mock-agy.mjs')
  const prevBackoff = process.env.DEVIL_CI_RETRY_BACKOFF_MS
  const prevDisableMcp = process.env.DEVIL_CI_DISABLE_MCP_SUBMIT
  process.env.DEVIL_CI_RETRY_BACKOFF_MS = '10'
  process.env.DEVIL_CI_DISABLE_MCP_SUBMIT = '1'

  try {
    // Attempt 1: returns denied_actions empty response; Attempt 2: verifies continuation prompt & returns valid JSON!
    await writeFile(
      mockAgy,
      [
        '#!/usr/bin/env node',
        'import { readFileSync, writeFileSync, existsSync } from "node:fs";',
        `const counterPath = ${JSON.stringify(counterFile)};`,
        'const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;',
        'writeFileSync(counterPath, String(n), "utf8");',
        'const prompt = readFileSync(0, "utf8");',
        'if (n === 1) {',
        '  process.stderr.write("tool denied: command(python3)\\n");',
        '  process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "python3" }] }));',
        '  process.exit(0);',
        '}',
        'if (!prompt.includes("第 2/3 次接续重试指令") || !prompt.includes("不在只读白名单")) {',
        '  process.stderr.write("missing continuation notice\\n");',
        '  process.exit(9);',
        '}',
        `process.stdout.write(JSON.stringify({ status: "SUCCESS", structured_output: ${JSON.stringify(validProsecutorPayload())}, usage: { input_tokens: 10, output_tokens: 5 } }));`,
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )

    const outJson = join(dir, 'evidence', 'step.report.json')
    const res = await invokeReadOnlyReviewer({
      options: {
        repoPath: dir,
        baseRef: 'HEAD',
        headRef: 'HEAD',
        outputDir: dir,
        mode: 'nightmare',
        backend: 'agy',
        agyBinary: mockAgy,
        maxStepRetries: 3,
        timeoutMs: 10_000,
      },
      checkoutDir: dir,
      workDir: join(dir, 'work', 'step'),
      schemaPath: PROSECUTOR_SCHEMA,
      outputJsonPath: outJson,
      prompt: 'base prompt',
      label: 'prosecutor-docs-audit-s0',
      defaultBaseSha: 'a'.repeat(40),
      defaultHeadSha: 'b'.repeat(40),
    })
    assert.equal((res.rawJson as { decision: string }).decision, 'pass')
    assert.equal(Number(await readFile(counterFile, 'utf8')), 2)
    // Verify attempt #1 failure stderr log was preserved into evidence/
    const failedStderr = await readFile(join(dir, 'evidence', 'prosecutor-docs-audit-s0.failed.stderr.log'), 'utf8')
    assert.match(failedStderr, /tool denied: command\(python3\)/)
  } finally {
    if (prevBackoff === undefined) delete process.env.DEVIL_CI_RETRY_BACKOFF_MS
    else process.env.DEVIL_CI_RETRY_BACKOFF_MS = prevBackoff
    if (prevDisableMcp === undefined) delete process.env.DEVIL_CI_DISABLE_MCP_SUBMIT
    else process.env.DEVIL_CI_DISABLE_MCP_SUBMIT = prevDisableMcp
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensureSessionCheckout lazily recovers deleted checkout worktree with matching review_tree_sha and pr-report handles cancelled cleanup', async () => {
  const execFileAsync = promisify(execFile)
  const dir = await mkdtemp(join(tmpdir(), 'devil-lazy-recovery-'))
  const repoDir = join(dir, 'repo')
  const stateDir = join(dir, 'state')
  const sessionId = 'run-999-1'
  const sessionDir = join(stateDir, 'sessions', sessionId)
  const sessionFile = join(sessionDir, 'session.json')
  const workRoot = join(sessionDir, 'work')

  try {
    await mkdir(repoDir, { recursive: true })
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    await writeFile(join(repoDir, 'a.txt'), 'base\n')
    await execFileAsync('git', ['add', '.'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repoDir })
    const baseSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
    await writeFile(join(repoDir, 'a.txt'), 'head\n')
    await execFileAsync('git', ['add', '.'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-m', 'head'], { cwd: repoDir })
    const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()

    const ws = await prepareReviewWorkspace({
      repoPath: repoDir,
      baseRef: baseSha,
      headRef: headSha,
      workRoot,
    })

    const fakeState: StagedSessionState = {
      schema_version: 1,
      session_id: sessionId,
      created_at: new Date().toISOString(),
      started_ms: Date.now(),
      state_dir: stateDir,
      session_dir: sessionDir,
      output_dir: join(sessionDir, 'output'),
      work_root: workRoot,
      evidence_dir: join(sessionDir, 'output', 'evidence'),
      bare_repo_path: repoDir,
      checkout_dir: ws.checkoutDir,
      repo: 'owner/demo',
      pr: {
        repo: 'owner/demo',
        number: 1,
        title: 'test',
        body: '',
        author: 'tester',
        url: 'https://github.com/owner/demo/pull/1',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat',
        baseSha,
        headSha,
        changedFiles: 1,
      },
      mode: 'nightmare',
      channel: 'agy-gemini',
      resolution: {
        channel: 'agy-gemini',
        tier: 1,
        backend: 'agy',
        label: 'test',
        prosecutorEffort: 'high',
        judgeEffort: 'high',
      },
      quota_reason: 'ok',
      merge_policy: { auto: false, method: 'squash', deleteBranch: true },
      auth_mode: 'gh-cli',
      publish_status: false,
      require_github_app: false,
      auto_merge_flag: false,
      trigger_label: 'test',
      gate_context: 'devil-ci / 6. Judge & Gate',
      active_judge_context: 'devil-ci / 6. Judge & Gate',
      judge_name: '6. Judge & Gate',
      pipeline_path: null,
      rules_path: null,
      base_sha: baseSha,
      head_sha: headSha,
      merge_base_sha: ws.mergeBaseSha,
      review_tree_sha: ws.reviewTreeSha,
      rules_sha256: 'a'.repeat(64),
      context_sha256: 'b'.repeat(64),
      merged_rules: '',
      changed_paths: ['a.txt'],
      target_only_paths: [],
      prior_findings: [],
      existing_comment_rounds: 0,
      change_profile_summary: '',
      commit_timeline_summary: '',
      nearby_docs_summary: '',
      concurrency: 1,
      timeout_ms: 10_000,
      stages: [],
      stage_progress: [{ id: 's1', name: 'Stage 1', status: 'running' }],
      check_run_ids: {},
      check_run_urls: {},
      completed_stages: [],
      lane_records: [],
      errors: [],
      pre_adjudications: {},
      pre_judge_usages: [],
      fail_fast_stopped_stage: null,
    }
    await mkdir(sessionDir, { recursive: true })
    await writeFile(sessionFile, JSON.stringify(fakeState, null, 2), 'utf8')

    // 1. Delete work_root to simulate Attempt 1 cleanup before "Re-run failed jobs"
    await rm(workRoot, { recursive: true, force: true })
    const rec = await ensureSessionCheckout(fakeState, sessionFile)
    assert.equal(rec.recovered, true)
    await access(fakeState.checkout_dir)
    assert.equal((await readFile(join(fakeState.checkout_dir, 'a.txt'), 'utf8')).trim(), 'head')

    // 2. Cancelled report immediately cleans work_root and returns conclusion='cancelled'
    const cancelRes = await runPrReportSession({ sessionId, stateDir, cancelled: true })
    assert.equal(cancelRes.conclusion, 'cancelled')
    await assert.rejects(() => access(workRoot))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Scheme A single-card Feishu: Report patches Card 1 in place (fallback on patch error) & supersedeOpenSessionsForPr greys out zombie cards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devil-single-card-'))
  const stateDir = join(dir, 'state')
  const logFile = join(dir, 'lark-calls.jsonl')
  const fakeLark = join(dir, 'fake-lark.mjs')
  await writeFile(
    fakeLark,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
if (args.includes('om_fail_patch') && args.includes('patch')) {
  process.stdout.write(JSON.stringify({ ok: false, error: { message: 'message_not_found' } }))
  process.exit(0)
}
process.stdout.write(JSON.stringify({ ok: true, data: { message_id: 'om_fallback_new' } }))
`,
    'utf8',
  )
  await chmod(fakeLark, 0o755)

  const makeSession = async (id: string, opts: { prNumber: number; messageId?: string; finalized?: boolean; workRoot?: string }) => {
    const sessionDir = join(stateDir, 'sessions', id)
    const workRoot = opts.workRoot ?? join(dir, `work-${id}`)
    await mkdir(sessionDir, { recursive: true })
    await mkdir(workRoot, { recursive: true })
    const st: StagedSessionState = {
      schema_version: 1,
      session_id: id,
      created_at: new Date().toISOString(),
      started_ms: Date.now(),
      state_dir: stateDir,
      session_dir: sessionDir,
      output_dir: join(sessionDir, 'output'),
      work_root: workRoot,
      evidence_dir: join(sessionDir, 'output', 'evidence'),
      bare_repo_path: dir,
      checkout_dir: join(workRoot, 'checkout'),
      repo: 'owner/demo',
      pr: {
        repo: 'owner/demo',
        number: opts.prNumber,
        title: 'test',
        body: '',
        author: 'tester',
        url: `https://github.com/owner/demo/pull/${opts.prNumber}`,
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat',
        baseSha: '1111111111111111111111111111111111111111',
        headSha: '2222222222222222222222222222222222222222',
        changedFiles: 1,
      },
      mode: 'nightmare',
      channel: 'agy-gemini',
      resolution: {
        channel: 'agy-gemini',
        tier: 1,
        backend: 'agy',
        label: 'test',
        prosecutorEffort: 'high',
        judgeEffort: 'high',
      },
      quota_reason: 'ok',
      merge_policy: { auto: false, method: 'squash', deleteBranch: true },
      auth_mode: 'gh-cli',
      publish_status: false,
      require_github_app: false,
      auto_merge_flag: false,
      trigger_label: 'test',
      gate_context: 'devil-ci / 6. Judge & Gate',
      active_judge_context: 'devil-ci / 6. Judge & Gate',
      judge_name: '6. Judge & Gate',
      pipeline_path: null,
      rules_path: null,
      base_sha: '1111111111111111111111111111111111111111',
      head_sha: '2222222222222222222222222222222222222222',
      merge_base_sha: '1111111111111111111111111111111111111111',
      review_tree_sha: '3333333333333333333333333333333333333333',
      rules_sha256: 'a'.repeat(64),
      context_sha256: 'b'.repeat(64),
      merged_rules: '',
      changed_paths: ['a.txt'],
      target_only_paths: [],
      prior_findings: [],
      existing_comment_rounds: 0,
      change_profile_summary: '',
      commit_timeline_summary: '',
      nearby_docs_summary: '',
      concurrency: 1,
      timeout_ms: 10_000,
      stages: [],
      stage_progress: [{ id: 's1', name: '1. Delivery', status: 'pending' }],
      check_run_ids: {},
      check_run_urls: {},
      feishu_target: { chatId: 'oc_test' },
      feishu_message_id: opts.messageId,
      feishu_finalized: opts.finalized,
      completed_stages: [],
      lane_records: [],
      errors: [],
      pre_adjudications: {},
      pre_judge_usages: [],
      fail_fast_stopped_stage: null,
    }
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify(st, null, 2), 'utf8')
    return { sessionDir, workRoot }
  }

  try {
    // 1. Report patches existing Card 1 in place (no duplicate send)
    await makeSession('run-single-1', { prNumber: 7, messageId: 'om_live_card', finalized: false })
    const r1 = await runPrReportSession({
      sessionId: 'run-single-1',
      stateDir,
      githubCiResult: 'failure',
      larkBinary: fakeLark,
    })
    assert.equal(r1.conclusion, 'base_ci_failed')
    assert.equal(r1.feishuDeliveryMode, 'patched')
    const saved1 = JSON.parse(await readFile(join(stateDir, 'sessions', 'run-single-1', 'session.json'), 'utf8')) as StagedSessionState
    assert.equal(saved1.feishu_finalized, true)

    // 2. If patch fails, gracefully fall back to sendFeishuCard
    await makeSession('run-fallback-1', { prNumber: 8, messageId: 'om_fail_patch', finalized: false })
    const r2 = await runPrReportSession({
      sessionId: 'run-fallback-1',
      stateDir,
      githubCiResult: 'failure',
      larkBinary: fakeLark,
    })
    assert.equal(r2.feishuDeliveryMode, 'sent')

    // 3. supersedeOpenSessionsForPr greys out zombie card for same PR, ignores finalized & other PRs, cleans work_root
    const zombie = await makeSession('run-zombie-1', { prNumber: 9, messageId: 'om_zombie_card', finalized: false })
    const otherPr = await makeSession('run-other-pr', { prNumber: 10, messageId: 'om_other_pr', finalized: false })
    const alreadyDone = await makeSession('run-done-1', { prNumber: 9, messageId: 'om_done_card', finalized: true })
    const superseded = await supersedeOpenSessionsForPr({
      stateDir,
      repo: 'owner/demo',
      prNumber: 9,
      currentSessionId: 'run-new-9',
      larkBinary: fakeLark,
    })
    assert.deepEqual(superseded, ['run-zombie-1'])
    await assert.rejects(() => access(zombie.workRoot))
    await access(otherPr.workRoot)
    await access(alreadyDone.workRoot)
    const zombieSaved = JSON.parse(await readFile(join(zombie.sessionDir, 'session.json'), 'utf8')) as StagedSessionState
    assert.equal(zombieSaved.feishu_finalized, true)
    assert.equal(zombieSaved.stage_progress[0]?.status, 'skipped')

    const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as string[])
    // Call 0: patch om_live_card (no send!)
    assert.ok(calls[0]!.includes('patch') && calls[0]!.includes('om_live_card'))
    // Call 1 + 2: patch om_fail_patch fails -> fallback +messages-send
    assert.ok(calls[1]!.includes('patch') && calls[1]!.includes('om_fail_patch'))
    assert.ok(calls[2]!.includes('+messages-send'))
    // Call 3: patch om_zombie_card to grey Cancelled (Superseded)
    assert.ok(calls[3]!.includes('patch') && calls[3]!.includes('om_zombie_card'))
    assert.match(calls[3]!.join(' '), /Cancelled \(Superseded\)/)
    assert.equal(calls.length, 4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
