import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type ReviewChannelId = 'auto' | 'agy-gemini' | 'agy-claude' | 'codex-local' | 'openai-api'

export type AgyBucketQuota = {
  id: string
  window: string
  remainingFraction: number
  remainingPct: number
  resetTime?: string
}

export type AgyGroupQuota = {
  name: string
  fiveHourPct: number | null
  weeklyPct: number | null
  fiveHourReset?: string
  weeklyReset?: string
  minPct: number | null
}

export type QuotaLedger = {
  schema_version: 1
  daily: Record<string, {
    agyGeminiRuns: number
    agyClaudeRuns: number
    codexLocalRuns: number
    codexLastRateLimitedAt?: string
    openaiApiRuns: number
  }>
  monthlyOpenAiEstimatedUsd: Record<string, number>
}

export type QuotaSnapshot = {
  capturedAt: string
  agyAvailable: boolean
  agyBinary: string
  agyError?: string
  agyGemini: AgyGroupQuota | null
  agyClaude: AgyGroupQuota | null
  codexBinary: string | null
  codexLoggedIn: boolean
  codexTodayRuns: number
  codexRateLimitedRecently: boolean
  openaiApiConfigured: boolean
  openaiMonthlyBudgetUsd: number
  openaiMonthlyEstimatedUsd: number
  recommended: Exclude<ReviewChannelId, 'auto'>
  recommendedReason: string
}

export type ChannelResolution = {
  channel: Exclude<ReviewChannelId, 'auto'>
  label: string
  backend: 'agy' | 'codex' | 'openai-agent'
  prosecutorModel?: string
  judgeModel?: string
  prosecutorEffort: string
  judgeEffort: string
  codexUseLocalLogin?: boolean
  codexBinary?: string
  agyBinary?: string
}

export function defaultStateDir(): string {
  return process.env.DEVIL_CI_STATE_DIR?.trim() || join(homedir(), '.devil-ci')
}

export function defaultLedgerPath(): string {
  return join(defaultStateDir(), 'quota-ledger.json')
}

function todayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function monthKey(now = new Date()): string {
  return now.toISOString().slice(0, 7)
}

export async function readQuotaLedger(ledgerPath = defaultLedgerPath()): Promise<QuotaLedger> {
  try {
    const raw = JSON.parse(await readFile(ledgerPath, 'utf8')) as Partial<QuotaLedger>
    return {
      schema_version: 1,
      daily: raw.daily && typeof raw.daily === 'object' ? raw.daily : {},
      monthlyOpenAiEstimatedUsd: raw.monthlyOpenAiEstimatedUsd && typeof raw.monthlyOpenAiEstimatedUsd === 'object'
        ? raw.monthlyOpenAiEstimatedUsd
        : {},
    }
  } catch {
    return { schema_version: 1, daily: {}, monthlyOpenAiEstimatedUsd: {} }
  }
}

