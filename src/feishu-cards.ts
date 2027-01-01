import { formatUsd } from './cost.ts'
import type { DeterministicMergeResult } from './github-app.ts'
import type { PrMetadata } from './pr.ts'
import {
  formatChannelShortLabel,
  type AgyGroupQuota,
  type ChannelResolution,
  type QuotaSnapshot,
  type ReviewChannelId,
} from './quota.ts'
import type { DevilVerdict, PipelineMergePolicy } from './types.ts'

function fmtMergePolicy(policy?: PipelineMergePolicy): string {
  if (!policy?.auto) return '仅放行，人工确认合并（仓库 base 策略）'
  const methodLabel = policy.method === 'merge' ? 'Merge' : policy.method === 'rebase' ? 'Rebase' : 'Squash'
  return `过审全绿后自动 ${methodLabel} 合并${policy.deleteBranch ? '并删分支' : ''}（仓库 base 策略）`
}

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

function fmtAgyLine(label: string, group: AgyGroupQuota | null): string {
  if (!group) return `**${label}**：暂不可用`
  const h5 = group.fiveHourPct !== null ? `${group.fiveHourPct}%` : '—'
  const wk = group.weeklyPct !== null ? `${group.weeklyPct}%` : '—'
  return `**${label}**：5h **${h5}** ｜ 周 **${wk}**`
}

function fmtCodexLine(q: QuotaSnapshot): string {
  if (!q.codexLoggedIn) return '**Codex**：未登录'
  if (!q.codexBinary) return '**Codex**：未找到 CLI'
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
    return `**Codex${plan}**：${parts.join(' ｜ ')}${warn}`
  }
  const state = q.codexRateLimitedRecently ? '⚠️ 限流' : '✅ 可用'
  return `**Codex${plan}**：${state}（今日 ${q.codexTodayRuns} 次）`
}

