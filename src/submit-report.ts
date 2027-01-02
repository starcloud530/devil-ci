import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { defaultStateDir } from './quota.ts'
import type { ReviewTaskShard } from './types.ts'
import {
  collectJudgeReportErrors,
  collectProsecutorReportErrors,
  type ValidationIssue,
  type ValidationStatusCode,
} from './validate.ts'

export const DEFAULT_MAX_SUBMIT_ATTEMPTS = 5
const TICKET_ID_RE = /^[A-Za-z0-9_-]{8,96}$/

export type SubmitExpectedSpec =
  | {
      kind: 'prosecutor'
      shard: ReviewTaskShard
      rulesSha256: string
      contextSha256: string
    }
  | {
      kind: 'judge'
      rulesSha256: string
      contextSha256: string
      candidateIds: string[]
    }

export type SubmitAttemptRecord = {
  attempt: number
  timestamp: string
  status_code: 200 | ValidationStatusCode
  codes: string[]
  errors: ValidationIssue[]
}

export type SubmitTicket = {
  schema_version: 1
  ticket_id: string
  label: string
  output_json_path: string
  error_json_path: string
  max_attempts: number
  attempts: number
  accepted: boolean
  created_at: string
  expected: SubmitExpectedSpec
  history: SubmitAttemptRecord[]
  prior_sessions?: Array<{
    session: number
    reason: string
    history: SubmitAttemptRecord[]
  }>
}

export type SubmitErrorArtifact = {
  schema_version: 1
  ticket_id: string
  label: string
  attempts: number
  max_attempts: number
  exhausted: boolean
  last_status_code: number
  summary: string
  history: SubmitAttemptRecord[]
}

export type SubmitReportResponse = {
  ok: boolean
  status: 200 | 400 | 404 | 409 | 422
  code: string
  attempt: number
  max_attempts: number
  remaining_attempts: number
  aggregated_error_count: number
  errors: ValidationIssue[]
  message: string
}

export function resolveTicketDir(overrideDir?: string): string {
  if (overrideDir?.trim()) return resolve(overrideDir)
  if (process.env.DEVIL_CI_TICKET_DIR?.trim()) return resolve(process.env.DEVIL_CI_TICKET_DIR.trim())
  return join(defaultStateDir(), 'tickets')
}

function ticketPathFor(ticketId: string, ticketDir?: string): string {
  if (!TICKET_ID_RE.test(ticketId)) {
    throw new Error(`invalid_ticket_id: ${ticketId}`)
  }
  return join(resolveTicketDir(ticketDir), `${ticketId}.json`)
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const abs = resolve(filePath)
  await mkdir(dirname(abs), { recursive: true, mode: 0o700 })
  const tmp = `${abs}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, abs)
}

function aggregateStatusCode(issues: readonly ValidationIssue[]): ValidationStatusCode {
  if (issues.some((i) => i.statusCode === 409)) return 409
  if (issues.some((i) => i.statusCode === 422)) return 422
  return 400
}

export function buildAttemptSummary(history: readonly SubmitAttemptRecord[]): string {
  if (history.length === 0) return '模型未调用 submit_report 提交任何报告'
  const failed = history.filter((h) => h.status_code !== 200)
  if (failed.length === 0) return '校验通过'
  const parts = failed.map((rec) => {
    const codes = [...new Set(rec.codes)].slice(0, 4).join('+')
    const firstMsg = rec.errors[0]?.message ?? ''
    const extra = rec.errors.length > 1 ? ` 等 ${rec.errors.length} 项错误` : ''
    return `#${rec.attempt}[HTTP ${rec.status_code} ${codes}: ${firstMsg.slice(0, 140)}${extra}]`
  })
  return parts.join(' ; ')
}

export async function createSubmitTicket(params: {
  label: string
  outputJsonPath: string
  expected: SubmitExpectedSpec
  maxAttempts?: number
  ticketDir?: string
}): Promise<SubmitTicket> {
  const safePrefix = params.label.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'step'
  const ticketId = `${safePrefix}_${randomBytes(10).toString('hex')}`
  const outAbs = resolve(params.outputJsonPath)
  const errAbs = `${outAbs}.error.json`
  const ticket: SubmitTicket = {
    schema_version: 1,
    ticket_id: ticketId,
    label: params.label,
    output_json_path: outAbs,
    error_json_path: errAbs,
    max_attempts: Math.max(1, params.maxAttempts ?? DEFAULT_MAX_SUBMIT_ATTEMPTS),
    attempts: 0,
    accepted: false,
    created_at: new Date().toISOString(),
    expected: params.expected,
    history: [],
  }
  await atomicWriteJson(ticketPathFor(ticketId, params.ticketDir), ticket)
  return ticket
}

