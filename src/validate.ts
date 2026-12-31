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

const VALID_LANES = new Set<ReviewLane>(['correctness', 'test-audit', 'contract-fact', 'security-cost'])
const VALID_PRIOR_STATUS = new Set(['resolved', 'reopened', 'regression', 'not_applicable'])
const VALID_PROSECUTOR_DECISIONS = new Set(['pass', 'changes_requested', 'needs_review'])
const VALID_JUDGE_VERDICTS = new Set(['block', 'dismiss', 'insufficient'])

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`schema_invalid: ${label} 必须是 JSON 对象`)
  }
  return value as Record<string, unknown>
}

function reqString(record: Record<string, unknown>, key: string, label: string, allowEmpty = false): string {
  const val = record[key]
  if (typeof val !== 'string' || (!allowEmpty && !val.trim())) {
    throw new Error(`schema_invalid: ${label}.${key} 必须是非空字符串`)
  }
  return val
}

function reqPriority(record: Record<string, unknown>, key: string, label: string): FindingPriority {
  const val = record[key]
  if (val !== 0 && val !== 1 && val !== 2 && val !== 3) {
    throw new Error(`schema_invalid: ${label}.${key} 必须是 0..3 的整数`)
  }
  return val
}

function normalizePath(p: string): string {
  return p.trim().replace(/^\.\//, '').replace(/\\/g, '/')
}

export function validateProsecutorReport(
  raw: unknown,
  expected: {
    shard: ReviewTaskShard
    rulesSha256: string
    contextSha256: string
  },
): ProsecutorReport {
  const obj = asRecord(raw, 'prosecutor_report')
  if (obj.schema_version !== 1) {
    throw new Error('schema_invalid: schema_version 必须为 1')
  }
  const lane = reqString(obj, 'lane', 'prosecutor_report') as ReviewLane
  if (!VALID_LANES.has(lane) || lane !== expected.shard.lane) {
    throw new Error(`schema_invalid: lane 不匹配，期望 ${expected.shard.lane}，实际 ${String(obj.lane)}`)
  }
  if (typeof obj.shard_index !== 'number' || !Number.isInteger(obj.shard_index) || obj.shard_index !== expected.shard.shardIndex) {
    throw new Error(`schema_invalid: shard_index 不匹配，期望 ${expected.shard.shardIndex}`)
  }
  const rulesSha = reqString(obj, 'rules_sha256', 'prosecutor_report')
  if (rulesSha !== expected.rulesSha256) {
    throw new Error(`fingerprint_mismatch: rules_sha256 不一致（期望 ${expected.rulesSha256}，实际 ${rulesSha}）`)
  }
  const contextSha = reqString(obj, 'context_sha256', 'prosecutor_report')
  if (contextSha !== expected.contextSha256) {
    throw new Error(`fingerprint_mismatch: context_sha256 不一致（期望 ${expected.contextSha256}，实际 ${contextSha}）`)
  }
  const decision = reqString(obj, 'decision', 'prosecutor_report')
  if (!VALID_PROSECUTOR_DECISIONS.has(decision)) {
    throw new Error(`schema_invalid: decision 无效 (${decision})`)
  }
  const summary = reqString(obj, 'summary', 'prosecutor_report')

  if (!Array.isArray(obj.reviewed_paths) || !obj.reviewed_paths.every((item) => typeof item === 'string')) {
    throw new Error('schema_invalid: reviewed_paths 必须是字符串数组')
  }
  const reviewedPaths = [...new Set(obj.reviewed_paths.map(normalizePath).filter(Boolean))]
  const reviewedSet = new Set(reviewedPaths)

  // HARD GATE: 100% assigned path coverage (no lazy sampling allowed).
  const missingPaths = expected.shard.assignedPaths.filter((p) => !reviewedSet.has(normalizePath(p)))
  if (missingPaths.length > 0) {
    throw new Error(`incomplete_coverage: ${lane}#${expected.shard.shardIndex} 漏审 ${missingPaths.length} 个文件: ${missingPaths.slice(0, 8).join(', ')}`)
  }

  if (!Array.isArray(obj.findings)) {
    throw new Error('schema_invalid: findings 必须是数组')
  }
  const seenFindingIds = new Set<string>()
  const findings: Finding[] = obj.findings.map((entry, idx) => {
    const label = `findings[${idx}]`
    const f = asRecord(entry, label)
    const id = reqString(f, 'id', label)
    if (seenFindingIds.has(id)) {
      throw new Error(`schema_invalid: findings id 重复 (${id})`)
    }
    seenFindingIds.add(id)
    const line = f.line
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
      throw new Error(`schema_invalid: ${label}.line 必须是 >= 1 的整数`)
    }
    const missingTest = f.missing_test
    if (missingTest !== null && typeof missingTest !== 'string') {
      throw new Error(`schema_invalid: ${label}.missing_test 必须是 string 或 null`)
    }
    return {
      id,
      path: normalizePath(reqString(f, 'path', label)),
      line,
      priority: reqPriority(f, 'priority', label),
      category: reqString(f, 'category', label),
      title: reqString(f, 'title', label),
      trigger: reqString(f, 'trigger', label),
      impact: reqString(f, 'impact', label),
      evidence: reqString(f, 'evidence', label),
      required_fix: reqString(f, 'required_fix', label),
      missing_test: missingTest,
    }
  })

  if (!Array.isArray(obj.prior_resolutions)) {
    throw new Error('schema_invalid: prior_resolutions 必须是数组')
  }
  const priorResolutions: PriorResolution[] = obj.prior_resolutions.map((entry, idx) => {
    const label = `prior_resolutions[${idx}]`
    const r = asRecord(entry, label)
    const status = reqString(r, 'status', label)
    if (!VALID_PRIOR_STATUS.has(status)) {
      throw new Error(`schema_invalid: ${label}.status 无效 (${status})`)
    }
    return {
      prior_id: reqString(r, 'prior_id', label),
      status: status as PriorResolution['status'],
      evidence: reqString(r, 'evidence', label),
    }
  })

  // HARD GATE: Cross-round debt enforcement. Every assigned prior finding must be resolved/reopened explicitly.
  const resolutionById = new Map(priorResolutions.map((r) => [r.prior_id, r]))
  const missingPriors = expected.shard.priorFindings
    .map((p) => p.id)
    .filter((id) => !resolutionById.has(id))
  if (missingPriors.length > 0) {
    throw new Error(`missing_prior_resolutions: 未核验上一轮遗留项: ${missingPriors.join(', ')}`)
  }

  // If a prior finding is marked reopened or regression, ensure it is still represented in findings.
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

  if (decision === 'changes_requested' && findings.length === 0) {
    throw new Error('schema_invalid: decision 为 changes_requested 时 findings 不能为空')
  }

  return {
    schema_version: 1,
    lane,
    shard_index: expected.shard.shardIndex,
    rules_sha256: rulesSha,
    context_sha256: contextSha,
    reviewed_paths: reviewedPaths,
    decision: decision as ProsecutorReport['decision'],
    summary,
    findings,
    prior_resolutions: priorResolutions,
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
  const obj = asRecord(raw, 'judge_report')
  if (obj.schema_version !== 1) {
    throw new Error('schema_invalid: judge schema_version 必须为 1')
  }
  const rulesSha = reqString(obj, 'rules_sha256', 'judge_report')
  if (rulesSha !== expected.rulesSha256) {
    throw new Error(`fingerprint_mismatch: judge rules_sha256 不一致`)
  }
  const contextSha = reqString(obj, 'context_sha256', 'judge_report')
  if (contextSha !== expected.contextSha256) {
    throw new Error(`fingerprint_mismatch: judge context_sha256 不一致`)
  }
  const summary = reqString(obj, 'summary', 'judge_report')
  if (!Array.isArray(obj.adjudications)) {
    throw new Error('schema_invalid: adjudications 必须是数组')
  }

  const seen = new Set<string>()
  const adjudications: JudgeAdjudication[] = obj.adjudications.map((entry, idx) => {
    const label = `adjudications[${idx}]`
    const a = asRecord(entry, label)
    const findingId = reqString(a, 'finding_id', label)
    if (seen.has(findingId)) {
      throw new Error(`schema_invalid: adjudications 重复裁决 ${findingId}`)
    }
    seen.add(findingId)
    const verdict = reqString(a, 'verdict', label)
    if (!VALID_JUDGE_VERDICTS.has(verdict)) {
      throw new Error(`schema_invalid: ${label}.verdict 无效 (${verdict})`)
    }
    const confidence = a.confidence
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error(`schema_invalid: ${label}.confidence 必须是 0..1 的数字`)
    }
    const counter = a.counter_evidence
    if (counter !== null && typeof counter !== 'string') {
      throw new Error(`schema_invalid: ${label}.counter_evidence 必须是 string 或 null`)
    }
    return {
      finding_id: findingId,
      verdict: verdict as JudgeAdjudication['verdict'],
      confidence,
      final_priority: reqPriority(a, 'final_priority', label),
      reason: reqString(a, 'reason', label),
      counter_evidence: counter,
    }
  })

  const missingIds = expected.candidateIds.filter((id) => !seen.has(id))
  if (missingIds.length > 0) {
    throw new Error(`incomplete_adjudication: 法官漏判候选 finding: ${missingIds.join(', ')}`)
  }

  return {
    schema_version: 1,
    rules_sha256: rulesSha,
    context_sha256: contextSha,
    summary,
    adjudications,
  }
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
