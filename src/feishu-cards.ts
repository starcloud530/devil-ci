import { formatUsd } from './cost.ts'
import type { DeterministicMergeResult } from './github-app.ts'
import type { BaseCheckCardItem, PrMetadata, StageCardItem } from './pr.ts'
import {
  formatChannelShortLabel,
  type AgyGroupQuota,
  type ChannelResolution,
  type QuotaSnapshot,
  type ReviewChannelId,
} from './quota.ts'
import type { DevilVerdict, PipelineMergePolicy } from './types.ts'

export type ApprovalActionPayload = {
  kind: 'devil_ci_approval'
  repo: string
  pr: number
  head_sha: string
  choice: ReviewChannelId | 'skip'
  auto_merge?: boolean
}

export type MergeActionPayload = {
  kind: 'devil_ci_merge'
  repo: string
  pr: number
  head_sha: string
}

function shortRepoName(repo: string): string {
  const parts = repo.split('/')
  return parts[parts.length - 1] || repo
}

function formatDurationCompact(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  const totalSec = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  if (m === 0) return `${s}s`
  return `${m}m${String(s).padStart(2, '0')}s`
}

function fmtTimestampCst(iso?: string): string {
  const d = iso ? new Date(iso) : new Date()
  if (Number.isNaN(d.getTime())) return iso ?? ''
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).replace(/\//g, '-') + ' CST'
}

function fmtMergePolicy(policy?: PipelineMergePolicy): string {
  if (!policy?.auto) return '仅放行，人工确认合并（base 锁定）'
  const methodLabel = policy.method === 'merge' ? 'Merge' : policy.method === 'rebase' ? 'Rebase' : 'Squash'
  return `过审全绿后自动 ${methodLabel} 合并${policy.deleteBranch ? '并删分支' : ''}（base 锁定）`
}

function fmtAgyLine(label: string, group: AgyGroupQuota | null): string {
  if (!group) return `**${label}**：暂不可用`
  const h5 = group.fiveHourPct !== null ? `${group.fiveHourPct}%` : '—'
  const wk = group.weeklyPct !== null ? `${group.weeklyPct}%` : '—'
  return `**${label}**：5h **${h5}** ｜ 周 **${wk}**`
}

function fmtCodexLine(q: QuotaSnapshot): string {
  if (!q.codexLoggedIn) return '**#3 Codex Astra 6.3**：未登录'
  if (!q.codexBinary) return '**#3 Codex Astra 6.3**：未找到 CLI'
  const plan = q.codexQuota?.planType ? ` ${q.codexQuota.planType.toUpperCase()}` : ''
  const parts: string[] = []
  if (q.codexQuota?.primary) {
    parts.push(`${q.codexQuota.primary.windowLabel}余 **${q.codexQuota.primary.remainingPct}%**`)
  }
  if (q.codexQuota?.secondary) {
    parts.push(`${q.codexQuota.secondary.windowLabel}余 **${q.codexQuota.secondary.remainingPct}%**`)
  }
  if (parts.length > 0) {
    const warn = q.codexRateLimitedRecently ? ' ⚠️' : ''
    return `**#3 Codex${plan}**：${parts.join(' ｜ ')}${warn}`
  }
  const state = q.codexRateLimitedRecently ? '⚠️ 限流' : '✅ 可用'
  return `**#3 Codex${plan}**：${state}（今日 ${q.codexTodayRuns} 次）`
}

function fmtPaidApisLine(q: QuotaSnapshot): string {
  const oai = q.openaiApiConfigured
    ? `OpenAI Sol 余 **\$${Math.max(0, q.openaiMonthlyBudgetUsd - q.openaiMonthlyEstimatedUsd).toFixed(1)}**`
    : 'OpenAI 未配置'
  const gem = q.geminiApiConfigured
    ? `Gemini API 已用 **\$${q.geminiMonthlyEstimatedUsd.toFixed(2)}**`
    : 'Gemini API 未配置'
  return `**#4/#5 付费 API**：${oai} ｜ ${gem}`
}

