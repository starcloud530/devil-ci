#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { listBuiltinChecks } from './builtin-checks.ts'
import { formatUsd } from './cost.ts'
import { planDevilReview, runDevilReview, runJudgeFromLanes, runSingleLane } from './engine.ts'
import {
  installMacLaunchAgent,
  patchFeishuMessageCard,
  runFeishuBridge,
  sendApprovalCardForPr,
  sendFeishuCard,
} from './feishu-bridge.ts'
import {
  buildApprovalCard,
  buildErrorCard,
  buildResultCard,
  buildRunningCard,
  type RunningStageProgress,
} from './feishu-cards.ts'
import { installSubmitMcpForAgy, runSubmitMcpServer } from './mcp-submit.ts'
import { fetchBaseLockedMergePolicy, fetchPrMetadata, getGitHubAppClient, runPrReview } from './pr.ts'
import { formatChannelShortLabel, inspectLocalQuota, type ReviewChannelId } from './quota.ts'
import { extractPriorFindingsFromComment } from './render.ts'
import {
  runPrJudgeSession,
  runPrMergeSession,
  runPrPlanSession,
  runPrRecheckSession,
  runPrReportSession,
  runPrStageSession,
} from './staged-pr.ts'
import type { DevilBackend, DevilMode, DevilReviewOptions, PrBackground, PriorFinding, ReviewLane } from './types.ts'

const VALID_LANES = new Set<ReviewLane>(['correctness', 'test-audit', 'contract-fact', 'security-cost'])

function parseArgs(argv: readonly string[]): { command: string; flags: Record<string, string | boolean> } {
  const command = argv[0] ?? 'help'
  const flags: Record<string, string | boolean> = {}
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!token.startsWith('--')) continue
    const eq = token.indexOf('=')
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { command, flags }
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = strFlag(flags, key)
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function nonNegIntFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = strFlag(flags, key)
  if (raw === undefined) return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

async function readPrEvent(path: string): Promise<PrBackground | undefined> {
  const raw = JSON.parse(await readFile(path, 'utf8')) as {
    pull_request?: { number?: number; title?: string; body?: string | null; html_url?: string; user?: { login?: string } }
  }
  const pr = raw.pull_request
  if (!pr || typeof pr.title !== 'string') return undefined
  return {
    number: typeof pr.number === 'number' ? pr.number : undefined,
    title: pr.title,
    body: typeof pr.body === 'string' ? pr.body : '',
    author: pr.user?.login,
    url: pr.html_url,
  }
}

