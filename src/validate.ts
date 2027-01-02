import type {
  DevilMode,
  Finding,
  FindingPriority,
  JudgeAdjudication,
  JudgeReport,
  PriorFinding,
  PriorResolution,
  ProsecutorReport,
  ResolvedFindingDecision,
  ReviewLane,
  ReviewTaskShard,
} from './types.ts'

const VALID_PRIOR_STATUS = new Set(['resolved', 'reopened', 'regression', 'not_applicable'])
const VALID_PROSECUTOR_DECISIONS = new Set(['pass', 'changes_requested', 'needs_review'])
const VALID_JUDGE_VERDICTS = new Set(['block', 'dismiss', 'insufficient'])

const PROSECUTOR_ROOT_KEYS = new Set([
  'schema_version',
  'lane',
  'shard_index',
  'rules_sha256',
  'context_sha256',
  'reviewed_paths',
  'decision',
  'summary',
  'findings',
  'prior_resolutions',
])

const FINDING_KEYS = new Set([
  'id',
  'path',
  'line',
  'priority',
  'category',
  'title',
  'trigger',
  'impact',
  'evidence',
  'required_fix',
  'missing_test',
])

const PRIOR_RESOLUTION_KEYS = new Set(['prior_id', 'status', 'evidence'])

const JUDGE_ROOT_KEYS = new Set([
  'schema_version',
  'rules_sha256',
  'context_sha256',
  'adjudications',
  'summary',
])

const ADJUDICATION_KEYS = new Set([
  'finding_id',
  'verdict',
  'confidence',
  'final_priority',
  'reason',
  'counter_evidence',
])

export type ValidationStatusCode = 400 | 409 | 422

export type ValidationIssue = {
  statusCode: ValidationStatusCode
  code: string
  field?: string
  message: string
}

function normalizePath(p: string): string {
  return p.trim().replace(/^\.\//, '').replace(/\\/g, '/')
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({
        statusCode: 422,
        code: 'unknown_field',
        field: prefix ? `${prefix}.${key}` : key,
        message: `${prefix || 'root'} 包含未在 Schema 中声明的多余字段 "${key}"（请删除）`,
      })
    }
  }
}

function readNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  label: string,
  issues: ValidationIssue[],
): string | null {
  const val = record[key]
  if (typeof val !== 'string' || !val.trim()) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: `${label}.${key}`,
      message: `${label}.${key} 必须是非空字符串`,
    })
    return null
  }
  return val
}

function readPriority(
  record: Record<string, unknown>,
  key: string,
  label: string,
  issues: ValidationIssue[],
): FindingPriority | null {
  const val = record[key]
  if (val !== 0 && val !== 1 && val !== 2 && val !== 3) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: `${label}.${key}`,
      message: `${label}.${key} 必须是 0..3 的整数`,
    })
    return null
  }
  return val
}

/**
 * Collects ALL schema, fingerprint, coverage, and prior-debt errors in a single pass
 * so an agent calling `submit_report` can fix every issue in one self-correction turn.
 */