export async function readSubmitTicket(ticketId: string, ticketDir?: string): Promise<SubmitTicket | null> {
  try {
    const raw = await readFile(ticketPathFor(ticketId, ticketDir), 'utf8')
    return JSON.parse(raw) as SubmitTicket
  } catch {
    return null
  }
}

export async function cleanupSubmitTicket(ticketId: string, ticketDir?: string): Promise<void> {
  try {
    await rm(ticketPathFor(ticketId, ticketDir), { force: true })
  } catch {
    // Non-fatal
  }
}

/**
 * Resets a ticket's per-session attempt counter when the outer 3-attempt retry pool
 * restarts a failed step in a fresh agent session, archiving prior attempt history.
 */
export async function resetSubmitTicketForRetry(
  ticketId: string,
  priorReason: string,
  ticketDir?: string,
): Promise<SubmitTicket | null> {
  const ticket = await readSubmitTicket(ticketId, ticketDir)
  if (!ticket || ticket.accepted) return ticket
  const priorSessions = ticket.prior_sessions ?? []
  priorSessions.push({
    session: priorSessions.length + 1,
    reason: priorReason.slice(0, 400),
    history: ticket.history,
  })
  ticket.prior_sessions = priorSessions
  ticket.attempts = 0
  ticket.history = []
  await atomicWriteJson(ticketPathFor(ticket.ticket_id, ticketDir), ticket)
  await rm(ticket.error_json_path, { force: true }).catch(() => {})
  return ticket
}

