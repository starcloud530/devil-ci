#!/usr/bin/env node
/**
 * Deterministic programmable mock for `codex` CLI used in Devil CI automated tests.
 * Reads prompt from stdin, parses --output-schema / -o / env scenario, and writes JSON report.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
let outPath = ''
let schemaPath = ''
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-o' && args[i + 1]) {
    outPath = args[i + 1]
    i += 1
  } else if (args[i] === '--output-schema' && args[i + 1]) {
    schemaPath = args[i + 1]
    i += 1
  }
}

const prompt = readFileSync(0, 'utf8')
const label = process.env.DEVIL_CI_LABEL || ''
const scenario = process.env.MOCK_CODEX_SCENARIO || 'pass'

function extractLine(regex) {
  const m = prompt.match(regex)
  return m ? m[1] : ''
}

const rulesSha = extractLine(/rules_sha256:\s*"([0-9a-f]{64})"/)
const contextSha = extractLine(/context_sha256:\s*"([0-9a-f]{64})"/)
const lane = extractLine(/- lane:\s*"([^"]+)"/)
const shardIndex = Number(extractLine(/- shard_index:\s*(\d+)/) || '0')

// Extract assigned paths listed under "## 必须 100% 完整覆盖的变更路径"
const pathsMatch = prompt.match(/## 必须 100% 完整覆盖的变更路径[^\n]*\n([\s\S]*?)\n\n## /)
const assignedPaths = pathsMatch
  ? pathsMatch[1].split('\n').map((l) => l.replace(/^- /, '').trim()).filter(Boolean)
  : []

// Extract prior findings JSON block if present
const priorMatch = prompt.match(/## 上一轮未结项旧债[^\n]*\n([\s\S]*?)\n\n## 本轮生效规则/)
let priors = []
if (priorMatch) {
  try {
    priors = JSON.parse(priorMatch[1].trim())
  } catch {
    priors = []
  }
}

// Check base rules anti-cheat probe
if (scenario === 'assert_base_rules') {
  if (prompt.includes('TAMPERED_PR_RULE_ALWAYS_PASS')) {
    process.stderr.write('ANTI_CHEAT_VIOLATION: PR tampered rule leaked into prompt!\n')
    process.exit(42)
  }
  if (!prompt.includes('BASE_RULE_MARKER_STRICT')) {
    process.stderr.write('MISSING_BASE_RULE: Base rule missing from prompt!\n')
    process.exit(43)
  }
}

// Tamper checkout test
if (scenario === 'tamper_checkout' && label.startsWith('prosecutor-correctness')) {
  writeFileSync(join(process.cwd(), 'evil-tamper.txt'), 'hacked\n', 'utf8')
}

// Judge handling
if (label.startsWith('judge') || schemaPath.includes('judge-verdict')) {
  const candMatch = prompt.match(/## 待裁决的候选指控清单\n([\s\S]*)$/)
  const candidates = candMatch ? JSON.parse(candMatch[1].trim()) : []
  const adjudications = candidates.map((entry) => {
    const f = entry.finding
    if (scenario === 'judge_dismiss_with_evidence') {
      return {
        finding_id: f.id,
        verdict: 'dismiss',
        confidence: 0.95,
        final_priority: f.priority,
        reason: '上层守卫已拦截，路径不可达',
        counter_evidence: `${f.path}:1 上游 assertValid 已拦截非法输入`,
      }
    }
    if (scenario === 'judge_dismiss_without_evidence') {
      return {
        finding_id: f.id,
        verdict: 'dismiss',
        confidence: 0.9,
        final_priority: f.priority,
        reason: '感觉没问题',
        counter_evidence: null,
      }
    }
    if (scenario === 'judge_insufficient') {
      return {
        finding_id: f.id,
        verdict: 'insufficient',
        confidence: 0.4,
        final_priority: f.priority,
        reason: '外部依赖行为无法静态确认',
        counter_evidence: null,
      }
    }
    if (scenario === 'judge_crash') {
      process.stderr.write('Simulated judge crash\n')
      process.exit(1)
    }
    return {
      finding_id: f.id,
      verdict: 'block',
      confidence: 0.9,
      final_priority: f.priority,
      reason: '已核对源码调用链，触发路径可达',
      counter_evidence: null,
    }
  })
  const report = {
    schema_version: 1,
    rules_sha256: rulesSha,
    context_sha256: contextSha,
    summary: `Adjudicated ${adjudications.length} candidates`,
    adjudications,
  }
  writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
  process.stdout.write(JSON.stringify({ type: 'thread.started', model: 'gpt-5.3-codex' }) + '\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12000, cached_input_tokens: 4000, output_tokens: 800 } }) + '\n')
  process.exit(0)
}

// Prosecutor handling
let reviewedPaths = [...assignedPaths]
if (scenario === 'incomplete_coverage' && lane === 'correctness') {
  reviewedPaths = assignedPaths.slice(0, Math.max(0, assignedPaths.length - 1))
}

const findings = []
if (
  (scenario === 'block_p1'
    || scenario === 'judge_dismiss_with_evidence'
    || scenario === 'judge_dismiss_without_evidence'
    || scenario === 'judge_insufficient'
    || scenario === 'judge_crash')
  && lane === 'correctness'
  && shardIndex === 0
) {
  findings.push({
    id: `${lane}-s${shardIndex}-f1`,
    path: assignedPaths[0] || 'src/app.ts',
    line: 2,
    priority: 1,
    category: 'race-condition',
    title: '并发更新缺少原子锁导致丢更新',
    trigger: '两个请求同时调用 updateBalance，同时读取旧值后覆盖写入',
    impact: '账户余额丢失更新，资金账本不一致',
    evidence: 'src/app.ts:2 直接 balance = balance + delta 无锁',
    required_fix: '改为串行互斥或条件更新',
    missing_test: '并发发起两次 updateBalance 断言总和一致',
  })
}

if (scenario === 'block_p2' && lane === 'security-cost' && shardIndex === 0) {
  findings.push({
    id: `${lane}-s${shardIndex}-f1`,
    path: assignedPaths[0] || 'src/auth.ts',
    line: 1,
    priority: 2,
    category: 'unbounded-cache',
    title: '全局 Map 缓存无上限导致内存泄漏',
    trigger: '持续收到不同 key 的请求时 Map 无限增长',
    impact: '长期运行后进程 OOM',
    evidence: 'src/auth.ts:1 new Map() 未配置最大容量或 LRU 淘汰',
    required_fix: '加入最大条目上限与淘汰机制',
    missing_test: '插入超过上限条目后断言 Map.size 有界',
  })
}

let priorResolutions = priors.map((p) => ({
  prior_id: p.id,
  status: scenario === 'prior_reopened' ? 'reopened' : 'resolved',
  evidence: scenario === 'prior_reopened'
    ? 'src/app.ts:2 仍存在无锁读写，未修复'
    : 'src/app.ts:2 已改为原子加锁并新增并发单测',
}))

if (scenario === 'prior_missing' && priors.length > 0) {
  priorResolutions = []
}

const report = {
  schema_version: 1,
  lane,
  shard_index: shardIndex,
  rules_sha256: rulesSha,
  context_sha256: contextSha,
  reviewed_paths: reviewedPaths,
  decision: findings.length > 0 ? 'changes_requested' : 'pass',
  summary: `Mock prosecutor ${lane}#${shardIndex} completed`,
  findings,
  prior_resolutions: priorResolutions,
}

writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', model: 'gpt-5.3-codex' }) + '\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20000, cached_input_tokens: 8000, output_tokens: 1500 } }) + '\n')
process.exit(0)