export function collectProsecutorReportErrors(
  raw: unknown,
  expected: {
    shard: ReviewTaskShard
    rulesSha256: string
    contextSha256: string
  },
): { report?: ProsecutorReport; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'prosecutor_report',
      message: 'prosecutor_report 必须是 JSON 对象',
    })
    return { issues }
  }

  const obj = raw as Record<string, unknown>
  checkUnknownKeys(obj, PROSECUTOR_ROOT_KEYS, '', issues)

  if (obj.schema_version !== 1) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'schema_version',
      message: `schema_version 必须为 1（当前: ${String(obj.schema_version)}）`,
    })
  }

  const lane = readNonEmptyString(obj, 'lane', 'prosecutor_report', issues) as ReviewLane | null
  if (lane !== null && lane !== expected.shard.lane) {
    issues.push({
      statusCode: 409,
      code: 'schema_invalid',
      field: 'lane',
      message: `lane 不匹配，期望 "${expected.shard.lane}"，实际 "${lane}"`,
    })
  }

  const shardIdx = obj.shard_index
  if (typeof shardIdx !== 'number' || !Number.isInteger(shardIdx)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'shard_index',
      message: `shard_index 必须是整数，期望 ${expected.shard.shardIndex}`,
    })
  } else if (shardIdx !== expected.shard.shardIndex) {
    issues.push({
      statusCode: 409,
      code: 'schema_invalid',
      field: 'shard_index',
      message: `shard_index 不匹配，期望 ${expected.shard.shardIndex}，实际 ${shardIdx}`,
    })
  }

  const rulesSha = readNonEmptyString(obj, 'rules_sha256', 'prosecutor_report', issues)
  if (rulesSha !== null && rulesSha !== expected.rulesSha256) {
    issues.push({
      statusCode: 409,
      code: 'fingerprint_mismatch',
      field: 'rules_sha256',
      message: `rules_sha256 不一致（期望 ${expected.rulesSha256}，实际 ${rulesSha}）`,
    })
  }

  const contextSha = readNonEmptyString(obj, 'context_sha256', 'prosecutor_report', issues)
  if (contextSha !== null && contextSha !== expected.contextSha256) {
    issues.push({
      statusCode: 409,
      code: 'fingerprint_mismatch',
      field: 'context_sha256',
      message: `context_sha256 不一致（期望 ${expected.contextSha256}，实际 ${contextSha}）`,
    })
  }

  const decision = readNonEmptyString(obj, 'decision', 'prosecutor_report', issues)
  if (decision !== null && !VALID_PROSECUTOR_DECISIONS.has(decision)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'decision',
      message: `decision 无效 (${decision})，必须是 pass | changes_requested | needs_review`,
    })
  }

  const summary = readNonEmptyString(obj, 'summary', 'prosecutor_report', issues)

  let reviewedPaths: string[] = []
  if (!Array.isArray(obj.reviewed_paths) || !obj.reviewed_paths.every((item) => typeof item === 'string')) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'reviewed_paths',
      message: 'reviewed_paths 必须是字符串数组',
    })
  } else {
    reviewedPaths = [...new Set(obj.reviewed_paths.map(normalizePath).filter(Boolean))]
    const reviewedSet = new Set(reviewedPaths)
    // HARD GATE: 100% assigned path coverage (no lazy sampling allowed).
    const missingPaths = expected.shard.assignedPaths.filter((p) => !reviewedSet.has(normalizePath(p)))
    if (missingPaths.length > 0) {
      issues.push({
        statusCode: 409,
        code: 'incomplete_coverage',
        field: 'reviewed_paths',
        message: `${expected.shard.lane}#${expected.shard.shardIndex} 漏审 ${missingPaths.length} 个文件: ${missingPaths.slice(0, 12).join(', ')}`,
      })
    }
  }

  const findings: Finding[] = []
  if (!Array.isArray(obj.findings)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'findings',
      message: 'findings 必须是数组',
    })
  } else {
    const seenFindingIds = new Set<string>()
    for (let idx = 0; idx < obj.findings.length; idx += 1) {
      const entry = obj.findings[idx]
      const label = `findings[${idx}]`
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: label,
          message: `${label} 必须是 JSON 对象`,
        })
        continue
      }
      const f = entry as Record<string, unknown>
      checkUnknownKeys(f, FINDING_KEYS, label, issues)
      const id = readNonEmptyString(f, 'id', label, issues)
      if (id !== null) {
        if (seenFindingIds.has(id)) {
          issues.push({
            statusCode: 409,
            code: 'schema_invalid',
            field: `${label}.id`,
            message: `findings id 重复 (${id})`,
          })
        }
        seenFindingIds.add(id)
      }
      const pathStr = readNonEmptyString(f, 'path', label, issues)
      const line = f.line
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.line`,
          message: `${label}.line 必须是 >= 1 的整数`,
        })
      }
      const priority = readPriority(f, 'priority', label, issues)
      const category = readNonEmptyString(f, 'category', label, issues)
      const title = readNonEmptyString(f, 'title', label, issues)
      const trigger = readNonEmptyString(f, 'trigger', label, issues)
      const impact = readNonEmptyString(f, 'impact', label, issues)
      const evidence = readNonEmptyString(f, 'evidence', label, issues)
      const requiredFix = readNonEmptyString(f, 'required_fix', label, issues)
      const missingTest = f.missing_test
      if (missingTest !== null && typeof missingTest !== 'string') {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.missing_test`,
          message: `${label}.missing_test 必须是 string 或 null`,
        })
      }
      if (
        id !== null && pathStr !== null && typeof line === 'number' && Number.isInteger(line) && line >= 1
        && priority !== null && category !== null && title !== null && trigger !== null
        && impact !== null && evidence !== null && requiredFix !== null
        && (missingTest === null || typeof missingTest === 'string')
      ) {
        findings.push({
          id,
          path: normalizePath(pathStr),
          line,
          priority,
          category,
          title,
          trigger,
          impact,
          evidence,
          required_fix: requiredFix,
          missing_test: missingTest,
        })
      }
    }
  }

  const priorResolutions: PriorResolution[] = []
  if (!Array.isArray(obj.prior_resolutions)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'prior_resolutions',
      message: 'prior_resolutions 必须是数组',
    })
  } else {
    for (let idx = 0; idx < obj.prior_resolutions.length; idx += 1) {
      const entry = obj.prior_resolutions[idx]
      const label = `prior_resolutions[${idx}]`
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: label,
          message: `${label} 必须是 JSON 对象`,
        })
        continue
      }
      const r = entry as Record<string, unknown>
      checkUnknownKeys(r, PRIOR_RESOLUTION_KEYS, label, issues)
      const priorId = readNonEmptyString(r, 'prior_id', label, issues)
      const status = readNonEmptyString(r, 'status', label, issues)
      if (status !== null && !VALID_PRIOR_STATUS.has(status)) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.status`,
          message: `${label}.status 无效 (${status})`,
        })
      }
      const evidence = readNonEmptyString(r, 'evidence', label, issues)
      if (priorId !== null && status !== null && VALID_PRIOR_STATUS.has(status) && evidence !== null) {
        priorResolutions.push({
          prior_id: priorId,
          status: status as PriorResolution['status'],
          evidence,
        })
      }
    }

    // HARD GATE: Cross-round debt enforcement.
    const resolutionById = new Map(priorResolutions.map((r) => [r.prior_id, r]))
    const missingPriors = expected.shard.priorFindings
      .map((p) => p.id)
      .filter((id) => !resolutionById.has(id))
    if (missingPriors.length > 0) {
      issues.push({
        statusCode: 409,
        code: 'missing_prior_resolutions',
        field: 'prior_resolutions',
        message: `未核验上一轮遗留项: ${missingPriors.join(', ')}`,
      })
    }

    for (const prior of expected.shard.priorFindings) {
      const resolution = resolutionById.get(prior.id)
      if (!resolution) continue
      if (resolution.status === 'reopened' || resolution.status === 'regression') {
        const stillReported = findings.some((f) => f.id === prior.id || f.title.includes(prior.id) || f.evidence.includes(prior.id))
        if (!stillReported) {
          findings.push({
            id: prior.id,
            path: prior.path,
            line: prior.line,
            priority: resolution.status === 'regression' ? 0 : prior.priority,
            category: 'prior-debt',
            title: `[${resolution.status.toUpperCase()}] ${prior.title}`,
            trigger: prior.trigger,
            impact: prior.impact,
            evidence: resolution.evidence,
            required_fix: '上一轮阻断项尚未修复或引发回归，必须彻底修复并补充回归测试。',
            missing_test: null,
          })
        }
      }
    }
  }

  if (decision === 'changes_requested' && findings.length === 0) {
    issues.push({
      statusCode: 422,
      code: 'schema_invalid',
      field: 'decision',
      message: 'decision 为 changes_requested 时 findings 不能为空（若无缺陷请设为 pass）',
    })
  }

  if (issues.length > 0) {
    return { issues }
  }

  return {
    issues: [],
    report: {
      schema_version: 1,
      lane: lane!,
      shard_index: expected.shard.shardIndex,
      rules_sha256: rulesSha!,
      context_sha256: contextSha!,
      reviewed_paths: reviewedPaths,
      decision: decision as ProsecutorReport['decision'],
      summary: summary!,
      findings,
      prior_resolutions: priorResolutions,
    },
  }
}

export function validateProsecutorReport(
  raw: unknown,
  expected: {
    shard: ReviewTaskShard
    rulesSha256: string
    contextSha256: string
  },
): ProsecutorReport {
  const { report, issues } = collectProsecutorReportErrors(raw, expected)
  if (!report || issues.length > 0) {
    const first = issues[0]!
    const restCount = issues.length - 1
    const suffix = restCount > 0 ? `（另有 ${restCount} 项校验错误）` : ''
    throw new Error(`${first.code}: ${first.message}${suffix}`)
  }
  return report
}

/**
 * Collects ALL judge report errors in a single pass.
 */
export function collectJudgeReportErrors(
  raw: unknown,
  expected: {
    rulesSha256: string
    contextSha256: string
    candidateIds: readonly string[]
    enforceDismissCounterEvidence?: boolean
  },
): { report?: JudgeReport; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'judge_report',
      message: 'judge_report 必须是 JSON 对象',
    })
    return { issues }
  }

  const obj = raw as Record<string, unknown>
  checkUnknownKeys(obj, JUDGE_ROOT_KEYS, '', issues)

  if (obj.schema_version !== 1) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'schema_version',
      message: 'judge schema_version 必须为 1',
    })
  }

  const rulesSha = readNonEmptyString(obj, 'rules_sha256', 'judge_report', issues)
  if (rulesSha !== null && rulesSha !== expected.rulesSha256) {
    issues.push({
      statusCode: 409,
      code: 'fingerprint_mismatch',
      field: 'rules_sha256',
      message: `judge rules_sha256 不一致（期望 ${expected.rulesSha256}，实际 ${rulesSha}）`,
    })
  }

  const contextSha = readNonEmptyString(obj, 'context_sha256', 'judge_report', issues)
  if (contextSha !== null && contextSha !== expected.contextSha256) {
    issues.push({
      statusCode: 409,
      code: 'fingerprint_mismatch',
      field: 'context_sha256',
      message: `judge context_sha256 不一致（期望 ${expected.contextSha256}，实际 ${contextSha}）`,
    })
  }

  const summary = readNonEmptyString(obj, 'summary', 'judge_report', issues)

  const adjudications: JudgeAdjudication[] = []
  if (!Array.isArray(obj.adjudications)) {
    issues.push({
      statusCode: 400,
      code: 'schema_invalid',
      field: 'adjudications',
      message: 'adjudications 必须是数组',
    })
  } else {
    const seen = new Set<string>()
    for (let idx = 0; idx < obj.adjudications.length; idx += 1) {
      const entry = obj.adjudications[idx]
      const label = `adjudications[${idx}]`
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: label,
          message: `${label} 必须是 JSON 对象`,
        })
        continue
      }
      const a = entry as Record<string, unknown>
      checkUnknownKeys(a, ADJUDICATION_KEYS, label, issues)
      const findingId = readNonEmptyString(a, 'finding_id', label, issues)
      if (findingId !== null) {
        if (seen.has(findingId)) {
          issues.push({
            statusCode: 409,
            code: 'schema_invalid',
            field: `${label}.finding_id`,
            message: `adjudications 重复裁决 ${findingId}`,
          })
        }
        seen.add(findingId)
      }
      const verdict = readNonEmptyString(a, 'verdict', label, issues)
      if (verdict !== null && !VALID_JUDGE_VERDICTS.has(verdict)) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.verdict`,
          message: `${label}.verdict 无效 (${verdict})，必须是 block | dismiss | insufficient`,
        })
      }
      const confidence = a.confidence
      if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.confidence`,
          message: `${label}.confidence 必须是 0..1 的数字`,
        })
      }
      const finalPriority = readPriority(a, 'final_priority', label, issues)
      const reason = readNonEmptyString(a, 'reason', label, issues)
      const counter = a.counter_evidence
      if (counter !== null && typeof counter !== 'string') {
        issues.push({
          statusCode: 400,
          code: 'schema_invalid',
          field: `${label}.counter_evidence`,
          message: `${label}.counter_evidence 必须是 string 或 null`,
        })
      } else if (
        expected.enforceDismissCounterEvidence
        && verdict === 'dismiss'
        && finalPriority !== null
        && finalPriority <= 1
        && (!counter || counter.trim().length < 8)
      ) {
        issues.push({
          statusCode: 422,
          code: 'dismiss_missing_counter_evidence',
          field: `${label}.counter_evidence`,
          message: `${label} 试图驳回 P${finalPriority} 但 counter_evidence 为空或不足 8 字符，请提供具体源码文件与行号反证`,
        })
      }
      if (
        findingId !== null && verdict !== null && VALID_JUDGE_VERDICTS.has(verdict)
        && typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
        && finalPriority !== null && reason !== null
        && (counter === null || typeof counter === 'string')
      ) {
        adjudications.push({
          finding_id: findingId,
          verdict: verdict as JudgeAdjudication['verdict'],
          confidence,
          final_priority: finalPriority,
          reason,
          counter_evidence: counter,
        })
      }
    }

    const missingIds = expected.candidateIds.filter((id) => !seen.has(id))
    if (missingIds.length > 0) {
      issues.push({
        statusCode: 409,
        code: 'incomplete_adjudication',
        field: 'adjudications',
        message: `法官漏判候选 finding: ${missingIds.join(', ')}`,
      })
    }
  }

  if (issues.length > 0) {
    return { issues }
  }

  return {
    issues: [],
    report: {
      schema_version: 1,
      rules_sha256: rulesSha!,
      context_sha256: contextSha!,
      summary: summary!,
      adjudications,
    },
  }
}

export function validateJudgeReport(
  raw: unknown,
  expected: {
    rulesSha256: string
    contextSha256: string
    candidateIds: readonly string[]
  },
): JudgeReport {
  const { report, issues } = collectJudgeReportErrors(raw, expected)
  if (!report || issues.length > 0) {
    const first = issues[0]!
    const restCount = issues.length - 1
    const suffix = restCount > 0 ? `（另有 ${restCount} 项校验错误）` : ''
    throw new Error(`${first.code}: ${first.message}${suffix}`)
  }
  return report
}

/**
 * Fail-closed adjudication rule ("疑罪从阻"):
 * - P0/P1: blocked unless judge explicitly dismisses WITH concrete counter_evidence.
 *          `insufficient` or missing judge adjudication STILL BLOCKS.
 * - P2: in `nightmare` mode, blocks when judge confirms with confidence >= 0.75 or when judge failed.
 *       in `strict` mode, advisory only.
 * - P3: advisory only.
 */
export function evaluateFindingDecision(
  candidate: { lane: ReviewLane; finding: Finding },
  adjudication: JudgeAdjudication | null,
  mode: DevilMode,
): ResolvedFindingDecision {
  const { lane, finding } = candidate
  const effectivePriority: FindingPriority = adjudication
    ? Math.min(finding.priority, adjudication.final_priority) as FindingPriority
    : finding.priority

  if (finding.priority === 3) {
    return {
      finding,
      lane,
      adjudication,
      blocking: false,
      blockReason: 'P3 建议项，不阻断',
    }
  }

  if (!adjudication) {
    const failClosedBlock = finding.priority <= 1 || (mode === 'nightmare' && finding.priority === 2)
    return {
      finding,
      lane,
      adjudication: null,
      blocking: failClosedBlock,
      blockReason: failClosedBlock ? '二审缺失/失败，按疑罪从阻原则默认阻断' : 'P2 建议项',
    }
  }

  if (adjudication.verdict === 'dismiss') {
    const hasCounterEvidence = Boolean(adjudication.counter_evidence && adjudication.counter_evidence.trim().length >= 8)
    if (hasCounterEvidence) {
      return {
        finding,
        lane,
        adjudication,
        blocking: false,
        blockReason: '法官已提供源码反证并驳回',
      }
    }
    // Refusal to dismiss P0/P1 without concrete counter-evidence!
    if (effectivePriority <= 1) {
      return {
        finding,
        lane,
        adjudication,
        blocking: true,
        blockReason: '法官尝试驳回 P0/P1 但未提供具体源码反证，强制维持阻断',
      }
    }
    return {
      finding,
      lane,
      adjudication,
      blocking: false,
      blockReason: '法官驳回 P2',
    }
  }

  if (adjudication.verdict === 'insufficient') {
    if (effectivePriority <= 1) {
      return {
        finding,
        lane,
        adjudication,
        blocking: true,
        blockReason: 'P0/P1 二审材料不足（insufficient），按疑罪从阻原则阻断',
      }
    }
    return {
      finding,
      lane,
      adjudication,
      blocking: false,
      blockReason: 'P2 二审材料不足，降为建议项',
    }
  }

  // verdict === 'block'
  if (effectivePriority <= 1) {
    const blocking = adjudication.confidence >= 0.5
    return {
      finding,
      lane,
      adjudication,
      blocking,
      blockReason: blocking ? `法官实锤阻断 P${effectivePriority}（置信度 ${(adjudication.confidence * 100).toFixed(0)}%）` : '低置信度 P0/P1，降为建议',
    }
  }

  if (effectivePriority === 2) {
    const blocking = mode === 'nightmare' && adjudication.confidence >= 0.75
    return {
      finding,
      lane,
      adjudication,
      blocking,
      blockReason: blocking
        ? `Nightmare 模式高置信度 P2 阻断（置信度 ${(adjudication.confidence * 100).toFixed(0)}%）`
        : 'P2 建议项（不阻断）',
    }
  }

  return {
    finding,
    lane,
    adjudication,
    blocking: false,
    blockReason: '法官降级为 P3 建议项',
  }
}

export function isCandidateForJudge(finding: Finding, mode: DevilMode): boolean {
  if (finding.priority <= 1) return true
  if (finding.priority === 2 && mode === 'nightmare') return true
  return false
}

export function toPriorFindings(blocking: readonly ResolvedFindingDecision[]): PriorFinding[] {
  return blocking.map((item) => ({
    id: item.finding.id,
    lane: item.lane,
    path: item.finding.path,
    line: item.finding.line,
    priority: item.adjudication ? item.adjudication.final_priority : item.finding.priority,
    title: item.finding.title,
    trigger: item.finding.trigger,
    impact: item.finding.impact,
    evidence: item.finding.evidence,
  }))
}
