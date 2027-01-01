#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { listBuiltinChecks } from './builtin-checks.ts'
import { formatUsd } from './cost.ts'
import { planDevilReview, runDevilReview, runJudgeFromLanes, runSingleLane } from './engine.ts'
import { installMacLaunchAgent, runFeishuBridge, sendApprovalCardForPr, sendFeishuCard } from './feishu-bridge.ts'
import { buildApprovalCard, buildErrorCard, buildResultCard, buildRunningCard } from './feishu-cards.ts'
import { fetchBaseLockedMergePolicy, fetchPrMetadata, getGitHubAppClient, runPrReview } from './pr.ts'
import { formatChannelShortLabel, inspectLocalQuota, type ReviewChannelId } from './quota.ts'
import { extractPriorFindingsFromComment } from './render.ts'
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
    '  devil-ci github-app-check --repo <owner/repo>                                 # 验证 GitHub App 私钥、安装授权与临时令牌换取',
    '  devil-ci pr --repo <owner/repo> --pr <num> [--channel auto|auto-free|agy-gemini|agy-claude|codex-local|openai-api|gemini-api] [--publish-status] [--auto-merge] [--expected-head-sha <sha>] [--expected-base-sha <sha>] [--expected-base-ref <ref>] [--require-github-app] [--ignore-self-check <name>] [--notify-feishu]',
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
        onStarted: async ({ pr, resolution, quotaBefore, mergePolicy }) => {
          startedHeadSha = pr.headSha
          startedLabel = resolution.label
          if (!feishuTarget) return
          await sendFeishuCard({
            target: feishuTarget,
            larkProfile: feishuProfile,
            card: buildRunningCard({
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
            }),
          }).catch((e) => process.stderr.write(`[devil-ci:pr] 飞书开跑通知发送失败（非致命）: ${e instanceof Error ? e.message : String(e)}\n`))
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