function kvRow(label: string, valueMd: string): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 2,
        elements: [{ tag: 'markdown', content: `**${label}**` }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 5,
        elements: [{ tag: 'markdown', content: valueMd }],
      },
    ],
  }
}

function checkRow(
  name: string,
  statusMd: string,
  linkLabel?: string,
  linkUrl?: string,
): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 3,
        elements: [{ tag: 'markdown', content: `**${name}**` }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 5,
        elements: [{ tag: 'markdown', content: statusMd }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        horizontal_align: 'right',
        elements: [
          {
            tag: 'markdown',
            content: linkUrl && linkLabel ? `[${linkLabel}](${linkUrl})` : '<font color=\'grey\'>—</font>',
          },
        ],
      },
    ],
  }
}

function openUrlButton(
  text: string,
  url: string,
  type: 'primary_filled' | 'default' = 'default',
): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    width: 'fill',
    size: 'medium',
    behaviors: [
      {
        type: 'open_url',
        default_url: url,
        pc_url: '',
        ios_url: '',
        android_url: '',
      },
    ],
  }
}

function makeButton(
  text: string,
  payload: ApprovalActionPayload,
  type: 'primary_filled' | 'primary' | 'default' | 'danger' = 'default',
  width: 'default' | 'fill' = 'default',
): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    width,
    size: 'medium',
    behaviors: [
      {
        type: 'callback',
        value: payload,
      },
    ],
  }
}

function nowHms(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

/**
 * Feishu Card 2.0 — Human-in-the-loop approval / paid-API confirmation card.
 * Shown either in manual approval mode or when all 3 local free channels (#1-#3) are exhausted.
 */
export function buildApprovalCard(params: {
  pr: PrMetadata
  quota: QuotaSnapshot
  mergePolicy?: PipelineMergePolicy
  degradedReason?: string
}): Record<string, unknown> {
  const { pr, quota, mergePolicy, degradedReason } = params
  const recLabel = formatChannelShortLabel(quota.recommended)
  const basePayload = {
    kind: 'devil_ci_approval' as const,
    repo: pr.repo,
    pr: pr.number,
    head_sha: pr.headSha,
  }
  const policyText = fmtMergePolicy(mergePolicy)
  const noticeLines: string[] = []
  if (degradedReason) {
    noticeLines.push(`⚠️ **已自动降级为人工审批**：${degradedReason}（为避免静默消耗付费 API，请手动确认是否启用 #4 OpenAI / #5 Gemini API）。`)
  }
  noticeLines.push(`<font color='grey'>推荐：${quota.recommendedReason} ｜ 合并策略：${policyText}。</font>`)

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: `[待审批] PR #${pr.number} · ${shortRepoName(pr.repo)} ${pr.title}`,
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: degradedReason
          ? `⏸️ PR #${pr.number} Awaiting Paid API Approval · ${shortRepoName(pr.repo)}`
          : `⏸️ PR #${pr.number} Devil CI Approval · ${shortRepoName(pr.repo)}`,
      },
      template: 'blue',
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 14px 14px',
      vertical_spacing: '8px',
      elements: [
        kvRow('Repo', `[${pr.repo}](https://github.com/${pr.repo})`),
        kvRow('PR', `[#${pr.number}](${pr.url}) · ${pr.title.slice(0, 90)}`),
        kvRow('Task', `${pr.headRefName} ➡️ ${pr.baseRefName}（\`${pr.headSha.slice(0, 7)}\`）`),
        kvRow('Merge Policy', policyText),
        { tag: 'hr' },
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'blue-50',
          horizontal_spacing: '12px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              padding: '8px',
              elements: [
                {
                  tag: 'markdown',
                  content: [
                    '**免费通道 (#1 / #2)**',
                    fmtAgyLine('#1 Gemini Neon', quota.agyGemini),
                    fmtAgyLine('#2 Claude', quota.agyClaude),
                  ].join('\n'),
                },
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              padding: '8px',
              elements: [
                {
                  tag: 'markdown',
                  content: [
                    '**免费 (#3) & 付费 (#4/#5)**',
                    fmtCodexLine(quota),
                    fmtPaidApisLine(quota),
                  ].join('\n'),
                },
              ],
            },
          ],
        },
        {
          tag: 'markdown',
          content: noticeLines.join('\n'),
        },
        makeButton(
          `批准执行（${recLabel}）`,
          { ...basePayload, choice: 'auto' },
          'primary_filled',
          'fill',
        ),
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('#1 Gemini Neon', { ...basePayload, choice: 'agy-gemini' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('#2 Claude', { ...basePayload, choice: 'agy-claude' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('#3 Codex Astra', { ...basePayload, choice: 'codex-local' }, 'default', 'fill'),
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('#4 OpenAI Sol', { ...basePayload, choice: 'openai-api' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('#5 Gemini API', { ...basePayload, choice: 'gemini-api' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('跳过', { ...basePayload, choice: 'skip' }, 'danger', 'fill'),
              ],
            },
          ],
        },
        {
          tag: 'markdown',
          content: '<font color=\'grey\'>devil-ci · starcloud-devil-ci[bot]</font>',
        },
      ],
    },
  }
}