async function loadPriors(flags: Record<string, string | boolean>): Promise<PriorFinding[]> {
  const priorJson = strFlag(flags, 'prior-findings')
  if (priorJson) {
    const parsed = JSON.parse(await readFile(priorJson, 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed as PriorFinding[] : []
  }
  const priorComment = strFlag(flags, 'prior-comment')
  if (priorComment) {
    const body = await readFile(priorComment, 'utf8')
    return extractPriorFindingsFromComment(body)
  }
  return []
}

async function buildBaseOptions(flags: Record<string, string | boolean>): Promise<DevilReviewOptions | null> {
  const repoPath = strFlag(flags, 'repo') ?? process.cwd()
  const baseRef = strFlag(flags, 'base')
  const headRef = strFlag(flags, 'head') ?? 'HEAD'
  const outputDir = strFlag(flags, 'output')
  if (!baseRef || !outputDir) {
    process.stderr.write('必须提供 --base 与 --output\n')
    process.exitCode = 2
    return null
  }
  const rawMode = strFlag(flags, 'mode') ?? 'nightmare'
  const mode: DevilMode = rawMode === 'strict' ? 'strict' : 'nightmare'
  const prEventPath = strFlag(flags, 'pr-event')
  const prBackground = prEventPath ? await readPrEvent(resolve(prEventPath)) : undefined
  const priorFindings = await loadPriors(flags)

  const rawBackend = strFlag(flags, 'backend') ?? process.env.DEVIL_CI_BACKEND
  const backend: DevilBackend | undefined = rawBackend === 'codex'
    ? 'codex'
    : rawBackend === 'agy'
      ? 'agy'
      : rawBackend === 'openai-agent'
        ? 'openai-agent'
        : undefined

  return {
    repoPath: resolve(repoPath),
    baseRef,
    headRef,
    outputDir: resolve(outputDir),
    mode,
    backend,
    rulesPath: strFlag(flags, 'rules-path'),
    prBackground,
    priorFindings,
    prosecutorModel: strFlag(flags, 'prosecutor-model') ?? process.env.DEVIL_CI_PROSECUTOR_MODEL,
    prosecutorReasoningEffort: strFlag(flags, 'prosecutor-effort') ?? process.env.DEVIL_CI_PROSECUTOR_EFFORT,
    judgeModel: strFlag(flags, 'judge-model') ?? process.env.DEVIL_CI_JUDGE_MODEL,
    judgeReasoningEffort: strFlag(flags, 'judge-effort') ?? process.env.DEVIL_CI_JUDGE_EFFORT,
    codexBinary: strFlag(flags, 'codex-bin'),
    codexUseLocalLogin: flags['codex-local-login'] === true,
    agyBinary: strFlag(flags, 'agy-bin'),
    apiKey: process.env.OPENAI_API_KEY,
    apiBaseUrl: process.env.OPENAI_BASE_URL,
    timeoutMs: (numFlag(flags, 'timeout-sec') ?? 600) * 1000,
    maxPathsPerShard: numFlag(flags, 'max-paths-per-shard'),
    maxShardsPerLane: numFlag(flags, 'max-shards'),
    concurrency: numFlag(flags, 'concurrency'),
    skipMergeTree: flags['skip-merge-tree'] === true,
  }
}

function printHelp(): void {
  process.stdout.write([
    'Devil CI — 噩梦级对抗式 AI 代码审查引擎',
    '',
    '用法：',
    '  devil-ci review --repo <dir> --base <ref> --head <ref> --output <dir> [选项]   # 一站式全流程',
    '  devil-ci plan   --repo <dir> --base <ref> --head <ref> --output <dir> [选项]   # 计算触发通道',
    '  devil-ci lane   --lane <name> --repo <dir> --base <ref> --head <ref> --output <dir>',
    '  devil-ci judge  --lanes-dir <dir> --repo <dir> --base <ref> --head <ref> --output <dir>',
    '  devil-ci checks [--json]                                                      # 列出引擎内置的通用检查库（确定性 + AI）',
    '  devil-ci extract-priors --input <comment.md> --output <priors.json>',
    '  devil-ci quota [--json]                                                       # 查看本机实时额度与推荐通道',
    '  devil-ci mcp-submit                                                           # 启动本地 stdio MCP 报告校验提交服务（供 agy/codex 调用）',
    '  devil-ci install-mcp [--agy-bin <path>]                                       # 将 devil-ci-submit 注册到本机 Antigravity (agy) MCP 配置',
    '  devil-ci github-app-check --repo <owner/repo>                                 # 验证 GitHub App 私钥、安装授权与临时令牌换取',
    '  devil-ci pr --repo <owner/repo> --pr <num> [--channel auto|auto-free|agy-gemini|agy-claude|codex-local|openai-api|gemini-api] [--publish-status] [--auto-merge] [--expected-head-sha <sha>] [--expected-base-sha <sha>] [--expected-base-ref <ref>] [--require-github-app] [--ignore-self-check <name>] [--notify-feishu]',
    '  devil-ci pr-plan    --repo <owner/repo> --pr <num> --session-id <id> [同 pr 参数] # Prepare Workspace：隔离合入树、选免费套餐、输出 stages_matrix 与 auto_merge',
    '  devil-ci pr-stage   --session-id <id> --stage-index <0..N>                       # Devil CI：执行单个 Stage 并实时翻绿飞书进度卡与 GitHub Checks',
    '  devil-ci pr-recheck --session-id <id>                                            # Recheck：独立二审法官裁决、发布 PR 评论与 Files Changed 行内批注',
    '  devil-ci pr-merge   --session-id <id> [--ignore-self-check "Auto Merge,Report"]  # Auto Merge：按 base 锁定 merge.auto=true 原子合入',
    '  devil-ci pr-report  --session-id <id> [--github-ci-result <status>]              # Report：收口飞书 Card 1、推送最终飞书 Card 2 战报并清理工作区',
    '  devil-ci pr-judge   --session-id <id> [--ignore-self-check <name>]               # 兼容合并版终审（顺序执行 recheck -> merge -> report）',
    '  devil-ci feishu-send-approval --repo <owner/repo> --pr <num> (--chat-id <oc_xxx> | --user-id <ou_xxx>) [--profile <name>]',
    '  devil-ci feishu-bridge --repos <owner/repo,...> (--chat-id <oc_xxx> | --user-id <ou_xxx>) [--approver <ou_xxx>] [--profile <name>] [--auto-dispatch]',
    '  devil-ci feishu-install-service --repos <owner/repo,...> (--chat-id <oc_xxx> | --user-id <ou_xxx>) [--approver <ou_xxx>] [--profile <name>] [--auto-dispatch]',
    '',
    '退出码：0=通过，1=阻断（有 P0/P1/高置信 P2），2=执行异常（Fail-Closed）',
    '',
  ].join('\n'))
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2))

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp()
    return
  }

  if (command === 'checks') {
    const list = listBuiltinChecks()
    if (flags.json === true) {
      process.stdout.write(JSON.stringify(list, null, 2) + '\n')
    } else {
      const lines = [
        'Devil CI 内置通用检查库（5 关 fail_fast 漏斗 · 可在 .devilci/pipeline.yaml 用 `extends: builtin:default` 一键继承或按项 `uses:` 编排）：',
        '',
      ]
      for (const item of list) {
        const stageTag = item.kind === 'judge' ? '[终审门禁]' : `[Stage ${item.stageOrder}]`
        const kindTag = item.kind === 'hybrid' ? '确定性快检+AI' : item.kind === 'judge' ? '独立二审法官' : 'AI深度审查'
        lines.push(`  ${stageTag} ${item.id.padEnd(32)} (${kindTag})  ${item.shortDescription}`)
      }
      lines.push('')
      process.stdout.write(lines.join('\n'))
    }
    return
  }

  if (command === 'extract-priors') {
    const input = strFlag(flags, 'input')
    const output = strFlag(flags, 'output')
    if (!input || !output) {
      process.stderr.write('extract-priors 需要 --input 与 --output\n')
      process.exitCode = 2
      return
    }
    const body = await readFile(resolve(input), 'utf8').catch(() => '')
    const priors = extractPriorFindingsFromComment(body)
    await writeFile(resolve(output), JSON.stringify(priors, null, 2) + '\n', 'utf8')
    return
  }

  if (command === 'quota') {
    const snapshot = await inspectLocalQuota({ agyBinary: strFlag(flags, 'agy-bin') })
    if (flags.json === true) {
      process.stdout.write(JSON.stringify(snapshot, null, 2) + '\n')
    } else {
      const g = snapshot.agyGemini
      const c = snapshot.agyClaude
      const cq = snapshot.codexQuota
      const codexPctText = cq?.primary
        ? `${cq.planType ? `${cq.planType.toUpperCase()} ` : ''}${cq.primary.windowLabel}余 ${cq.primary.remainingPct}%`
        : '暂无近期会话额度快照'
      process.stdout.write([
        `#1 反重力 Gemini Neon: 5h ${g?.fiveHourPct ?? '—'}% | 周 ${g?.weeklyPct ?? '—'}%`,
        `#2 反重力 Claude:      5h ${c?.fiveHourPct ?? '—'}% | 周 ${c?.weeklyPct ?? '—'}%`,
        `#3 本机 Codex Astra:   ${snapshot.codexBinary ? `已就绪 (${codexPctText})` : 'CLI未在PATH'} (auth=${snapshot.codexLoggedIn ? '已登录' : '未登录'}, 今日 ${snapshot.codexTodayRuns} 次)`,
        `#4 OpenAI Sol 6.2 API: ${snapshot.openaiApiConfigured ? `本月已用 $${snapshot.openaiMonthlyEstimatedUsd.toFixed(2)} / $${snapshot.openaiMonthlyBudgetUsd}` : '未配置 OPENAI_API_KEY'}`,
        `#5 Gemini Neon API:    ${snapshot.geminiApiConfigured ? `本月已用 $${snapshot.geminiMonthlyEstimatedUsd.toFixed(2)}` : '未配置 GEMINI_API_KEY'}`,
        `优先级首选通道:        ${formatChannelShortLabel(snapshot.recommended)} (${snapshot.recommendedReason})`,
        '',
      ].join('\n'))
    }
    return
  }

  if (command === 'mcp-submit') {
    await runSubmitMcpServer()
    return
  }

  if (command === 'install-mcp') {
    try {
      const installed = await installSubmitMcpForAgy({ agyBinary: strFlag(flags, 'agy-bin') })
      process.stdout.write(
        `[devil-ci:mcp] 已注册本地 stdio MCP 服务 "${installed.serverName}"\n  command: ${installed.command} ${installed.args.join(' ')}\n`,
      )
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:mcp] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-plan') {
    const repo = strFlag(flags, 'repo')
    const prNumber = numFlag(flags, 'pr')
    const sessionId = strFlag(flags, 'session-id')
    if (!repo || !prNumber || !sessionId) {
      process.stderr.write('pr-plan 需要 --repo <owner/repo>、--pr <number> 与 --session-id <id>\n')
      process.exitCode = 2
      return
    }
    const rawChannel = (strFlag(flags, 'channel') ?? 'auto-free') as ReviewChannelId
    const notifyFeishu = flags['notify-feishu'] === true
    const feishuProfile = strFlag(flags, 'feishu-profile') ?? process.env.DEVIL_CI_FEISHU_PROFILE?.trim()
    const feishuChatId = strFlag(flags, 'feishu-chat-id') ?? process.env.DEVIL_CI_FEISHU_CHAT_ID?.trim()
    const feishuUserId = strFlag(flags, 'feishu-user-id') ?? process.env.DEVIL_CI_FEISHU_USER_ID?.trim()
    const feishuTarget = notifyFeishu && (feishuChatId || feishuUserId)
      ? { chatId: feishuChatId, userId: feishuUserId }
      : undefined
    const actionsRunUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined
    try {
      const planned = await runPrPlanSession({
        repo,
        prNumber,
        sessionId,
        channel: rawChannel,
        mode: strFlag(flags, 'mode') === 'strict' ? 'strict' : 'nightmare',
        publishStatus: flags['publish-status'] === true,
        autoMerge: flags['auto-merge'] === true,
        expectedHeadSha: strFlag(flags, 'expected-head-sha'),
        expectedBaseSha: strFlag(flags, 'expected-base-sha'),
        expectedBaseRef: strFlag(flags, 'expected-base-ref'),
        requireGitHubApp: flags['require-github-app'] === true,
        ignoreSelfCheck: strFlag(flags, 'ignore-self-check'),
        statusContext: strFlag(flags, 'status-context'),
        concurrency: numFlag(flags, 'concurrency'),
        timeoutMs: (numFlag(flags, 'timeout-sec') ?? 600) * 1000,
        feishuTarget,
        feishuProfile,
        actionsRunUrl,
        githubOutputPath: strFlag(flags, 'github-output'),
      })
      process.stdout.write(
        `[devil-ci:pr-plan] session=${planned.sessionId} engine=${planned.channelLabel} stages=${planned.stageCount} judge=${planned.judgeName}\n`,
      )
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[devil-ci:pr-plan] FATAL: ${msg}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-stage') {
    const sessionId = strFlag(flags, 'session-id')
    const stageIndex = nonNegIntFlag(flags, 'stage-index')
    if (!sessionId || stageIndex === undefined) {
      process.stderr.write('pr-stage 需要 --session-id <id> 与 --stage-index <0..N>\n')
      process.exitCode = 2
      return
    }
    try {
      const res = await runPrStageSession({ sessionId, stageIndex })
      process.stdout.write(
        `[devil-ci:pr-stage] stage=${stageIndex}:${res.stageName} status=${res.status} blocking=${res.blockingCount} errors=${res.errorCount} duration=${Math.round(res.durationMs / 1000)}s\n`,
      )
      if (res.status === 'blocked') process.exitCode = 1
      else if (res.status === 'error') process.exitCode = 2
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:pr-stage] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-recheck') {
    const sessionId = strFlag(flags, 'session-id')
    if (!sessionId) {
      process.stderr.write('pr-recheck 需要 --session-id <id>\n')
      process.exitCode = 2
      return
    }
    try {
      const res = await runPrRecheckSession({ sessionId })
      process.stdout.write(
        `[devil-ci:pr-recheck] conclusion=${res.verdict.conclusion} blocking=${res.verdict.blocking_findings.length} errors=${res.verdict.errors.length} report=${res.reportPath}\n`,
      )
      if (res.verdict.conclusion === 'blocked') process.exitCode = 1
      else if (res.verdict.conclusion === 'error') process.exitCode = 2
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:pr-recheck] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-merge') {
    const sessionId = strFlag(flags, 'session-id')
    if (!sessionId) {
      process.stderr.write('pr-merge 需要 --session-id <id>\n')
      process.exitCode = 2
      return
    }
    try {
      const res = await runPrMergeSession({
        sessionId,
        ignoreSelfCheck: strFlag(flags, 'ignore-self-check'),
      })
      if (res.skipped) {
        process.stdout.write('[devil-ci:pr-merge] skipped (merge.auto=false)\n')
        return
      }
      process.stdout.write(
        `[devil-ci:pr-merge] merged=${Boolean(res.mergeResult?.merged)} actor=${res.mergeResult?.actor ?? 'unknown'} msg=${res.mergeResult?.message ?? ''}\n`,
      )
      if (!res.mergeResult?.merged) process.exitCode = 1
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:pr-merge] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-report') {
    const sessionId = strFlag(flags, 'session-id')
    if (!sessionId) {
      process.stderr.write('pr-report 需要 --session-id <id>\n')
      process.exitCode = 2
      return
    }
    try {
      const cancelledFlag = flags.cancelled === true || strFlag(flags, 'cancelled')?.toLowerCase() === 'true'
      const res = await runPrReportSession({
        sessionId,
        githubCiResult: strFlag(flags, 'github-ci-result'),
        cancelled: cancelledFlag,
        ignoreSelfCheck: strFlag(flags, 'ignore-self-check'),
      })
      process.stdout.write(
        `[devil-ci:pr-report] sent_feishu=${res.sentFeishu} conclusion=${res.conclusion}\n`,
      )
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:pr-report] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr-judge') {
    const sessionId = strFlag(flags, 'session-id')
    if (!sessionId) {
      process.stderr.write('pr-judge 需要 --session-id <id>\n')
      process.exitCode = 2
      return
    }
    try {
      const res = await runPrJudgeSession({
        sessionId,
        ignoreSelfCheck: strFlag(flags, 'ignore-self-check'),
      })
      process.stdout.write(
        `[devil-ci:pr-judge] conclusion=${res.verdict.conclusion} blocking=${res.verdict.blocking_findings.length} merged=${Boolean(res.mergeResult?.merged)} report=${res.reportPath}\n`,
      )
      if (res.verdict.conclusion === 'blocked') process.exitCode = 1
      else if (res.verdict.conclusion === 'error') process.exitCode = 2
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:pr-judge] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'github-app-check') {
    const repo = strFlag(flags, 'repo')
    if (!repo) {
      process.stderr.write('github-app-check 需要 --repo <owner/repo>\n')
      process.exitCode = 2
      return
    }
    try {
      const client = getGitHubAppClient()
      if (!client) {
        process.stderr.write('未配置 DEVIL_CI_GITHUB_APP_ID（当前回退为本机 gh CLI 模式）\n')
        process.exitCode = 1
        return
      }
      const token = await client.getInstallationToken(repo)
      const repoInfo = await client.repoRequest<{ full_name: string; private: boolean; permissions?: Record<string, boolean> }>(
        repo,
        'GET',
        `/repos/${repo}`,
      )
      process.stdout.write(
        `[devil-ci:github-app] OK app_id=${client.appId} repo=${repoInfo.full_name} private=${repoInfo.private} token_prefix=${token.slice(0, 8)}***\n`,
      )
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:github-app] FAILED: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'pr') {
    const repo = strFlag(flags, 'repo')
    const prNumber = numFlag(flags, 'pr')
    if (!repo || !prNumber) {
      process.stderr.write('pr 命令需要 --repo <owner/repo> 与 --pr <number>\n')
      process.exitCode = 2
      return
    }
    const rawChannel = (strFlag(flags, 'channel') ?? 'auto') as ReviewChannelId
    const validChannels = new Set<ReviewChannelId>(['auto', 'auto-free', 'agy-gemini', 'agy-claude', 'codex-local', 'openai-api', 'gemini-api'])
    if (!validChannels.has(rawChannel)) {
      process.stderr.write(`未知 --channel: ${rawChannel}\n`)
      process.exitCode = 2
      return
    }
    const notifyFeishu = flags['notify-feishu'] === true
    const feishuProfile = strFlag(flags, 'feishu-profile') ?? process.env.DEVIL_CI_FEISHU_PROFILE?.trim()
    const feishuChatId = strFlag(flags, 'feishu-chat-id') ?? process.env.DEVIL_CI_FEISHU_CHAT_ID?.trim()
    const feishuUserId = strFlag(flags, 'feishu-user-id') ?? process.env.DEVIL_CI_FEISHU_USER_ID?.trim()
    const feishuTarget = notifyFeishu && (feishuChatId || feishuUserId)
      ? { chatId: feishuChatId, userId: feishuUserId }
      : null
    const actionsRunUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined
    const triggerLabel = actionsRunUrl
      ? 'Self-Hosted Actions · Base CI Passed'
      : rawChannel === 'auto-free'
        ? '本机自动执行（免费套餐）'
        : '本机 CLI 审阅'
    let startedHeadSha = 'unknown'
    let startedLabel: string = rawChannel
    let liveMessageId: string | undefined
    let liveCardContext: Parameters<typeof buildRunningCard>[0] | null = null
    let liveStageProgress: RunningStageProgress[] = []

    const patchLiveCard = async (headerOverride?: { title: string; template: 'wathet' | 'green' | 'red' | 'orange' }) => {
      if (!feishuTarget || !liveMessageId || !liveCardContext) return
      await patchFeishuMessageCard({
        messageId: liveMessageId,
        larkProfile: feishuProfile,
        card: buildRunningCard({
          ...liveCardContext,
          stageProgress: liveStageProgress,
          headerStatusOverride: headerOverride,
        }),
      }).catch(() => {})
    }

    try {
      const result = await runPrReview({
        repo,
        prNumber,
        channel: rawChannel,
        mode: strFlag(flags, 'mode') === 'strict' ? 'strict' : 'nightmare',
        publishStatus: flags['publish-status'] === true,
        autoMerge: flags['auto-merge'] === true,
        expectedHeadSha: strFlag(flags, 'expected-head-sha'),
        expectedBaseSha: strFlag(flags, 'expected-base-sha'),
        expectedBaseRef: strFlag(flags, 'expected-base-ref'),
        requireGitHubApp: flags['require-github-app'] === true,
        ignoreSelfCheck: strFlag(flags, 'ignore-self-check'),
        triggerLabel,
        statusContext: strFlag(flags, 'status-context'),
        concurrency: numFlag(flags, 'concurrency'),
        timeoutMs: (numFlag(flags, 'timeout-sec') ?? 600) * 1000,
        onProgress: (m) => process.stderr.write(`[devil-ci:pr] ${m}\n`),
        onStageEvent: async (ev) => {
          if (!feishuTarget || !liveMessageId) return
          if (ev.type === 'plan_done') {
            liveStageProgress = [
              ...(ev.stages ?? ev.activeLanes.map((l) => ({ id: l, name: ev.stepNames[l] ?? l }))).map((st) => ({
                id: st.id,
                name: st.name,
                status: 'pending' as const,
              })),
              { id: 'judge', name: ev.judgeName, status: 'pending' as const },
            ]
            await patchLiveCard()
          } else if (ev.type === 'stage_start') {
            const p = liveStageProgress.find((s) => s.id === ev.stageId)
            if (p) {
              p.status = 'running'
              p.detail = `${ev.stepCount} 项审阅中`
              await patchLiveCard()
            }
          } else if (ev.type === 'stage_done') {
            const p = liveStageProgress.find((s) => s.id === ev.stageId)
            if (p) {
              p.status = ev.status
              p.durationMs = ev.durationMs
              p.detail = ev.status === 'passed' ? '0 阻断' : ev.status === 'blocked' ? `${ev.blockingCount} 阻断` : '异常'
              await patchLiveCard()
            }
          } else if (ev.type === 'fail_fast_triggered' && ev.skippedStages) {
            for (const sk of ev.skippedStages) {
              const p = liveStageProgress.find((s) => s.id === sk.id)
              if (p) {
                p.status = 'skipped'
                p.detail = `fail_fast at ${ev.stageName}`
              }
            }
            await patchLiveCard()
          } else if (ev.type === 'judge_start') {
            const p = liveStageProgress.find((s) => s.id === 'judge')
            if (p) {
              p.status = 'running'
              p.detail = `裁决 ${ev.candidateCount} 项`
              await patchLiveCard()
            }
          } else if (ev.type === 'judge_done') {
            const p = liveStageProgress.find((s) => s.id === 'judge')
            if (p) {
              p.status = ev.conclusion === 'pass' ? 'passed' : ev.conclusion === 'blocked' ? 'blocked' : 'error'
              p.detail = ev.conclusion === 'pass' ? '已放行' : ev.conclusion === 'blocked' ? `${ev.blocking} 阻断` : `${ev.errors} 异常`
            }
            await patchLiveCard({
              title: ev.conclusion === 'pass'
                ? `✅ PR #${prNumber} Devil CI Completed · ${repo.split('/').pop()}`
                : ev.conclusion === 'blocked'
                  ? `🛑 PR #${prNumber} Devil CI Blocked · ${repo.split('/').pop()}`
                  : `⚠️ PR #${prNumber} Devil CI Error · ${repo.split('/').pop()}`,
              template: ev.conclusion === 'pass' ? 'green' : ev.conclusion === 'blocked' ? 'red' : 'orange',
            })
          }
        },
        onStarted: async ({ pr, resolution, quotaBefore, mergePolicy }) => {
          startedHeadSha = pr.headSha
          startedLabel = resolution.label
          if (!feishuTarget) return
          liveCardContext = {
            repo: pr.repo,
            prNumber: pr.number,
            prTitle: pr.title,
            prAuthor: pr.author,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            headSha: pr.headSha,
            channelLabel: resolution.label,
            channelTier: resolution.tier,
            autoDispatched: true,
            triggerLabel,
            quotaReason: rawChannel === 'auto-free' ? quotaBefore.recommendedFreeReason : quotaBefore.recommendedReason,
            mergePolicy,
            actionsRunUrl,
            prUrl: pr.url,
          }
          liveMessageId = await sendFeishuCard({
            target: feishuTarget,
            larkProfile: feishuProfile,
            card: buildRunningCard(liveCardContext),
          }).catch((e) => {
            process.stderr.write(`[devil-ci:pr] 飞书开跑通知发送失败（非致命）: ${e instanceof Error ? e.message : String(e)}\n`)
            return undefined
          })
        },
      })
      if (feishuTarget) {
        await sendFeishuCard({
          target: feishuTarget,
          larkProfile: feishuProfile,
          card: buildResultCard({
            pr: result.pr,
            resolution: result.resolution,
            verdict: result.verdict,
            quotaAfter: result.quotaAfter,
            commentUrl: result.commentUrl,
            checkRunUrl: result.checkRunUrl,
            actionsRunUrl: result.actionsRunUrl ?? actionsRunUrl,
            mergePolicy: result.mergePolicy,
            mergeResult: result.mergeResult,
            mergedAt: result.mergedAt,
            baseChecks: result.baseChecks,
            stageSummaries: result.stageSummaries,
          }),
        }).catch((e) => process.stderr.write(`[devil-ci:pr] 飞书报告通知发送失败（非致命）: ${e instanceof Error ? e.message : String(e)}\n`))
      }
      process.stdout.write(
        `[devil-ci:pr] ${result.pr.repo}#${result.pr.number} engine=${result.resolution.label} conclusion=${result.verdict.conclusion} blocking=${result.verdict.blocking_findings.length} merged=${Boolean(result.mergeResult?.merged)} report=${result.reportPath}\n`,
      )
      if (result.verdict.conclusion === 'blocked') process.exitCode = 1
      else if (result.verdict.conclusion === 'error') process.exitCode = 2
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (feishuTarget) {
        if (msg.includes('no_free_channel_available')) {
          try {
            const [prMeta, quotaNow] = await Promise.all([
              fetchPrMetadata(repo, prNumber),
              inspectLocalQuota(),
            ])
            const mergePolicy = await fetchBaseLockedMergePolicy(repo, prMeta.baseSha)
            await sendFeishuCard({
              target: feishuTarget,
              larkProfile: feishuProfile,
              card: buildApprovalCard({
                pr: prMeta,
                quota: quotaNow,
                mergePolicy,
                degradedReason: quotaNow.recommendedFreeReason,
              }),
            })
          } catch {
            await sendFeishuCard({
              target: feishuTarget,
              larkProfile: feishuProfile,
              card: buildErrorCard({
                repo,
                prNumber,
                headSha: startedHeadSha,
                channelLabel: startedLabel,
                errorMessage: msg,
                actionsRunUrl,
              }),
            }).catch(() => {})
          }
        } else {
          await sendFeishuCard({
            target: feishuTarget,
            larkProfile: feishuProfile,
            card: buildErrorCard({
              repo,
              prNumber,
              headSha: startedHeadSha,
              channelLabel: startedLabel,
              errorMessage: msg,
              actionsRunUrl,
            }),
          }).catch(() => {})
        }
      }
      process.stderr.write(`[devil-ci:pr] FATAL: ${msg}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'feishu-send-approval') {
    const repo = strFlag(flags, 'repo')
    const prNumber = numFlag(flags, 'pr')
    const chatId = strFlag(flags, 'chat-id')
    const userId = strFlag(flags, 'user-id')
    if (!repo || !prNumber || (!chatId && !userId)) {
      process.stderr.write('feishu-send-approval 需要 --repo、--pr 以及 --chat-id 或 --user-id\n')
      process.exitCode = 2
      return
    }
    try {
      const res = await sendApprovalCardForPr({
        repo,
        prNumber,
        target: { chatId, userId },
        larkProfile: strFlag(flags, 'profile'),
      })
      process.stdout.write(`[devil-ci:feishu] 已发送审批卡片: ${repo}#${prNumber}@${res.headSha.slice(0, 7)} message_id=${res.messageId ?? 'unknown'}\n`)
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:feishu] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'feishu-install-service') {
    const rawRepos = strFlag(flags, 'repos')
    const chatId = strFlag(flags, 'chat-id')
    const userId = strFlag(flags, 'user-id')
    if (!rawRepos || (!chatId && !userId)) {
      process.stderr.write('feishu-install-service 需要 --repos <owner/repo,...> 以及 --chat-id 或 --user-id\n')
      process.exitCode = 2
      return
    }
    const repos = rawRepos.split(',').map((s) => s.trim()).filter(Boolean)
    const rawApprovers = strFlag(flags, 'approver')
    const allowedApprovers = rawApprovers
      ? rawApprovers.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    try {
      const installed = await installMacLaunchAgent({
        repos,
        target: { chatId, userId },
        larkProfile: strFlag(flags, 'profile'),
        allowedApprovers,
        autoDispatch: flags['auto-dispatch'] === true,
        envFile: strFlag(flags, 'env-file'),
      })
      process.stdout.write(
        `[devil-ci:service] 已安装并启动 macOS 开机自启服务\n  label: ${installed.label}\n  plist: ${installed.plistPath}\n  log:   ${installed.logPath}\n`,
      )
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:service] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  if (command === 'feishu-bridge') {
    const rawRepos = strFlag(flags, 'repos')
    const chatId = strFlag(flags, 'chat-id')
    const userId = strFlag(flags, 'user-id')
    if (!rawRepos || (!chatId && !userId)) {
      process.stderr.write('feishu-bridge 需要 --repos <owner/repo,...> 以及 --chat-id 或 --user-id\n')
      process.exitCode = 2
      return
    }
    const repos = rawRepos.split(',').map((s) => s.trim()).filter(Boolean)
    const rawApprovers = strFlag(flags, 'approver')
    const allowedApprovers = rawApprovers
      ? rawApprovers.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    try {
      await runFeishuBridge({
        repos,
        target: { chatId, userId },
        larkProfile: strFlag(flags, 'profile'),
        allowedApprovers,
        pollIntervalSec: numFlag(flags, 'poll-sec'),
        statusContext: strFlag(flags, 'status-context'),
        mode: strFlag(flags, 'mode') === 'strict' ? 'strict' : 'nightmare',
        autoDispatch: flags['auto-dispatch'] === true,
      })
    } catch (err: unknown) {
      process.stderr.write(`[devil-ci:feishu-bridge] FATAL: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 2
    }
    return
  }

  const baseOptions = await buildBaseOptions(flags)
  if (!baseOptions) return

  try {
    if (command === 'plan') {
      const plan = await planDevilReview(baseOptions)
      process.stdout.write(JSON.stringify(plan) + '\n')
      return
    }

    if (command === 'lane') {
      const lane = strFlag(flags, 'lane') as ReviewLane | undefined
      if (!lane || !VALID_LANES.has(lane)) {
        process.stderr.write('lane 命令需要 --lane correctness|test-audit|contract-fact|security-cost\n')
        process.exitCode = 2
        return
      }
      const bundle = await runSingleLane({ ...baseOptions, onlyLane: lane })
      const findings = bundle.shards.reduce((s, r) => s + (r.report?.findings.length ?? 0), 0)
      process.stdout.write(
        `[devil-ci:lane] lane=${lane} shards=${bundle.shards.length} findings=${findings} errors=${bundle.errors.length} est_cost=${formatUsd(bundle.usage.estimated_cost_usd)}\n`,
      )
      if (bundle.errors.length > 0) process.exitCode = 2
      return
    }

    if (command === 'judge') {
      const lanesDir = strFlag(flags, 'lanes-dir')
      if (!lanesDir) {
        process.stderr.write('judge 命令需要 --lanes-dir <dir>\n')
        process.exitCode = 2
        return
      }
      const verdict = await runJudgeFromLanes({ ...baseOptions, lanesDir: resolve(lanesDir) })
      process.stdout.write(
        `[devil-ci:judge] conclusion=${verdict.conclusion} blocking=${verdict.blocking_findings.length} advisory=${verdict.advisory_findings.length} dismissed=${verdict.dismissed_findings.length} errors=${verdict.errors.length} est_cost=${formatUsd(verdict.total_usage.estimated_cost_usd)}\n`,
      )
      if (verdict.conclusion === 'blocked') process.exitCode = 1
      else if (verdict.conclusion === 'error') process.exitCode = 2
      return
    }

    if (command === 'review') {
      const verdict = await runDevilReview(baseOptions)
      process.stdout.write(
        `[devil-ci] conclusion=${verdict.conclusion} blocking=${verdict.blocking_findings.length} advisory=${verdict.advisory_findings.length} dismissed=${verdict.dismissed_findings.length} errors=${verdict.errors.length} est_cost=${formatUsd(verdict.total_usage.estimated_cost_usd)}\n`,
      )
      if (verdict.conclusion === 'blocked') process.exitCode = 1
      else if (verdict.conclusion === 'error') process.exitCode = 2
      return
    }

    process.stderr.write(`未知命令: ${command}\n`)
    printHelp()
    process.exitCode = 2
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[devil-ci] FATAL: ${message}\n`)
    process.exitCode = 2
  }
}

void main()
