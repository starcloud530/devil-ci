import { formatTokens, formatUsd, type TokenUsage } from './cost.ts'
import type {
  DevilVerdict,
  LaneBundleArtifact,
  PriorFinding,
  ResolvedFindingDecision,
  ReviewLane,
} from './types.ts'
import { toPriorFindings } from './validate.ts'

const STATE_START = '<!-- devil-ci:state:v1'
const STATE_END = 'devil-ci:state:v1 -->'

export const LANE_LABELS: Record<string, string> = {
  correctness: '逻辑与并发',
  'test-audit': '测试打假',
  'contract-fact': '契约与事实核查',
  'security-cost': '安全与成本',
}

function displayLaneLabel(lane: string, stepName?: string): string {
  if (stepName) return stepName
  return LANE_LABELS[lane] ?? lane
}

type EmbeddedState = {
  schema_version: 1
  head_sha: string
  rules_sha256: string
  blocking_priors: PriorFinding[]
}

function escapeInline(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

function formatPriority(p: number): string {
  if (p === 0) return '🔴 P0'
  if (p === 1) return '🟠 P1'
  if (p === 2) return '🟡 P2'
  return '⚪ P3'
}

function formatUsageInline(usage: TokenUsage | undefined): string {
  if (!usage || (usage.input_tokens === 0 && usage.output_tokens === 0)) return '—'
  const cachedPart = usage.cached_input_tokens > 0
    ? ` (缓存 ${formatTokens(usage.cached_input_tokens)})`
    : ''
  return `入 ${formatTokens(usage.input_tokens)}${cachedPart} / 出 ${formatTokens(usage.output_tokens)}`
}

function renderFindingBlock(item: ResolvedFindingDecision, index: number): string {
  const f = item.finding
  const prio = item.adjudication ? item.adjudication.final_priority : f.priority
  const lines = [
    `#### ${index + 1}. ${formatPriority(prio)} \`${f.id}\` — ${f.title}`,
    `- **位置**：\`${f.path}:${f.line}\`（通道：${displayLaneLabel(item.lane)} \`${item.lane}\` · 分类：\`${f.category}\`）`,
    `- **裁决**：${item.blockReason}`,
    `- **触发路径**：${f.trigger}`,
    `- **实际后果**：${f.impact}`,
    `- **源码证据**：${f.evidence}`,
    `- **修复要求**：${f.required_fix}`,
  ]
  if (f.missing_test) {
    lines.push(`- **需补回归测试**：${f.missing_test}`)
  }
  if (item.adjudication?.reason) {
    lines.push(`- **二审法官说明**：${item.adjudication.reason}`)
  }
  return lines.join('\n')
}

export function renderLaneSummary(bundle: LaneBundleArtifact): string {
  const label = displayLaneLabel(bundle.lane)
  const totalFindings = bundle.shards.reduce((sum, s) => sum + (s.report?.findings.length ?? 0), 0)
  const failed = bundle.errors.length > 0 || bundle.shards.some((s) => s.status === 'failed')
  const title = failed
    ? `## 💥 魔鬼审阅 · ${label} 执行异常`
    : totalFindings > 0
      ? `## ⚠️ 魔鬼审阅 · ${label} 发现 ${totalFindings} 项待裁决问题`
      : `## ✅ 魔鬼审阅 · ${label} 未发现阻断问题`

  const rows = [
    '| 分片 | 状态 | 路径覆盖 | 发现数 | Token 用量 | 估算费用 | 耗时 |',
    '| :---: | :---: | :---: | :---: | :--- | :---: | :---: |',
    ...bundle.shards.map((s) => {
      const icon = s.status === 'failed' ? '💥 失败' : s.status === 'findings' ? '⚠️ 有发现' : '✅ 通过'
      const count = s.report?.findings.length ?? 0
      return `| #${s.shardIndex} | ${icon} | ${s.reviewedPaths.length}/${s.assignedPaths.length} | ${count} | ${formatUsageInline(s.usage)} | ${formatUsd(s.usage?.estimated_cost_usd ?? null)} | ${(s.durationMs / 1000).toFixed(1)}s |`
    }),
  ].join('\n')

  const lines = [
    title,
    '',
    `- **通道**：\`${bundle.lane}\` | **模式**：\`${bundle.mode}\` | **估算费用**：**${formatUsd(bundle.usage.estimated_cost_usd)}**（${formatUsageInline(bundle.usage)}）`,
    `- **模拟合入树**：\`${bundle.review_tree_sha.slice(0, 12)}\` | **规则指纹**：\`${bundle.rules_sha256.slice(0, 12)}\``,
    '',
    rows,
  ]

  if (bundle.errors.length > 0) {
    lines.push('', '### 错误详情', ...bundle.errors.map((e) => `- ${escapeInline(e)}`))
  }

  return lines.join('\n') + '\n'
}

export function renderMarkdownReport(verdict: DevilVerdict): string {
  const header = verdict.conclusion === 'pass'
    ? '## ✅ Devil CI 审查通过'
    : verdict.conclusion === 'blocked'
      ? `## 🛑 Devil CI 阻断合并（${verdict.blocking_findings.length} 项阻断缺陷）`
      : `## 💥 Devil CI 执行异常（Fail-Closed 阻断）`

  const costLine = verdict.total_usage.estimated_cost_usd !== null
    ? `**${formatUsd(verdict.total_usage.estimated_cost_usd)}**（${formatUsageInline(verdict.total_usage)} · ${verdict.total_usage.pricing_note}）`
    : '未捕获到 usage 事件'

  const meta = [
    `- **模式**：\`${verdict.mode}\` | **总耗时**：${(verdict.duration_ms / 1000).toFixed(1)}s | **变更文件**：${verdict.changed_paths.length} 个`,
    `- **本次 API 费用估算**：${costLine}`,
    `- **模拟合入树**：\`${verdict.review_tree_sha.slice(0, 12)}\`（base \`${verdict.base_sha.slice(0, 12)}\` ← head \`${verdict.head_sha.slice(0, 12)}\`）`,
    `- **规则基线**：${verdict.rules_path ? `\`${verdict.rules_path}\`（锁定自 base）` : '仅内置铁律'}${verdict.pipeline_path ? ` · 流水线 \`${verdict.pipeline_path}\`（锁定自 base）` : ''} · \`rules_sha256=${verdict.rules_sha256.slice(0, 12)}\``,
    ...(verdict.fail_fast_stopped_stage
      ? [`- **前置熔断（Fail-Fast）**：阶段 \`${verdict.fail_fast_stopped_stage}\` 已命中阻断，后续阶段已跳过以节省时间与额度`]
      : []),
  ].join('\n')

  const laneRows = verdict.lanes.length > 0
    ? [
      '| 阶段 / 通道 | 分片 | 状态 | 路径覆盖 | 发现数 | Token 用量 | 估算费用 | 耗时 |',
      '| :--- | :---: | :---: | :---: | :---: | :--- | :---: | :---: |',
      ...verdict.lanes.map((l) => {
        const icon = l.status === 'failed'
          ? '💥 失败'
          : l.status === 'skipped'
            ? '⏭ 已熔断跳过'
            : l.status === 'findings'
              ? '⚠️ 有发现'
              : '✅ 通过'
        const count = l.report?.findings.length ?? 0
        const nameLabel = displayLaneLabel(l.lane, l.stepName)
        return `| ${nameLabel} \`${l.lane}\` | #${l.shardIndex} | ${icon} | ${l.reviewedPaths.length}/${l.assignedPaths.length} | ${count} | ${formatUsageInline(l.usage)} | ${formatUsd(l.usage?.estimated_cost_usd ?? null)} | ${(l.durationMs / 1000).toFixed(1)}s |`
      }),
      ...(verdict.judge_usage
        ? [`| 独立二审法官 \`judge\` | — | ⚖️ 已裁决 | — | 阻断 ${verdict.blocking_findings.length} / 驳回 ${verdict.dismissed_findings.length} | ${formatUsageInline(verdict.judge_usage)} | ${formatUsd(verdict.judge_usage.estimated_cost_usd)} | — |`]
        : []),
    ].join('\n')
    : '_本次无需要 AI 审查的文件变更。_'

  const sections: string[] = [header, '', meta, '', '### 各阶段执行与费用明细', laneRows]

  if (verdict.errors.length > 0) {
    sections.push(
      '',
      '### 💥 执行错误（Fail-Closed）',
      ...verdict.errors.map((e) => `- ${escapeInline(e)}`),
    )
  }

  if (verdict.unresolved_prior_ids.length > 0) {
    sections.push(
      '',
      `### ⚠️ 上一轮尚未结清的旧债：${verdict.unresolved_prior_ids.map((id) => `\`${id}\``).join('、')}`,
    )
  }

  if (verdict.blocking_findings.length > 0) {
    sections.push(
      '',
      '### 🛑 阻断项（必须修复并补齐回归测试）',
      ...verdict.blocking_findings.map((item, idx) => renderFindingBlock(item, idx)),
    )
  }

  if (verdict.advisory_findings.length > 0) {
    sections.push(
      '',
      `<details><summary>💡 非阻断建议（${verdict.advisory_findings.length} 项）</summary>`,
      '',
      ...verdict.advisory_findings.map((item, idx) => renderFindingBlock(item, idx)),
      '',
      '</details>',
    )
  }

  if (verdict.dismissed_findings.length > 0) {
    sections.push(
      '',
      `<details><summary>🧹 二审法官已证伪驳回（${verdict.dismissed_findings.length} 项）</summary>`,
      '',
      ...verdict.dismissed_findings.map((item) => (
        `- \`${item.finding.id}\` (\`${item.finding.path}:${item.finding.line}\`) — ${escapeInline(item.finding.title)} | **反证**：${escapeInline(item.adjudication?.counter_evidence ?? item.adjudication?.reason ?? '')}`
      )),
      '',
      '</details>',
    )
  }

  const state: EmbeddedState = {
    schema_version: 1,
    head_sha: verdict.head_sha,
    rules_sha256: verdict.rules_sha256,
    blocking_priors: toPriorFindings(verdict.blocking_findings),
  }
  const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64')
  sections.push('', `${STATE_START}\n${encoded}\n${STATE_END}`, '')

  return sections.join('\n')
}

export function extractPriorFindingsFromComment(commentBody: string): PriorFinding[] {
  const startIdx = commentBody.lastIndexOf(STATE_START)
  if (startIdx < 0) return []
  const endIdx = commentBody.indexOf(STATE_END, startIdx + STATE_START.length)
  if (endIdx < 0) return []
  const payload = commentBody.slice(startIdx + STATE_START.length, endIdx).trim()
  if (!payload) return []
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as Partial<EmbeddedState>
    if (decoded.schema_version !== 1 || !Array.isArray(decoded.blocking_priors)) return []
    return decoded.blocking_priors.filter((item): item is PriorFinding => (
      Boolean(item)
      && typeof item.id === 'string'
      && typeof item.lane === 'string'
      && typeof item.path === 'string'
      && typeof item.line === 'number'
      && typeof item.priority === 'number'
      && typeof item.title === 'string'
    ))
  } catch {
    return []
  }
}