export type RunningStageProgress = {
  id: string
  name: string
  status: 'pending' | 'running' | 'passed' | 'blocked' | 'skipped' | 'error'
  durationMs?: number
  detail?: string
}

/**
 * Card 1 (Lifecycle Start): Clean progress notification when Devil CI starts running,
 * with live per-stage status rows updated in place via Feishu `im messages patch`.
 */
export function buildRunningCard(params: {
  repo: string
  prNumber: number
  prTitle?: string
  prAuthor?: string
  headRefName?: string
  baseRefName?: string
  headSha: string
  channelLabel: string
  channelTier?: number
  approverId?: string
  autoDispatched?: boolean
  triggerLabel?: string
  quotaReason?: string
  mergePolicy?: PipelineMergePolicy
  actionsRunUrl?: string
  prUrl?: string
  stageProgress?: RunningStageProgress[]
  headerStatusOverride?: { title: string; template: 'wathet' | 'green' | 'red' | 'orange' | 'grey' }
}): Record<string, unknown> {
  const isAuto = params.autoDispatched === true
  const prUrl = params.prUrl ?? `https://github.com/${params.repo}/pull/${params.prNumber}`
  const title = params.headerStatusOverride?.title ?? (
    isAuto
      ? `🚀 PR #${params.prNumber} Devil CI Started · ${shortRepoName(params.repo)}`
      : `🚀 PR #${params.prNumber} Devil CI Running · ${shortRepoName(params.repo)}`
  )
  const template = params.headerStatusOverride?.template ?? 'wathet'
  const tierPrefix = params.channelTier ? `#${params.channelTier} ` : ''
  const triggerText = params.triggerLabel
    ?? (params.actionsRunUrl ? 'Self-Hosted Actions · 0a~0d Passed' : isAuto ? 'Auto-Dispatch · Base CI Passed' : '人工审批触发')

  const elements: Record<string, unknown>[] = [
    kvRow('Repo', `[${params.repo}](https://github.com/${params.repo})`),
    kvRow('PR', `[#${params.prNumber}](${prUrl})${params.prTitle ? ` · ${params.prTitle.slice(0, 90)}` : ''}`),
  ]
  if (params.prAuthor) {
    elements.push(kvRow('PR Author', `@${params.prAuthor}`))
  }
  if (params.headRefName && params.baseRefName) {
    elements.push(kvRow('Task', `${params.headRefName} ➡️ ${params.baseRefName}（\`${params.headSha.slice(0, 7)}\`）`))
  } else {
    elements.push(kvRow('Commit', `\`${params.headSha.slice(0, 7)}\``))
  }
  elements.push(
    kvRow('Trigger', triggerText),
    kvRow(
      'Selected AI',
      `**${tierPrefix}${params.channelLabel}**${params.quotaReason ? ` <font color='grey'>(${params.quotaReason})</font>` : ''}`,
    ),
    kvRow('Merge Policy', fmtMergePolicy(params.mergePolicy)),
  )

  if (params.stageProgress && params.stageProgress.length > 0) {
    const lines = ['**实时阶段进度（每关完成自动翻绿）：**']
    for (const st of params.stageProgress) {
      const icon = st.status === 'passed'
        ? '✅'
        : st.status === 'running'
          ? '🟡'
          : st.status === 'blocked'
            ? '🛑'
            : st.status === 'error'
              ? '⚠️'
              : st.status === 'skipped'
                ? '⏭️'
                : '⚪'
      const dur = typeof st.durationMs === 'number' && st.durationMs > 0 ? ` · ${formatDurationCompact(st.durationMs)}` : ''
      const stateLabel = st.status === 'passed'
        ? 'Passed'
        : st.status === 'running'
          ? '审阅中...'
          : st.status === 'blocked'
            ? 'Blocked'
            : st.status === 'error'
              ? 'Error'
              : st.status === 'skipped'
                ? 'Skipped'
                : '排队中'
      const detailText = st.detail ? ` <font color='grey'>(${st.detail})</font>` : ''
      lines.push(`${icon} **${st.name}** — ${stateLabel}${dur}${detailText}`)
    }
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: lines.join('\n') },
    )
  }

  elements.push(
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [openUrlButton(`🔗 Open PR #${params.prNumber}`, prUrl, 'primary_filled')],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [
            openUrlButton(
              params.actionsRunUrl ? '🕒 View Actions Run' : '🔍 View PR Checks',
              params.actionsRunUrl ?? `${prUrl}/checks`,
              'default',
            ),
          ],
        },
      ],
    },
    {
      tag: 'markdown',
      content: `<font color='grey'>devil-ci · 更新于 ${nowHms()} · 各阶段实时同步至 GitHub Checks 与本卡片，完成后原地更新为完整战报</font>`,
    },
  )

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: params.headerStatusOverride
          ? params.headerStatusOverride.title
          : `[进行中] PR #${params.prNumber} · ${shortRepoName(params.repo)} (${params.channelLabel})`,
      },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 14px 14px',
      vertical_spacing: '8px',
      elements,
    },
  }
}