export async function handleSubmitReportCall(params: {
  ticketId: unknown
  report: unknown
  ticketDir?: string
}): Promise<SubmitReportResponse> {
  if (typeof params.ticketId !== 'string' || !TICKET_ID_RE.test(params.ticketId.trim())) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_ticket_id',
      attempt: 0,
      max_attempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
      remaining_attempts: 0,
      aggregated_error_count: 1,
      errors: [{
        statusCode: 400,
        code: 'invalid_ticket_id',
        field: 'ticket_id',
        message: 'ticket_id 缺失或格式非法，请原样传入提示词中提供的 submit_ticket_id。',
      }],
      message: 'HTTP 400 invalid_ticket_id: 缺少合法 ticket_id。',
    }
  }

  const ticketId = params.ticketId.trim()
  const ticket = await readSubmitTicket(ticketId, params.ticketDir)
  if (!ticket) {
    return {
      ok: false,
      status: 404,
      code: 'ticket_not_found',
      attempt: 0,
      max_attempts: DEFAULT_MAX_SUBMIT_ATTEMPTS,
      remaining_attempts: 0,
      aggregated_error_count: 1,
      errors: [{
        statusCode: 400,
        code: 'ticket_not_found',
        field: 'ticket_id',
        message: `未找到对应的审阅提交票据 (${ticketId})，请核对提示词中的 ticket_id。`,
      }],
      message: `HTTP 404 ticket_not_found: 未找到 ticket_id=${ticketId}。`,
    }
  }

  if (ticket.accepted) {
    return {
      ok: false,
      status: 409,
      code: 'already_submitted',
      attempt: ticket.attempts,
      max_attempts: ticket.max_attempts,
      remaining_attempts: 0,
      aggregated_error_count: 1,
      errors: [{
        statusCode: 409,
        code: 'already_submitted',
        message: '当前步骤报告已经校验通过并原子落盘，禁止重复提交；请立即结束当前步骤并回复 DONE。',
      }],
      message: 'HTTP 409 already_submitted: 报告已接收，请立即停止。',
    }
  }

  if (ticket.attempts >= ticket.max_attempts) {
    const summary = buildAttemptSummary(ticket.history)
    return {
      ok: false,
      status: 409,
      code: 'submit_attempts_exhausted',
      attempt: ticket.attempts,
      max_attempts: ticket.max_attempts,
      remaining_attempts: 0,
      aggregated_error_count: 1,
      errors: [{
        statusCode: 409,
        code: 'submit_attempts_exhausted',
        message: `已用尽最大重试次数 (${ticket.attempts}/${ticket.max_attempts})，步骤已按 Fail-Closed 终止。请立即停止调用。历史错误：${summary}`,
      }],
      message: `HTTP 409 submit_attempts_exhausted (${ticket.attempts}/${ticket.max_attempts}): 请立即停止。`,
    }
  }

  let reportObj: unknown = params.report
  if (typeof reportObj === 'string') {
    try {
      reportObj = JSON.parse(reportObj)
    } catch {
      // Fall through to validator which will report HTTP 400 schema_invalid.
    }
  }

  const nextAttempt = ticket.attempts + 1
  const validated = ticket.expected.kind === 'prosecutor'
    ? collectProsecutorReportErrors(reportObj, {
        shard: ticket.expected.shard,
        rulesSha256: ticket.expected.rulesSha256,
        contextSha256: ticket.expected.contextSha256,
      })
    : collectJudgeReportErrors(reportObj, {
        rulesSha256: ticket.expected.rulesSha256,
        contextSha256: ticket.expected.contextSha256,
        candidateIds: ticket.expected.candidateIds,
        enforceDismissCounterEvidence: true,
      })

  ticket.attempts = nextAttempt

  if (validated.issues.length > 0 || !validated.report) {
    const statusCode = aggregateStatusCode(validated.issues)
    const codes = [...new Set(validated.issues.map((i) => i.code))]
    ticket.history.push({
      attempt: nextAttempt,
      timestamp: new Date().toISOString(),
      status_code: statusCode,
      codes,
      errors: validated.issues,
    })
    const remaining = Math.max(0, ticket.max_attempts - nextAttempt)
    const exhausted = remaining === 0
    const errArtifact: SubmitErrorArtifact = {
      schema_version: 1,
      ticket_id: ticket.ticket_id,
      label: ticket.label,
      attempts: ticket.attempts,
      max_attempts: ticket.max_attempts,
      exhausted,
      last_status_code: statusCode,
      summary: buildAttemptSummary(ticket.history),
      history: ticket.history,
    }
    await Promise.all([
      atomicWriteJson(ticketPathFor(ticket.ticket_id, params.ticketDir), ticket),
      atomicWriteJson(ticket.error_json_path, errArtifact),
    ])

    const topCode = exhausted ? 'submit_attempts_exhausted' : (codes[0] ?? 'validation_failed')
    const message = exhausted
      ? `HTTP ${statusCode} submit_attempts_exhausted (${nextAttempt}/${ticket.max_attempts}): 本次聚合发现 ${validated.issues.length} 项错误且重试次数已用尽，步骤已按 Fail-Closed 终止，请立即停止调用。`
      : `HTTP ${statusCode} 校验未通过（第 ${nextAttempt}/${ticket.max_attempts} 次，剩余 ${remaining} 次）：本次共聚合 ${validated.issues.length} 项错误，请一次性修正下列全部错误后再次调用 submit_report。`

    return {
      ok: false,
      status: statusCode,
      code: topCode,
      attempt: nextAttempt,
      max_attempts: ticket.max_attempts,
      remaining_attempts: remaining,
      aggregated_error_count: validated.issues.length,
      errors: validated.issues,
      message,
    }
  }

  // Validated with 0 issues: atomically persist report JSON & mark ticket accepted.
  ticket.accepted = true
  ticket.history.push({
    attempt: nextAttempt,
    timestamp: new Date().toISOString(),
    status_code: 200,
    codes: ['accepted'],
    errors: [],
  })
  await atomicWriteJson(ticket.output_json_path, validated.report)
  await atomicWriteJson(ticketPathFor(ticket.ticket_id, params.ticketDir), ticket)
  await rm(ticket.error_json_path, { force: true }).catch(() => {})

  return {
    ok: true,
    status: 200,
    code: 'accepted',
    attempt: nextAttempt,
    max_attempts: ticket.max_attempts,
    remaining_attempts: Math.max(0, ticket.max_attempts - nextAttempt),
    aggregated_error_count: 0,
    errors: [],
    message: `HTTP 200 OK：报告已通过全部校验并原子落盘（第 ${nextAttempt}/${ticket.max_attempts} 次）。请立即停止调用工具并简短回复 "SUBMITTED"。`,
  }
}

export async function readAcceptedSubmission(outputJsonPath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(resolve(outputJsonPath), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export async function formatSubmissionFailureDiagnostics(
  errorJsonPath: string,
  label: string,
  fallbackReason: string,
): Promise<string> {
  try {
    const raw = await readFile(resolve(errorJsonPath), 'utf8')
    const errArt = JSON.parse(raw) as SubmitErrorArtifact
    const tag = errArt.exhausted ? 'submit_attempts_exhausted' : 'submit_validation_failed'
    return `${tag}: ${label} submit_report 连续失败 (${errArt.attempts}/${errArt.max_attempts}, HTTP ${errArt.last_status_code}) | ${errArt.summary}`
  } catch {
    return fallbackReason
  }
}