function fmtOpenAiLine(q: QuotaSnapshot): string {
  if (!q.openaiApiConfigured) return '**OpenAI 赠金**：未配置'
  const rem = Math.max(0, q.openaiMonthlyBudgetUsd - q.openaiMonthlyEstimatedUsd)
  return `**OpenAI 赠金**：余 **\$${rem.toFixed(1)}**（已用 \$${q.openaiMonthlyEstimatedUsd.toFixed(2)}）`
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

/**
 * Feishu Card 2.0 — Human-in-the-loop approval card with live local quota snapshot.
 * Follows P0-P7: unique header focus, grouped column_set blocks, one primary_filled + secondary options.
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
    noticeLines.push(`⚠️ **已自动降级为人工审批**：${degradedReason}（为避免静默消耗 OpenAI 赠金，请手动确认通道）。`)
  }
  noticeLines.push(`<font color='grey'>推荐：${quota.recommendedReason} ｜ 合并策略：${policyText}。点击按钮开始审阅，不点不扣额度。</font>`)

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: `[待审批] Devil CI · ${pr.repo}#${pr.number} ${pr.title}`,
      },
    },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 审阅审批 · ${pr.repo}#${pr.number}` },
      subtitle: { tag: 'plain_text', content: pr.title.slice(0, 90) },
      template: 'blue',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '待人工审批' }, color: 'blue' },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'grey-50',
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
                  content: `<font color='grey'>提交分支</font>\n**${pr.headRefName}** → \`${pr.baseRefName}\``,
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
                  content: `<font color='grey'>改动与提交</font>\n**${pr.changedFiles}** 个文件 · \`${pr.headSha.slice(0, 7)}\``,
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
                  content: `<font color='grey'>查看变更</font>\n[打开 GitHub PR #${pr.number}](${pr.url})`,
                },
              ],
            },
          ],
        },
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
                    '**反重力套餐额度**',
                    fmtAgyLine('Gemini', quota.agyGemini),
                    fmtAgyLine('Claude', quota.agyClaude),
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
                    '**Codex & 云端额度**',
                    fmtCodexLine(quota),
                    fmtOpenAiLine(quota),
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
                makeButton('反重力 Gemini', { ...basePayload, choice: 'agy-gemini' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('反重力 Claude', { ...basePayload, choice: 'agy-claude' }, 'default', 'fill'),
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
                makeButton('Codex', { ...basePayload, choice: 'codex-local' }, 'default', 'fill'),
              ],
            },
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [
                makeButton('OpenAI 赠金', { ...basePayload, choice: 'openai-api' }, 'default', 'fill'),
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
      ],
    },
  }
}

function nowHms(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

export function buildRunningCard(params: {
  repo: string
  prNumber: number
  headSha: string
  channelLabel: string
  approverId?: string
  autoDispatched?: boolean
  quotaReason?: string
  mergePolicy?: PipelineMergePolicy
  actionsRunUrl?: string
  prUrl?: string
}): Record<string, unknown> {
  const isAuto = params.autoDispatched === true
  const title = isAuto
    ? `Devil CI 已自动开跑 · ${params.repo}#${params.prNumber}`
    : `Devil CI 审阅中 · ${params.repo}#${params.prNumber}`
  const tagText = isAuto ? '自动执行' : '执行中'
  const intro = isAuto
    ? `基础门禁已全绿，已自动选用本机最充裕免费套餐 **${params.channelLabel}**${params.quotaReason ? `（${params.quotaReason}）` : ''} 在隔离只读 worktree 中执行 12 项 5 关魔鬼审阅 + 二审法官。`
    : `已由审批人批准，正在本机隔离只读 worktree 中使用 **${params.channelLabel}** 执行 12 项 5 关魔鬼审阅 + 二审法官。`
  const policyLine = params.mergePolicy
    ? `\n合并策略：**${fmtMergePolicy(params.mergePolicy)}**`
    : ''
  const footerUrl = params.actionsRunUrl ?? (params.prUrl ? `${params.prUrl}/checks` : undefined)
  const elements: Record<string, unknown>[] = [
    {
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'blue-50',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          padding: '8px',
          elements: [
            {
              tag: 'markdown',
              content: `${intro}${policyLine}\n<font color='grey'>各阶段进度会实时同步到 GitHub PR Checks（1. Plan ~ 6. Judge & Gate），完成后将推送完整报告。</font>`,
            },
          ],
        },
      ],
    },
  ]
  if (footerUrl) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: params.actionsRunUrl ? '查看 GitHub Actions 实时流水线' : '查看 GitHub PR Checks 实时进度' },
      type: 'default',
      width: 'fill',
      behaviors: [
        {
          type: 'open_url',
          default_url: footerUrl,
          pc_url: '',
          ios_url: '',
          android_url: '',
        },
      ],
    })
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: `[${tagText}] Devil CI · ${params.repo}#${params.prNumber} (${params.channelLabel})`,
      },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: `提交 ${params.headSha.slice(0, 7)} · ${params.channelLabel} · 开始于 ${nowHms()}` },
      template: 'wathet',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: tagText }, color: 'wathet' },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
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
          content: `<font color='grey'>本轮审阅已结束（${params.statusText}），完整历史战报已作为新消息发至群底（并追加写入 GitHub PR 评论，不覆盖历史）。</font>`,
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

export function buildResultCard(params: {
  pr: PrMetadata
  resolution: ChannelResolution
  verdict: DevilVerdict
  quotaAfter: QuotaSnapshot
  commentUrl?: string
  checkRunUrl?: string
  mergeResult?: DeterministicMergeResult
}): Record<string, unknown> {
  const { pr, resolution, verdict, quotaAfter, commentUrl, checkRunUrl, mergeResult } = params
  const isPass = verdict.conclusion === 'pass'
  const isBlocked = verdict.conclusion === 'blocked'
  const template = isPass ? 'green' : isBlocked ? 'red' : 'orange'
  const tagText = mergeResult?.merged
    ? '🎉 已自动合并'
    : isPass
      ? '✅ 审阅放行'
      : isBlocked
        ? `🛑 阻断 (${verdict.blocking_findings.length})`
        : '⚠️ 执行异常'
  const tagColor = isPass ? 'green' : isBlocked ? 'red' : 'orange'
  const bgColor = isPass ? 'green-50' : isBlocked ? 'red-50' : 'orange-50'
  const durationSec = (verdict.duration_ms / 1000).toFixed(1)
  const costText = resolution.backend === 'openai-agent'
    ? formatUsd(verdict.total_usage.estimated_cost_usd)
    : '$0 (本机套餐)'

  const detailLines: string[] = []
  if (isPass) {
    detailLines.push(`所有适用通道均通过 100% 路径覆盖与二审复核，已回写 GitHub 检查状态。`)
    if (mergeResult?.merged) {
      detailLines.push(`**🎉 自动合并完成**：${mergeResult.message}`)
    } else if (mergeResult && !mergeResult.merged) {
      detailLines.push(`**⚠️ 未自动合并**：${mergeResult.message}`)
    }
  } else if (isBlocked) {
    detailLines.push('**阻断项明细（前 8 项）：**')
    for (const item of verdict.blocking_findings.slice(0, 8)) {
      const p = `P${item.adjudication?.final_priority ?? item.finding.priority}`
      detailLines.push(`- **${p}** \`${item.finding.path}:${item.finding.line}\` — ${item.finding.title}`)
    }
    if (verdict.blocking_findings.length > 8) {
      detailLines.push(`- <font color='grey'>…其余 ${verdict.blocking_findings.length - 8} 项见 GitHub PR 完整评论</font>`)
    }
  } else {
    detailLines.push('**执行错误（按 Fail-Closed 阻断）：**')
    for (const err of verdict.errors.slice(0, 5)) {
      detailLines.push(`- \`${err.slice(0, 220)}\``)
    }
  }

  const quotaAfterLines = [
    fmtAgyLine('反重力 Gemini', quotaAfter.agyGemini),
    fmtAgyLine('反重力 Claude/GPT', quotaAfter.agyClaude),
  ].join(' ｜ ')

  const actionElements: Record<string, unknown>[] = []
  if (isPass && !mergeResult?.merged) {
    const mergePayload: MergeActionPayload = {
      kind: 'devil_ci_merge',
      repo: pr.repo,
      pr: pr.number,
      head_sha: pr.headSha,
    }
    actionElements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '✅ 一键 Squash 合并到主干' },
      type: 'primary_filled',
      width: 'fill',
      behaviors: [
        {
          type: 'callback',
          value: mergePayload,
        },
      ],
    })
  }
  actionElements.push({
    tag: 'button',
    text: { tag: 'plain_text', content: checkRunUrl ? '查看 GitHub Checks 行内报告' : '查看 GitHub PR 完整报告' },
    type: isPass && !mergeResult?.merged ? 'default' : 'primary_filled',
    width: 'fill',
    behaviors: [
      {
        type: 'open_url',
        default_url: checkRunUrl ?? commentUrl ?? pr.url,
        pc_url: '',
        ios_url: '',
        android_url: '',
      },
    ],
  })

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: {
        content: `[${tagText}] Devil CI · ${pr.repo}#${pr.number}`,
      },
    },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 审阅报告 · ${pr.repo}#${pr.number}` },
      subtitle: { tag: 'plain_text', content: pr.title.slice(0, 90) },
      template,
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: tagText }, color: tagColor },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: bgColor,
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
                  content: `<font color='grey'>最终结论</font>\n**${tagText}**`,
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
                  content: `<font color='grey'>执行引擎</font>\n**${resolution.label}**`,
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
                  content: `<font color='grey'>耗时 / 费用</font>\n**${durationSec}s** · ${costText}`,
                },
              ],
            },
          ],
        },
        {
          tag: 'markdown',
          content: detailLines.join('\n'),
        },
        {
          tag: 'markdown',
          content: `<font color='grey'>执行后剩余额度：${quotaAfterLines}</font>`,
        },
        ...actionElements,
      ],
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
        content: `[${tagText}] ${params.repo}#${params.prNumber}`,
      },
    },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 合并结果 · ${params.repo}#${params.prNumber}` },
      subtitle: { tag: 'plain_text', content: `提交 ${params.headSha.slice(0, 7)} · ${params.result.actor === 'github-app' ? 'GitHub App Bot' : '宿主机 gh'} · ${nowHms()}` },
      template,
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: tagText }, color: template },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements: [
        {
          tag: 'markdown',
          content: ok
            ? `🎉 ${params.result.message}${params.result.branchDeleted ? '，并已清理源分支。' : '。'}`
            : `⚠️ 未执行合并：${params.result.message}`,
        },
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
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: `Devil CI 执行失败 · ${params.repo}#${params.prNumber}` },
      subtitle: { tag: 'plain_text', content: `提交 ${params.headSha.slice(0, 7)} · ${params.channelLabel} · ${nowHms()}` },
      template: 'orange',
      text_tag_list: [
        { tag: 'text_tag', text: { tag: 'plain_text', content: '执行异常' }, color: 'orange' },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements: [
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
                  content: `执行过程中发生错误：\n\`${params.errorMessage.slice(0, 500)}\``,
                },
              ],
            },
          ],
        },
      ],
    },
  }
}