export function buildCompletedNoticeCard(params: {
  repo: string
  prNumber: number
  headSha: string
  channelLabel: string
  statusText: string
  template: 'green' | 'red' | 'orange'
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 审批已完结 · ${params.repo}#${params.prNumber}` },
      subtitle: { tag: 'plain_text', content: `提交 ${params.headSha.slice(0, 7)} · ${params.channelLabel} · ${nowHms()}` },
      template: params.template,
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: params.statusText }, color: params.template },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 14px 12px',
      elements: [
        {
          tag: 'markdown',
          content: `<font color='grey'>本轮审阅已结束（${params.statusText}），完整战报与逐项溯源链接已作为新消息发至群底。</font>`,
        },
      ],
    },
  }
}

export function buildSkippedCard(params: {
  repo: string
  prNumber: number
  headSha: string
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 已跳过 · ${params.repo}#${params.prNumber}` },
      subtitle: { tag: 'plain_text', content: `提交 ${params.headSha.slice(0, 7)}` },
      template: 'grey',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '已跳过' }, color: 'neutral' },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements: [
        {
          tag: 'markdown',
          content: '<font color=\'grey\'>已按你的审批跳过本次审阅，未消耗任何额度。</font>',
        },
      ],
    },
  }
}

/**
 * Card 2 (Lifecycle Finish): crush-services-grade full status, per-check Log/Details links,
 * blocking findings summary, and bottom audit provenance (Merged By/At, Commits, Review Comment).
 */