export async function recordChannelRun(params: {
  channel: Exclude<ReviewChannelId, 'auto'>
  estimatedCostUsd?: number | null
  rateLimited?: boolean
  ledgerPath?: string
  now?: Date
}): Promise<QuotaLedger> {
  const path = params.ledgerPath ?? defaultLedgerPath()
  const ledger = await readQuotaLedger(path)
  const day = todayKey(params.now)
  const month = monthKey(params.now)
  const entry = ledger.daily[day] ?? {
    agyGeminiRuns: 0,
    agyClaudeRuns: 0,
    codexLocalRuns: 0,
    openaiApiRuns: 0,
  }
  if (params.channel === 'agy-gemini') entry.agyGeminiRuns += 1
  else if (params.channel === 'agy-claude') entry.agyClaudeRuns += 1
  else if (params.channel === 'codex-local') {
    entry.codexLocalRuns += 1
    if (params.rateLimited) entry.codexLastRateLimitedAt = (params.now ?? new Date()).toISOString()
  } else if (params.channel === 'openai-api') {
    entry.openaiApiRuns += 1
    if (typeof params.estimatedCostUsd === 'number' && params.estimatedCostUsd > 0) {
      const prev = ledger.monthlyOpenAiEstimatedUsd[month] ?? 0
      ledger.monthlyOpenAiEstimatedUsd[month] = Math.round((prev + params.estimatedCostUsd) * 10_000) / 10_000
    }
  }
  ledger.daily[day] = entry
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(ledger, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return ledger
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

export async function findAgyBinary(): Promise<string> {
  const configured = process.env.DEVIL_CI_AGY_BIN?.trim()
  if (configured) return configured
  const localDefault = join(homedir(), '.local', 'bin', 'agy')
  if (await fileExists(localDefault)) return localDefault
  return 'agy'
}

export async function findCodexBinary(): Promise<string | null> {
  const configured = process.env.DEVIL_CI_CODEX_BIN?.trim()
  if (configured && await fileExists(configured)) return configured
  const candidates = [
    join(homedir(), '.local', 'bin', 'codex'),
    join(homedir(), '.bun', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    join(homedir(), 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'),
  ]
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate
  }
  try {
    const { stdout } = await execFileAsync('which', ['codex'], { timeout: 3000 })
    const found = stdout.trim().split(/\r?\n/)[0]?.trim()
    if (found) return found
  } catch {
    // Not on PATH.
  }
  return null
}

export function parseAgyUsageJson(rawStdout: string): {
  gemini: AgyGroupQuota | null
  claude: AgyGroupQuota | null
} {
  const parsed = JSON.parse(rawStdout) as {
    command?: {
      data?: {
        groups?: Array<{
          name?: string
          buckets?: Array<{
            id?: string
            window?: string
            remaining_fraction?: number
            reset_time?: string
          }>
        }>
      }
    }
  }
  const groups = parsed.command?.data?.groups ?? []
  const toGroup = (g: typeof groups[number]): AgyGroupQuota => {
    let fiveHourPct: number | null = null
    let weeklyPct: number | null = null
    let fiveHourReset: string | undefined
    let weeklyReset: string | undefined
    for (const b of g.buckets ?? []) {
      if (typeof b.remaining_fraction !== 'number') continue
      const pct = Math.round(b.remaining_fraction * 100)
      if (b.window === '5h') {
        fiveHourPct = pct
        fiveHourReset = b.reset_time
      } else if (b.window === 'weekly') {
        weeklyPct = pct
        weeklyReset = b.reset_time
      }
    }
    const nums = [fiveHourPct, weeklyPct].filter((v): v is number => v !== null)
    const minPct = nums.length > 0 ? Math.min(...nums) : null
    return {
      name: g.name ?? 'Unknown',
      fiveHourPct,
      weeklyPct,
      fiveHourReset,
      weeklyReset,
      minPct,
    }
  }

  let gemini: AgyGroupQuota | null = null
  let claude: AgyGroupQuota | null = null
  for (const g of groups) {
    const name = (g.name ?? '').toLowerCase()
    if (name.includes('gemini')) gemini = toGroup(g)
    else if (name.includes('claude') || name.includes('gpt')) claude = toGroup(g)
  }
  return { gemini, claude }
}

export function chooseRecommendedChannel(input: {
  agyGemini: AgyGroupQuota | null
  agyClaude: AgyGroupQuota | null
  codexReady: boolean
  codexRateLimitedRecently: boolean
  openaiApiConfigured: boolean
}): { channel: Exclude<ReviewChannelId, 'auto'>; reason: string } {
  const claudeMin = input.agyClaude?.minPct ?? -1
  const geminiMin = input.agyGemini?.minPct ?? -1

  if (claudeMin >= 15 || geminiMin >= 15) {
    if (claudeMin >= geminiMin) {
      return {
        channel: 'agy-claude',
        reason: `反重力 Claude/GPT 剩余 ${claudeMin}%（最充裕）`,
      }
    }
    return {
      channel: 'agy-gemini',
      reason: `反重力 Gemini 剩余 ${geminiMin}%（最充裕）`,
    }
  }
  if (input.codexReady && !input.codexRateLimitedRecently) {
    return {
      channel: 'codex-local',
      reason: '反重力额度偏低，自动切本机 Codex 套餐',
    }
  }
  if (claudeMin > 0 || geminiMin > 0) {
    const pick = claudeMin >= geminiMin ? 'agy-claude' : 'agy-gemini'
    return {
      channel: pick,
      reason: `反重力仍有剩余额度 (${Math.max(claudeMin, geminiMin)}%)`,
    }
  }
  if (input.openaiApiConfigured) {
    return {
      channel: 'openai-api',
      reason: '本机套餐额度不足，回退云端 OpenAI API 赠金',
    }
  }
  return {
    channel: input.codexReady ? 'codex-local' : 'agy-claude',
    reason: '默认回退通道',
  }
}

export async function inspectLocalQuota(options?: {
  agyBinary?: string
  ledgerPath?: string
  now?: Date
}): Promise<QuotaSnapshot> {
  const now = options?.now ?? new Date()
  const agyBinary = options?.agyBinary ?? await findAgyBinary()
  const ledger = await readQuotaLedger(options?.ledgerPath)
  const todayEntry = ledger.daily[todayKey(now)]
  const monthUsd = ledger.monthlyOpenAiEstimatedUsd[monthKey(now)] ?? 0
  const monthlyBudget = Number(process.env.DEVIL_CI_OPENAI_MONTHLY_BUDGET_USD ?? 200) || 200

  let agyAvailable = false
  let agyError: string | undefined
  let agyGemini: AgyGroupQuota | null = null
  let agyClaude: AgyGroupQuota | null = null

  try {
    const { stdout } = await execFileAsync(agyBinary, ['usage', '--json'], { timeout: 15_000 })
    const parsed = parseAgyUsageJson(stdout)
    agyGemini = parsed.gemini
    agyClaude = parsed.claude
    agyAvailable = Boolean(agyGemini || agyClaude)
  } catch (err: unknown) {
    agyError = err instanceof Error ? err.message : String(err)
  }

  const codexBinary = await findCodexBinary()
  const codexAuthPath = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json')
  const codexLoggedIn = await fileExists(codexAuthPath)
  const codexTodayRuns = todayEntry?.codexLocalRuns ?? 0
  const lastLimitedMs = todayEntry?.codexLastRateLimitedAt ? Date.parse(todayEntry.codexLastRateLimitedAt) : 0
  const codexRateLimitedRecently = lastLimitedMs > 0 && (now.getTime() - lastLimitedMs) < 3 * 60 * 60 * 1000

  const openaiApiConfigured = Boolean(process.env.OPENAI_API_KEY?.trim())
  const codexReady = Boolean(codexBinary && codexLoggedIn)

  const rec = chooseRecommendedChannel({
    agyGemini,
    agyClaude,
    codexReady,
    codexRateLimitedRecently,
    openaiApiConfigured,
  })

  return {
    capturedAt: now.toISOString(),
    agyAvailable,
    agyBinary,
    agyError,
    agyGemini,
    agyClaude,
    codexBinary,
    codexLoggedIn,
    codexTodayRuns,
    codexRateLimitedRecently,
    openaiApiConfigured,
    openaiMonthlyBudgetUsd: monthlyBudget,
    openaiMonthlyEstimatedUsd: monthUsd,
    recommended: rec.channel,
    recommendedReason: rec.reason,
  }
}

export function resolveChannelConfig(
  requested: ReviewChannelId,
  snapshot: QuotaSnapshot,
): ChannelResolution {
  const channel: Exclude<ReviewChannelId, 'auto'> = requested === 'auto' ? snapshot.recommended : requested

  if (channel === 'agy-gemini') {
    return {
      channel,
      label: '反重力 Gemini',
      backend: 'agy',
      prosecutorModel: process.env.DEVIL_CI_AGY_GEMINI_PROSECUTOR_MODEL?.trim() || 'gemini-4-neon-medium',
      judgeModel: process.env.DEVIL_CI_AGY_GEMINI_JUDGE_MODEL?.trim() || 'gemini-4-neon-high',
      prosecutorEffort: 'medium',
      judgeEffort: 'high',
      agyBinary: snapshot.agyBinary,
    }
  }
  if (channel === 'agy-claude') {
    return {
      channel,
      label: '反重力 Claude/GPT',
      backend: 'agy',
      prosecutorModel: process.env.DEVIL_CI_AGY_CLAUDE_PROSECUTOR_MODEL?.trim() || 'claude-sonnet-5-5-medium',
      judgeModel: process.env.DEVIL_CI_AGY_CLAUDE_JUDGE_MODEL?.trim() || 'claude-opus-5-5-high',
      prosecutorEffort: 'medium',
      judgeEffort: 'high',
      agyBinary: snapshot.agyBinary,
    }
  }
  if (channel === 'codex-local') {
    return {
      channel,
      label: '本机 Codex 套餐',
      backend: 'codex',
      prosecutorModel: process.env.DEVIL_CI_CODEX_LOCAL_PROSECUTOR_MODEL?.trim() || undefined,
      judgeModel: process.env.DEVIL_CI_CODEX_LOCAL_JUDGE_MODEL?.trim() || undefined,
      prosecutorEffort: 'medium',
      judgeEffort: 'high',
      codexUseLocalLogin: true,
      codexBinary: snapshot.codexBinary ?? 'codex',
    }
  }
  return {
    channel: 'openai-api',
    label: '云端 OpenAI GPT-6 赠金',
    backend: 'openai-agent',
    prosecutorModel: process.env.DEVIL_CI_OPENAI_PROSECUTOR_MODEL?.trim() || 'gpt-6.1-terra',
    judgeModel: process.env.DEVIL_CI_OPENAI_JUDGE_MODEL?.trim() || 'gpt-6.2-sol',
    prosecutorEffort: 'medium',
    judgeEffort: 'high',
  }
}

export function formatChannelShortLabel(channel: Exclude<ReviewChannelId, 'auto'>): string {
  switch (channel) {
    case 'agy-gemini': return '反重力 Gemini'
    case 'agy-claude': return '反重力 Claude/GPT'
    case 'codex-local': return '本机 Codex'
    case 'openai-api': return 'OpenAI GPT-6 赠金'
  }
}
