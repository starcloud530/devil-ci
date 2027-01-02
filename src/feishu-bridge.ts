import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  buildApprovalCard,
  buildCompletedNoticeCard,
  buildErrorCard,
  buildMergeResultCard,
  buildResultCard,
  buildRunningCard,
  buildSkippedCard,
  type ApprovalActionPayload,
  type MergeActionPayload,
} from './feishu-cards.ts'
import {
  DEFAULT_GATE_CONTEXT,
  fetchBaseLockedMergePolicy,
  fetchPrMetadata,
  listPendingApprovalPrs,
  mergePrDeterministic,
  runPrReview,
} from './pr.ts'
import {
  defaultStateDir,
  formatChannelShortLabel,
  inspectLocalQuota,
  resolveChannelConfig,
} from './quota.ts'
import type { DevilMode } from './types.ts'

const execFileAsync = promisify(execFile)

export type FeishuTarget = {
  chatId?: string
  userId?: string
}

export type FeishuBridgeOptions = {
  repos: string[]
  target: FeishuTarget
  larkBinary?: string
  larkProfile?: string
  allowedApprovers?: string[]
  pollIntervalSec?: number
  statusContext?: string
  mode?: DevilMode
  autoDispatch?: boolean
  stateDir?: string
}

type BridgeState = {
  schema_version: 1
  notified: Record<string, { sentAt: string; messageId?: string }>
  completed: Record<string, { finishedAt: string; conclusion: string }>
}

function prKey(repo: string, pr: number, headSha: string): string {
  return `${repo}#${pr}@${headSha}`
}

async function readBridgeState(path: string): Promise<BridgeState> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<BridgeState>
    return {
      schema_version: 1,
      notified: raw.notified && typeof raw.notified === 'object' ? raw.notified : {},
      completed: raw.completed && typeof raw.completed === 'object' ? raw.completed : {},
    }
  } catch {
    return { schema_version: 1, notified: {}, completed: {} }
  }
}