export function buildResultCard(params: {
  pr: PrMetadata
  resolution: ChannelResolution
  verdict: DevilVerdict
  quotaAfter: QuotaSnapshot
  commentUrl?: string
  checkRunUrl?: string
  actionsRunUrl?: string
  mergePolicy?: PipelineMergePolicy
  mergeResult?: DeterministicMergeResult
  mergedAt?: string
  baseChecks?: BaseCheckCardItem[]
  stageSummaries?: StageCardItem[]
}): Record<string, unknown> {
  const {
    pr,
    resolution,
    verdict,
    commentUrl,
    checkRunUrl,
    actionsRunUrl,
    mergePolicy,
    mergeResult,
    mergedAt,
    baseChecks = [],
    stageSummaries = [],
  } = params

  const isPass = verdict.conclusion === 'pass'
  const isBlocked = verdict.conclusion === 'blocked'
  const isMerged = Boolean(mergeResult?.merged)
  const shortRepo = shortRepoName(pr.repo)

  const template = isPass ? 'green' : isBlocked ? 'red' : 'orange'
  const headerTitle = isMerged
    ? `✅ PR #${pr.number} Merged into ${pr.baseRefName} · ${shortRepo}`
    : isPass
      ? `✅ PR #${pr.number} Checks Passed · ${shortRepo}`
      : isBlocked
        ? `🛑 PR #${pr.number} Blocked (${verdict.blocking_findings.length} issues) · ${shortRepo}`
        : `⚠️ PR #${pr.number} Error (Fail-Closed) · ${shortRepo}`

  const totalBase = baseChecks.length
  const passedBase = baseChecks.filter((c) => c.status === 'completed' && (c.conclusion === 'success' || c.conclusion === 'neutral')).length
  const totalDevil = stageSummaries.length
  const passedDevil = stageSummaries.filter((s) => s.status === 'passed').length
  const totalAll = totalBase + totalDevil
  const passedAll = passedBase + passedDevil

  const checksSummaryText = isPass
    ? (totalAll > 0 ? `✅ **${passedAll}/${totalAll} Checks Passed**` : '✅ **All Checks Passed**')
    : isBlocked
      ? `🛑 **Blocked (${verdict.blocking_findings.length} confirmed)**${verdict.fail_fast_stopped_stage ? ` · stopped at ${verdict.fail_fast_stopped_stage}` : ''}`
      : `⚠️ **Error (${verdict.errors.length} error(s))**`

  const elements: Record<string, unknown>[] = [
    kvRow('Repo', `[${pr.repo}](https://github.com/${pr.repo})`),
    kvRow('PR', `[#${pr.number}](${pr.url}) · ${pr.title.slice(0, 90)}`),
    kvRow('PR Author', `@${pr.author}`),
    kvRow('Task', `${pr.headRefName} ➡️ ${pr.baseRefName}`),
    kvRow('Checks', checksSummaryText),
    { tag: 'hr' },
  ]

  // 1. Base CI Checks (every repo-defined check shown individually, never collapsed!)
  if (baseChecks.length > 0) {
    elements.push({
      tag: 'markdown',
      content: '<font color=\'grey\'>**BASE CI GATES (GITHUB ACTIONS)**</font>',
    })
    for (const c of baseChecks) {
      const icon = c.status !== 'completed'
        ? '🟡 Running'
        : c.conclusion === 'success'
          ? '✅ Passed'
          : c.conclusion === 'neutral'
            ? '⚪ Neutral'
            : `❌ ${c.conclusion ?? 'Failed'}`
      const dur = formatDurationCompact(c.durationMs)
      elements.push(checkRow(c.name, `${icon} · ${dur}`, 'Log', c.htmlUrl))
    }
  }

  // 2. Devil CI Stages (grouped dynamically by repo `.devilci/pipeline.yaml` stages + Judge)
  if (stageSummaries.length > 0) {
    elements.push({
      tag: 'markdown',
      content: '<font color=\'grey\'>**DEVIL CI · STAGES &amp; JUDGE**</font>',
    })
    for (const st of stageSummaries) {
      const icon = st.status === 'passed'
        ? '✅ Passed'
        : st.status === 'blocked'
          ? '🛑 Blocked'
          : st.status === 'skipped'
            ? '⏭️ Skipped'
            : '⚠️ Error'
      const dur = st.status === 'skipped' ? '' : ` · ${formatDurationCompact(st.durationMs)}`
      const statusMd = `${icon}${dur}\n<font color='grey'>${st.subSummary}</font>`
      const linkText = st.id === 'judge' ? 'Report' : st.status === 'skipped' ? undefined : 'Details'
      elements.push(checkRow(st.name, statusMd, linkText, st.status === 'skipped' ? undefined : st.detailsUrl))
    }
  }

  // 3. Blocking findings or errors callout box
  if (isBlocked && verdict.blocking_findings.length > 0) {
    const lines = ['**阻断项明细（已同步写入 GitHub Files Changed 行内批注）：**']
    for (const item of verdict.blocking_findings.slice(0, 8)) {
      const p = `P${item.adjudication?.final_priority ?? item.finding.priority}`
      lines.push(`- **${p}** \`${item.finding.path}:${item.finding.line}\` — ${item.finding.title}\n  <font color='grey'>修复：${item.finding.required_fix.slice(0, 140)}</font>`)
    }
    if (verdict.blocking_findings.length > 8) {
      lines.push(`- <font color='grey'>…其余 ${verdict.blocking_findings.length - 8} 项见完整 PR Summary Report</font>`)
    }
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'red-50',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          padding: '8px',
          elements: [{ tag: 'markdown', content: lines.join('\n') }],
        },
      ],
    })
  } else if (!isPass && verdict.errors.length > 0) {
    const lines = ['**执行错误（按 Fail-Closed 阻断）：**']
    for (const err of verdict.errors.slice(0, 5)) {
      lines.push(`- \`${err.slice(0, 220)}\``)
    }
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'orange-50',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          padding: '8px',
          elements: [{ tag: 'markdown', content: lines.join('\n') }],
        },
      ],
    })
  } else if (isPass && mergeResult && !mergeResult.merged) {
    elements.push({
      tag: 'markdown',
      content: `⚠️ **未自动合并**：${mergeResult.message}`,
    })
  }

  // 4. Action button bar (Open PR / View run / Summary Report)
  const navColumns: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [openUrlButton(`🔗 Open PR #${pr.number}`, pr.url, 'primary_filled')],
    },
    {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [
        openUrlButton(
          actionsRunUrl ? '🕒 View run' : '🔍 View Checks',
          actionsRunUrl ?? checkRunUrl ?? `${pr.url}/checks`,
          'default',
        ),
      ],
    },
  ]
  if (commentUrl) {
    navColumns.push({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [openUrlButton('📄 Summary Report', commentUrl, 'default')],
    })
  }
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: navColumns,
  })

  // If passed and NOT auto-merged, include manual one-click merge button
  if (isPass && !isMerged) {
    const methodLabel = mergePolicy?.method === 'merge' ? 'Merge' : mergePolicy?.method === 'rebase' ? 'Rebase' : 'Squash'
    const mergePayload: MergeActionPayload = {
      kind: 'devil_ci_merge',
      repo: pr.repo,
      pr: pr.number,
      head_sha: pr.headSha,
    }
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: `✅ 一键 ${methodLabel} 合并到 ${pr.baseRefName}` },
      type: 'primary',
      width: 'fill',
      behaviors: [{ type: 'callback', value: mergePayload }],
    })
  }

  // 5. Bottom Audit & Provenance Block (crush-services style)
  const isPaidApi = resolution.backend === 'openai-agent' || resolution.backend === 'gemini-agent'
  const costText = isPaidApi
    ? formatUsd(verdict.total_usage.estimated_cost_usd)
    : '$0 (本机套餐)'
  const durTotal = formatDurationCompact(verdict.duration_ms)
  const checkedCommitUrl = `https://github.com/${pr.repo}/commit/${pr.headSha}`

  elements.push(
    { tag: 'hr' },
    kvRow('Engine / Cost', `#${resolution.tier} ${resolution.label} · **${costText}** · ${durTotal}`),
  )
  if (isMerged && mergeResult) {
    const actorLabel = mergeResult.actor === 'github-app' ? 'starcloud-devil-ci[bot]' : 'host gh-cli'
    elements.push(
      kvRow('Merged By', actorLabel),
      kvRow('Merged At', fmtTimestampCst(mergedAt)),
    )
    if (mergeResult.sha) {
      const mergeCommitUrl = `https://github.com/${pr.repo}/commit/${mergeResult.sha}`
      elements.push(
        kvRow('Merge Commit', `[${mergeResult.sha.slice(0, 7)}](${mergeCommitUrl})${mergeResult.branchDeleted ? ' <font color=\'grey\'>(分支已清理)</font>' : ''}`),
      )
    }
  }
  elements.push(
    kvRow('Checked Commit', `[${pr.headSha.slice(0, 7)}](${checkedCommitUrl})`),
  )
  if (commentUrl) {
    elements.push(kvRow('Review Summary', `[View full PR review comment](${commentUrl})`))
  }
  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>devil-ci · ${isMerged ? 'starcloud-devil-ci[bot]' : isPass ? '已放行，等待合并' : '未执行合并'}</font>`,
  })

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: headerTitle,
      },
    },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      template,
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 14px 14px',
      vertical_spacing: '6px',
      elements,
    },
  }
}

export function buildMergeResultCard(params: {
  repo: string
  prNumber: number
  headSha: string
  result: DeterministicMergeResult
}): Record<string, unknown> {
  const ok = params.result.merged
  const template = ok ? 'green' : 'orange'
  const tagText = ok ? '已合并' : '未合并'
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: `[${tagText}] PR #${params.prNumber} · ${shortRepoName(params.repo)}`,
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: ok
          ? `✅ PR #${params.prNumber} Merged · ${shortRepoName(params.repo)}`
          : `⚠️ PR #${params.prNumber} Merge Skipped · ${shortRepoName(params.repo)}`,
      },
      template,
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 14px 14px',
      vertical_spacing: '6px',
      elements: [
        kvRow('Actor', params.result.actor === 'github-app' ? 'starcloud-devil-ci[bot]' : '宿主机 gh'),
        kvRow('Checked Commit', `\`${params.headSha.slice(0, 7)}\``),
        ...(params.result.sha ? [kvRow('Merge Commit', `[${params.result.sha.slice(0, 7)}](https://github.com/${params.repo}/commit/${params.result.sha})`)] : []),
        kvRow('Result', ok ? `🎉 ${params.result.message}${params.result.branchDeleted ? '，并已清理源分支。' : '。'}` : `⚠️ ${params.result.message}`),
        { tag: 'markdown', content: `<font color='grey'>devil-ci · ${fmtTimestampCst()}</font>` },
      ],
    },
  }
}

export function buildErrorCard(params: {
  repo: string
  prNumber: number
  headSha: string
  channelLabel: string
  errorMessage: string
  actionsRunUrl?: string
}): Record<string, unknown> {
  const prUrl = `https://github.com/${params.repo}/pull/${params.prNumber}`
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: `[执行异常] PR #${params.prNumber} · ${shortRepoName(params.repo)}` },
    },
    header: {
      title: { tag: 'plain_text', content: `⚠️ PR #${params.prNumber} Devil CI Error · ${shortRepoName(params.repo)}` },
      template: 'orange',
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 14px 14px',
      vertical_spacing: '8px',
      elements: [
        kvRow('Repo', `[${params.repo}](https://github.com/${params.repo})`),
        kvRow('Commit', `\`${params.headSha.slice(0, 7)}\` · ${params.channelLabel}`),
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'orange-50',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              padding: '8px',
              elements: [
                {
                  tag: 'markdown',
                  content: `执行过程中发生错误（按 Fail-Closed 阻断）：\n\`${params.errorMessage.slice(0, 500)}\``,
                },
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [openUrlButton(`🔗 Open PR #${params.prNumber}`, prUrl, 'primary_filled')],
            },
            ...(params.actionsRunUrl
              ? [{
                tag: 'column',
                width: 'weighted',
                weight: 1,
                elements: [openUrlButton('🕒 View Actions Log', params.actionsRunUrl, 'default')],
              }]
              : []),
          ],
        },
        { tag: 'markdown', content: `<font color='grey'>devil-ci · ${fmtTimestampCst()}</font>` },
      ],
    },
  }
}