async function writeBridgeState(path: string, state: BridgeState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

function larkBaseArgs(profile?: string): string[] {
  return profile ? ['--profile', profile] : []
}

export async function sendFeishuCard(params: {
  target: FeishuTarget
  card: Record<string, unknown>
  larkBinary?: string
  larkProfile?: string
}): Promise<string | undefined> {
  const bin = params.larkBinary ?? 'lark-cli'
  const args = [
    ...larkBaseArgs(params.larkProfile),
    'im', '+messages-send',
    '--as', 'bot',
    '--msg-type', 'interactive',
    '--content', JSON.stringify(params.card),
  ]
  if (params.target.chatId) {
    args.push('--chat-id', params.target.chatId)
  } else if (params.target.userId) {
    args.push('--user-id', params.target.userId)
  } else {
    throw new Error('必须提供飞书 --chat-id 或 --user-id')
  }
  const { stdout, stderr } = await execFileAsync(bin, args, { maxBuffer: 5 * 1024 * 1024, timeout: 30_000 })
  const parsed = JSON.parse(stdout) as { ok?: boolean; data?: { message_id?: string }; error?: { message?: string } }
  if (parsed.ok === false) {
    throw new Error(`lark-cli 发送卡片失败: ${parsed.error?.message ?? stderr}`)
  }
  return parsed.data?.message_id
}

export async function updateFeishuCardByToken(params: {
  token: string
  card: Record<string, unknown>
  larkBinary?: string
  larkProfile?: string
}): Promise<void> {
  const bin = params.larkBinary ?? 'lark-cli'
  const args = [
    ...larkBaseArgs(params.larkProfile),
    'api', 'POST', '/open-apis/interactive/v1/card/update',
    '--as', 'bot',
    '--data', JSON.stringify({ token: params.token, card: params.card }),
  ]
  const { stdout, stderr } = await execFileAsync(bin, args, { maxBuffer: 5 * 1024 * 1024, timeout: 30_000 })
  const parsed = JSON.parse(stdout) as { ok?: boolean; error?: { message?: string } }
  if (parsed.ok === false) {
    throw new Error(`lark-cli 更新卡片失败: ${parsed.error?.message ?? stderr}`)
  }
}

export async function patchFeishuMessageCard(params: {
  messageId: string
  card: Record<string, unknown>
  larkBinary?: string
  larkProfile?: string
}): Promise<void> {
  const bin = params.larkBinary ?? 'lark-cli'
  const args = [
    ...larkBaseArgs(params.larkProfile),
    'im', 'messages', 'patch',
    '--as', 'bot',
    '--message-id', params.messageId,
    '--data', JSON.stringify({ content: JSON.stringify(params.card) }),
  ]
  const { stdout, stderr } = await execFileAsync(bin, args, { maxBuffer: 5 * 1024 * 1024, timeout: 30_000 })
  const parsed = JSON.parse(stdout) as { ok?: boolean; error?: { message?: string } }
  if (parsed.ok === false) {
    throw new Error(`lark-cli 原地更新卡片失败: ${parsed.error?.message ?? stderr}`)
  }
}

export async function sendApprovalCardForPr(params: {
  repo: string
  prNumber: number
  target: FeishuTarget
  larkBinary?: string
  larkProfile?: string
  stateDir?: string
}): Promise<{ messageId?: string; headSha: string }> {
  const stateDir = params.stateDir ?? defaultStateDir()
  const [pr, quota] = await Promise.all([
    fetchPrMetadata(params.repo, params.prNumber, stateDir),
    inspectLocalQuota({ ledgerPath: join(stateDir, 'quota-ledger.json') }),
  ])
  const mergePolicy = await fetchBaseLockedMergePolicy(params.repo, pr.baseSha, stateDir)
  const card = buildApprovalCard({ pr, quota, mergePolicy })
  const messageId = await sendFeishuCard({
    target: params.target,
    card,
    larkBinary: params.larkBinary,
    larkProfile: params.larkProfile,
  })
  return { messageId, headSha: pr.headSha }
}

function parseCardPayload(rawActionValue: unknown): ApprovalActionPayload | MergeActionPayload | null {
  let obj: unknown = rawActionValue
  if (typeof rawActionValue === 'string') {
    try {
      obj = JSON.parse(rawActionValue)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  if (typeof rec.repo !== 'string' || typeof rec.pr !== 'number' || typeof rec.head_sha !== 'string') return null
  if (rec.kind === 'devil_ci_merge') {
    return {
      kind: 'devil_ci_merge',
      repo: rec.repo,
      pr: rec.pr,
      head_sha: rec.head_sha,
    }
  }
  if (rec.kind !== 'devil_ci_approval') return null
  const validChoices = new Set(['auto', 'auto-free', 'agy-gemini', 'agy-claude', 'codex-local', 'openai-api', 'gemini-api', 'skip'])
  if (typeof rec.choice !== 'string' || !validChoices.has(rec.choice)) return null
  return {
    kind: 'devil_ci_approval',
    repo: rec.repo,
    pr: rec.pr,
    head_sha: rec.head_sha,
    choice: rec.choice as ApprovalActionPayload['choice'],
    auto_merge: rec.auto_merge === true,
  }
}

export async function runFeishuBridge(options: FeishuBridgeOptions): Promise<void> {
  const larkBinary = options.larkBinary ?? 'lark-cli'
  const stateDir = options.stateDir ?? defaultStateDir()
  const statePath = join(stateDir, 'bridge-state.json')
  const statusContext = options.statusContext ?? DEFAULT_GATE_CONTEXT
  const pollMs = Math.max(10, options.pollIntervalSec ?? 30) * 1000
  const allowedSet = options.allowedApprovers && options.allowedApprovers.length > 0
    ? new Set(options.allowedApprovers)
    : null
  const inFlight = new Set<string>()

  const log = (msg: string) => {
    process.stdout.write(`[devil-feishu-bridge ${new Date().toISOString()}] ${msg}\n`)
  }

  const dispatchAutoReview = async (
    pr: Awaited<ReturnType<typeof listPendingApprovalPrs>>[number],
    quota: Awaited<ReturnType<typeof inspectLocalQuota>>,
    mergePolicy: Awaited<ReturnType<typeof fetchBaseLockedMergePolicy>>,
  ): Promise<void> => {
    const key = prKey(pr.repo, pr.number, pr.headSha)
    const freeChannel = quota.recommendedFree!
    const channelLabel = formatChannelShortLabel(freeChannel)
    log(`自动派发审阅: ${key} -> ${channelLabel} (${quota.recommendedFreeReason}) merge.auto=${mergePolicy.auto}`)

    await sendFeishuCard({
      target: options.target,
      card: buildRunningCard({
        repo: pr.repo,
        prNumber: pr.number,
        prTitle: pr.title,
        prAuthor: pr.author,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        headSha: pr.headSha,
        channelLabel,
        channelTier: freeChannel === 'agy-gemini' ? 1 : freeChannel === 'agy-claude' ? 2 : 3,
        autoDispatched: true,
        quotaReason: quota.recommendedFreeReason,
        mergePolicy,
        prUrl: pr.url,
      }),
      larkBinary,
      larkProfile: options.larkProfile,
    }).catch((e) => log(`发送自动开跑卡片失败 (${key}): ${e instanceof Error ? e.message : String(e)}`))

    try {
      const result = await runPrReview({
        repo: pr.repo,
        prNumber: pr.number,
        channel: 'auto-free',
        mode: options.mode ?? 'nightmare',
        publishStatus: true,
        triggerLabel: '本机自动派发（免费套餐）',
        statusContext,
        stateDir,
        onProgress: (m) => log(`[${key}] ${m}`),
      })

      await sendFeishuCard({
        target: options.target,
        card: buildResultCard({
          pr: result.pr,
          resolution: result.resolution,
          verdict: result.verdict,
          quotaAfter: result.quotaAfter,
          commentUrl: result.commentUrl,
          checkRunUrl: result.checkRunUrl,
          actionsRunUrl: result.actionsRunUrl,
          mergePolicy: result.mergePolicy,
          mergeResult: result.mergeResult,
          mergedAt: result.mergedAt,
          baseChecks: result.baseChecks,
          stageSummaries: result.stageSummaries,
        }),
        larkBinary,
        larkProfile: options.larkProfile,
      }).catch((e) => log(`发送结果卡片失败 (${key}): ${e instanceof Error ? e.message : String(e)}`))

      const st = await readBridgeState(statePath)
      st.completed[key] = {
        finishedAt: new Date().toISOString(),
        conclusion: result.verdict.conclusion,
      }
      await writeBridgeState(statePath, st)
      log(`自动审阅完成: ${key} conclusion=${result.verdict.conclusion} merged=${Boolean(result.mergeResult?.merged)}`)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      log(`自动审阅异常 (${key}): ${message}`)
      await sendFeishuCard({
        target: options.target,
        card: buildErrorCard({
          repo: pr.repo,
          prNumber: pr.number,
          headSha: pr.headSha,
          channelLabel,
          errorMessage: message,
        }),
        larkBinary,
        larkProfile: options.larkProfile,
      }).catch(() => {})
    } finally {
      inFlight.delete(key)
    }
  }

  const pollPending = async () => {
    const state = await readBridgeState(statePath)
    let dirty = false
    for (const repo of options.repos) {
      let prs
      try {
        prs = await listPendingApprovalPrs(repo, statusContext, stateDir)
      } catch (err: unknown) {
        log(`轮询 ${repo} 失败: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      for (const pr of prs) {
        const key = prKey(pr.repo, pr.number, pr.headSha)
        if (state.notified[key] || state.completed[key] || inFlight.has(key)) continue
        try {
          const [quota, mergePolicy] = await Promise.all([
            inspectLocalQuota({ ledgerPath: join(stateDir, 'quota-ledger.json') }),
            fetchBaseLockedMergePolicy(pr.repo, pr.baseSha, stateDir),
          ])

          if (options.autoDispatch && quota.recommendedFree) {
            // Persist idempotent lock BEFORE launching async run so restarts or next poll tick never double-dispatch.
            inFlight.add(key)
            state.notified[key] = { sentAt: new Date().toISOString(), messageId: 'auto-dispatched' }
            dirty = true
            await writeBridgeState(statePath, state)
            dirty = false
            void dispatchAutoReview(pr, quota, mergePolicy)
            continue
          }

          const degradedReason = options.autoDispatch && !quota.recommendedFree
            ? quota.recommendedFreeReason
            : undefined
          const card = buildApprovalCard({ pr, quota, mergePolicy, degradedReason })
          const messageId = await sendFeishuCard({
            target: options.target,
            card,
            larkBinary,
            larkProfile: options.larkProfile,
          })
          state.notified[key] = { sentAt: new Date().toISOString(), messageId }
          dirty = true
          log(`${degradedReason ? '免费套餐耗尽，已降级发送审批卡片' : '已发送审批卡片'}: ${key} (msg=${messageId ?? 'unknown'})`)
        } catch (err: unknown) {
          log(`处理待审 PR 失败 (${key}): ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    if (dirty) await writeBridgeState(statePath, state)
  }

  const handleCardEvent = async (event: Record<string, unknown>) => {
    const payload = parseCardPayload(event.action_value)
    if (!payload) return

    const operatorId = typeof event.operator_id === 'string' ? event.operator_id : ''
    const token = typeof event.token === 'string' ? event.token : ''
    const chatId = typeof event.chat_id === 'string' && event.chat_id ? event.chat_id : options.target.chatId
    const replyTarget: FeishuTarget = chatId ? { chatId } : options.target

    if (allowedSet && !allowedSet.has(operatorId)) {
      log(`忽略未授权点击: operator=${operatorId} target=${prKey(payload.repo, payload.pr, payload.head_sha)}`)
      return
    }

    const key = prKey(payload.repo, payload.pr, payload.head_sha)
    if (inFlight.has(key)) {
      log(`忽略重复点击（已在执行中）: ${key}`)
      return
    }
    inFlight.add(key)

    try {
      if (payload.kind === 'devil_ci_merge') {
        log(`收到一键合并指令: ${key} (operator=${operatorId})`)
        let mergeRes
        try {
          const prMeta = await fetchPrMetadata(payload.repo, payload.pr, stateDir).catch(() => null)
          const mergePolicy = prMeta
            ? await fetchBaseLockedMergePolicy(payload.repo, prMeta.baseSha, stateDir)
            : undefined
          mergeRes = await mergePrDeterministic({
            repo: payload.repo,
            prNumber: payload.pr,
            expectedHeadSha: payload.head_sha,
            method: mergePolicy?.method ?? 'squash',
            deleteBranch: mergePolicy?.deleteBranch ?? true,
            stateDir,
          })
        } catch (err: unknown) {
          mergeRes = {
            merged: false,
            message: err instanceof Error ? err.message : String(err),
            actor: 'gh-cli' as const,
          }
        }
        await sendFeishuCard({
          target: replyTarget,
          card: buildMergeResultCard({
            repo: payload.repo,
            prNumber: payload.pr,
            headSha: payload.head_sha,
            result: mergeRes,
          }),
          larkBinary,
          larkProfile: options.larkProfile,
        }).catch((e) => log(`发送合并结果卡片失败: ${e instanceof Error ? e.message : String(e)}`))
        log(`一键合并结果 (${key}): merged=${mergeRes.merged} actor=${mergeRes.actor} msg=${mergeRes.message}`)
        return
      }

      if (payload.choice === 'skip') {
        if (token) {
          await updateFeishuCardByToken({
            token,
            card: buildSkippedCard({ repo: payload.repo, prNumber: payload.pr, headSha: payload.head_sha }),
            larkBinary,
            larkProfile: options.larkProfile,
          }).catch((e) => log(`更新跳过卡片失败: ${e instanceof Error ? e.message : String(e)}`))
        }
        const state = await readBridgeState(statePath)
        state.completed[key] = { finishedAt: new Date().toISOString(), conclusion: 'skipped' }
        await writeBridgeState(statePath, state)
        log(`审批跳过: ${key} (operator=${operatorId})`)
        return
      }

      const preQuota = await inspectLocalQuota({ ledgerPath: join(stateDir, 'quota-ledger.json') })
      const resolvedPreview = resolveChannelConfig(payload.choice, preQuota)
      const channelLabel = payload.choice === 'auto'
        ? `自动(${formatChannelShortLabel(resolvedPreview.channel)})`
        : resolvedPreview.label

      if (token) {
        await updateFeishuCardByToken({
          token,
          card: buildRunningCard({
            repo: payload.repo,
            prNumber: payload.pr,
            headSha: payload.head_sha,
            channelLabel,
            approverId: operatorId,
          }),
          larkBinary,
          larkProfile: options.larkProfile,
        }).catch((e) => log(`更新执行中卡片失败: ${e instanceof Error ? e.message : String(e)}`))
      }

      log(`审批通过: ${key} choice=${payload.choice} auto_merge=${Boolean(payload.auto_merge)} -> ${resolvedPreview.label} (operator=${operatorId})`)
      try {
        const result = await runPrReview({
          repo: payload.repo,
          prNumber: payload.pr,
          channel: payload.choice,
          mode: options.mode ?? 'nightmare',
          publishStatus: true,
          autoMerge: payload.auto_merge === true,
          triggerLabel: '本机人工审批触发',
          statusContext,
          stateDir,
          onProgress: (m) => log(`[${key}] ${m}`),
        })

        const reportCard = buildResultCard({
          pr: result.pr,
          resolution: result.resolution,
          verdict: result.verdict,
          quotaAfter: result.quotaAfter,
          commentUrl: result.commentUrl,
          checkRunUrl: result.checkRunUrl,
          actionsRunUrl: result.actionsRunUrl,
          mergePolicy: result.mergePolicy,
          mergeResult: result.mergeResult,
          mergedAt: result.mergedAt,
          baseChecks: result.baseChecks,
          stageSummaries: result.stageSummaries,
        })
        const statusText = result.mergeResult?.merged
          ? '已自动合并'
          : result.verdict.conclusion === 'pass'
            ? '审阅放行'
            : result.verdict.conclusion === 'blocked'
              ? `阻断 ${result.verdict.blocking_findings.length} 项`
              : '执行异常'
        const template = result.verdict.conclusion === 'pass'
          ? 'green'
          : result.verdict.conclusion === 'blocked'
            ? 'red'
            : 'orange'
        // 1) Close the original approval card in place so no zombie "审阅中" card remains.
        if (token) {
          await updateFeishuCardByToken({
            token,
            card: buildCompletedNoticeCard({
              repo: payload.repo,
              prNumber: payload.pr,
              headSha: payload.head_sha,
              channelLabel: result.resolution.label,
              statusText,
              template,
            }),
            larkBinary,
            larkProfile: options.larkProfile,
          }).catch(() => {})
        }
        // 2) Always send a brand-new report message so Feishu pushes an alert & preserves every round in chat history.
        await sendFeishuCard({
          target: replyTarget,
          card: reportCard,
          larkBinary,
          larkProfile: options.larkProfile,
        })

        const state = await readBridgeState(statePath)
        state.completed[key] = {
          finishedAt: new Date().toISOString(),
          conclusion: result.verdict.conclusion,
        }
        await writeBridgeState(statePath, state)
        log(`审阅完成并上报飞书与 GitHub: ${key} conclusion=${result.verdict.conclusion}`)
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        log(`审阅异常 (${key}): ${message}`)
        if (token) {
          await updateFeishuCardByToken({
            token,
            card: buildCompletedNoticeCard({
              repo: payload.repo,
              prNumber: payload.pr,
              headSha: payload.head_sha,
              channelLabel,
              statusText: '执行异常',
              template: 'orange',
            }),
            larkBinary,
            larkProfile: options.larkProfile,
          }).catch(() => {})
        }
        const errorCard = buildErrorCard({
          repo: payload.repo,
          prNumber: payload.pr,
          headSha: payload.head_sha,
          channelLabel,
          errorMessage: message,
        })
        await sendFeishuCard({
          target: replyTarget,
          card: errorCard,
          larkBinary,
          larkProfile: options.larkProfile,
        }).catch(() => {})
      }
    } finally {
      inFlight.delete(key)
    }
  }

  log(`启动飞书长连接监听 card.action.trigger (profile=${options.larkProfile ?? 'default'}, autoDispatch=${Boolean(options.autoDispatch)}, repos=${options.repos.join(',')})`)
  const consumer = spawn(
    larkBinary,
    [...larkBaseArgs(options.larkProfile), 'event', 'consume', 'card.action.trigger', '--as', 'bot'],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )

  const stderrRl = createInterface({ input: consumer.stderr })
  stderrRl.on('line', (line) => {
    log(`[lark-event] ${line}`)
  })

  const stdoutRl = createInterface({ input: consumer.stdout })
  stdoutRl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith('{')) return
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>
      void handleCardEvent(event)
    } catch {
      log(`忽略非 JSON 事件行: ${trimmed.slice(0, 120)}`)
    }
  })

  // Initial poll + periodic poll.
  void pollPending()
  const pollTimer = setInterval(() => {
    void pollPending()
  }, pollMs)

  const shutdown = () => {
    clearInterval(pollTimer)
    consumer.stdin.end()
    consumer.kill('SIGTERM')
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  await new Promise<void>((resolvePromise, rejectPromise) => {
    consumer.on('error', (err) => {
      clearInterval(pollTimer)
      rejectPromise(err)
    })
    consumer.on('close', (code) => {
      clearInterval(pollTimer)
      log(`lark-cli event consume 已退出 (code=${code ?? 0})`)
      resolvePromise()
    })
  })
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export async function installMacLaunchAgent(params: {
  repos: string[]
  target: FeishuTarget
  larkProfile?: string
  allowedApprovers?: string[]
  autoDispatch?: boolean
  envFile?: string
  label?: string
}): Promise<{ plistPath: string; logPath: string; label: string }> {
  if (process.platform !== 'darwin') {
    throw new Error('feishu-install-service 目前仅支持 macOS launchd')
  }
  const label = params.label ?? 'io.devil-ci.feishu-bridge'
  const here = dirname(fileURLToPath(import.meta.url))
  const cliJsPath = resolve(here, 'cli.js')
  const projectRoot = here.endsWith(join('dist', 'src')) ? resolve(here, '..', '..') : resolve(here, '..')
  const stateDir = defaultStateDir()
  const logsDir = join(stateDir, 'logs')
  const logPath = join(logsDir, 'feishu-bridge.log')
  const runnerScript = join(stateDir, 'run-feishu-bridge.sh')
  const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
  const plistPath = join(launchAgentsDir, `${label}.plist`)

  await Promise.all([
    mkdir(logsDir, { recursive: true, mode: 0o700 }),
    mkdir(launchAgentsDir, { recursive: true }),
  ])

  const bridgeArgs: string[] = [
    'feishu-bridge',
    '--repos', params.repos.join(','),
  ]
  if (params.larkProfile) bridgeArgs.push('--profile', params.larkProfile)
  if (params.target.chatId) bridgeArgs.push('--chat-id', params.target.chatId)
  else if (params.target.userId) bridgeArgs.push('--user-id', params.target.userId)
  if (params.allowedApprovers && params.allowedApprovers.length > 0) {
    bridgeArgs.push('--approver', params.allowedApprovers.join(','))
  }
  if (params.autoDispatch) {
    bridgeArgs.push('--auto-dispatch')
  }

  const envFile = params.envFile ? resolve(params.envFile) : join(projectRoot, '.env.local')
  const nodeBin = process.execPath
  const pathEnv = `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
  const quotedArgs = bridgeArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')

  const scriptContent = [
    '#!/bin/zsh',
    'set -euo pipefail',
    `export PATH="${pathEnv}"`,
    `if [ -f "${envFile}" ]; then`,
    '  set -a',
    `  source "${envFile}"`,
    '  set +a',
    'fi',
    `exec "${nodeBin}" "${cliJsPath}" ${quotedArgs}`,
    '',
  ].join('\n')
  await writeFile(runnerScript, scriptContent, { encoding: 'utf8', mode: 0o700 })

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>${xmlEscape(runnerScript)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(projectRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`
  await writeFile(plistPath, plist, { encoding: 'utf8', mode: 0o644 })

  const uid = process.getuid?.()
  if (typeof uid === 'number') {
    await execFileAsync('launchctl', ['bootout', `gui/${uid}`, plistPath]).catch(() => {})
    await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, plistPath])
    await execFileAsync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]).catch(() => {})
  }
  return { plistPath, logPath, label }
}
