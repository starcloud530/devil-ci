import { execFile } from 'node:child_process'
import { access, mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type ReviewChannelId = 'auto' | 'auto-free' | 'agy-gemini' | 'agy-claude' | 'codex-local' | 'openai-api'
export type ConcreteChannelId = Exclude<ReviewChannelId, 'auto' | 'auto-free'>
export type FreeChannelId = Exclude<ConcreteChannelId, 'openai-api'>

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

export type CodexWindowQuota = {
  windowLabel: string
  windowMinutes: number
  usedPct: number
  remainingPct: number
  resetsAt?: string
}

export type CodexQuota = {
  planType: string | null
  primary: CodexWindowQuota | null
  secondary: CodexWindowQuota | null
  minRemainingPct: number | null
  capturedAt?: string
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
  codexQuota: CodexQuota | null
  codexTodayRuns: number
  codexRateLimitedRecently: boolean
  openaiApiConfigured: boolean
  openaiMonthlyBudgetUsd: number
  openaiMonthlyEstimatedUsd: number
  recommended: ConcreteChannelId
  recommendedReason: string
  recommendedFree: FreeChannelId | null
  recommendedFreeReason: string
}

export type ChannelResolution = {
  channel: ConcreteChannelId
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
  channel: ConcreteChannelId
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

function formatWindowLabel(windowMinutes: number): string {
  if (windowMinutes >= 10080) return '周'
  if (windowMinutes >= 1440) return `${Math.round(windowMinutes / 1440)}天`
  if (windowMinutes >= 60) return `${Math.round(windowMinutes / 60)}h`
  return `${windowMinutes}m`
}

function parseCodexWindow(
  raw: unknown,
  nowSec: number,
): CodexWindowQuota | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.used_percent !== 'number' || typeof r.window_minutes !== 'number') return null
  const resetsAtSec = typeof r.resets_at === 'number' ? r.resets_at : null
  const expired = resetsAtSec !== null && nowSec >= resetsAtSec
  const usedPct = expired ? 0 : Math.min(100, Math.max(0, Math.round(r.used_percent)))
  const remainingPct = 100 - usedPct
  return {
    windowLabel: formatWindowLabel(r.window_minutes),
    windowMinutes: r.window_minutes,
    usedPct,
    remainingPct,
    resetsAt: resetsAtSec ? new Date(resetsAtSec * 1000).toISOString() : undefined,
  }
}

export function parseCodexRolloutRateLimits(tailText: string, now = new Date()): CodexQuota | null {
  const nowSec = now.getTime() / 1000
  const lines = tailText.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim()
    if (!line || !line.startsWith('{') || !line.includes('rate_limits')) continue
    try {
      const parsed = JSON.parse(line) as {
        timestamp?: string
        payload?: {
          type?: string
          rate_limits?: {
            limit_id?: string
            plan_type?: string | null
            primary?: unknown
            secondary?: unknown
          }
        }
      }
      const rl = parsed.payload?.rate_limits
      if (!rl) continue
      if (rl.limit_id && rl.limit_id !== 'codex') continue
      const primary = parseCodexWindow(rl.primary, nowSec)
      const secondary = parseCodexWindow(rl.secondary, nowSec)
      if (!primary && !secondary) continue
      const vals = [primary?.remainingPct, secondary?.remainingPct].filter((v): v is number => typeof v === 'number')
      return {
        planType: typeof rl.plan_type === 'string' ? rl.plan_type : null,
        primary,
        secondary,
        minRemainingPct: vals.length > 0 ? Math.min(...vals) : null,
        capturedAt: typeof parsed.timestamp === 'string' ? parsed.timestamp : undefined,
      }
    } catch {
      continue
    }
  }
  return null
}

async function readTailBytes(filePath: string, maxBytes = 128 * 1024): Promise<string> {
  const fh = await open(filePath, 'r')
  try {
    const st = await fh.stat()
    const size = st.size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    if (length <= 0) return ''
    const buf = Buffer.allocUnsafe(length)
    await fh.read(buf, 0, length, start)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

async function findRecentCodexRollouts(codexHome: string, limit = 6): Promise<string[]> {
  const sessionsRoot = join(codexHome, 'sessions')
  const files: Array<{ path: string; mtimeMs: number }> = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    // Sort descending so newest YYYY/MM/DD directories are inspected first.
    entries.sort((a, b) => b.name.localeCompare(a.name))
    const dirsToVisit = depth < 3 ? entries.filter((e) => e.isDirectory()).slice(0, 3) : []
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const full = join(dir, entry.name)
        try {
          const st = await stat(full)
          files.push({ path: full, mtimeMs: st.mtimeMs })
        } catch {
          // Ignore disappeared file.
        }
      }
    }
    for (const d of dirsToVisit) {
      await walk(join(dir, d.name), depth + 1)
    }
  }
  await walk(sessionsRoot, 0)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files.slice(0, limit).map((f) => f.path)
}

export async function readLocalCodexQuota(codexHome: string, now = new Date()): Promise<CodexQuota | null> {
  const candidates = await findRecentCodexRollouts(codexHome, 6)
  for (const file of candidates) {
    try {
      const tail = await readTailBytes(file)
      const quota = parseCodexRolloutRateLimits(tail, now)
      if (quota) return quota
    } catch {
      continue
    }
  }
  return null
}

export function chooseBestFreeChannel(input: {
  agyGemini: AgyGroupQuota | null
  agyClaude: AgyGroupQuota | null
  codexReady: boolean
  codexRemainingPct?: number | null
  codexRateLimitedRecently: boolean
}): { channel: FreeChannelId | null; reason: string } {
  const claudeMin = input.agyClaude?.minPct ?? -1
  const geminiMin = input.agyGemini?.minPct ?? -1
  const codexMin = input.codexReady && !input.codexRateLimitedRecently
    ? (typeof input.codexRemainingPct === 'number' ? input.codexRemainingPct : -1)
    : -1

  const candidates: Array<{ channel: FreeChannelId; pct: number; label: string }> = [
    { channel: 'agy-claude', pct: claudeMin, label: '反重力 Claude' },
    { channel: 'agy-gemini', pct: geminiMin, label: '反重力 Gemini' },
    { channel: 'codex-local', pct: codexMin, label: '本机 Codex' },
  ]
  const ranked = candidates.filter((c) => c.pct >= 15)

  if (ranked.length > 0) {
    ranked.sort((a, b) => b.pct - a.pct)
    const best = ranked[0]!
    return {
      channel: best.channel,
      reason: `${best.label} 剩余 ${best.pct}%（最充裕）`,
    }
  }
  if (input.codexReady && !input.codexRateLimitedRecently && (input.codexRemainingPct === null || input.codexRemainingPct === undefined)) {
    return {
      channel: 'codex-local',
      reason: '反重力额度偏低，自动切本机 Codex 套餐',
    }
  }
  if (claudeMin > 0 || geminiMin > 0 || codexMin > 0) {
    const best = candidates.sort((a, b) => b.pct - a.pct)[0]!
    return {
      channel: best.channel,
      reason: `${best.label} 仍有剩余额度 (${best.pct}%)`,
    }
  }
  return {
    channel: null,
    reason: '本机免费套餐（反重力 Gemini / Claude / 本机 Codex）额度均已见底或不可用',
  }
}

export function chooseRecommendedChannel(input: {
  agyGemini: AgyGroupQuota | null
  agyClaude: AgyGroupQuota | null
  codexReady: boolean
  codexRemainingPct?: number | null
  codexRateLimitedRecently: boolean
  openaiApiConfigured: boolean
}): { channel: ConcreteChannelId; reason: string } {
  const free = chooseBestFreeChannel(input)
  if (free.channel) {
    return { channel: free.channel, reason: free.reason }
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

  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
  const codexBinary = await findCodexBinary()
  const codexAuthPath = join(codexHome, 'auth.json')
  const codexLoggedIn = await fileExists(codexAuthPath)
  const codexQuota = codexLoggedIn ? await readLocalCodexQuota(codexHome, now) : null
  const codexTodayRuns = todayEntry?.codexLocalRuns ?? 0
  const lastLimitedMs = todayEntry?.codexLastRateLimitedAt ? Date.parse(todayEntry.codexLastRateLimitedAt) : 0
  const codexRateLimitedRecently = lastLimitedMs > 0 && (now.getTime() - lastLimitedMs) < 3 * 60 * 60 * 1000

  const openaiApiConfigured = Boolean(process.env.OPENAI_API_KEY?.trim())
  const codexReady = Boolean(codexBinary && codexLoggedIn)

  const recFree = chooseBestFreeChannel({
    agyGemini,
    agyClaude,
    codexReady,
    codexRemainingPct: codexQuota?.minRemainingPct ?? null,
    codexRateLimitedRecently,
  })
  const rec = chooseRecommendedChannel({
    agyGemini,
    agyClaude,
    codexReady,
    codexRemainingPct: codexQuota?.minRemainingPct ?? null,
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
    codexQuota,
    codexTodayRuns,
    codexRateLimitedRecently,
    openaiApiConfigured,
    openaiMonthlyBudgetUsd: monthlyBudget,
    openaiMonthlyEstimatedUsd: monthUsd,
    recommended: rec.channel,
    recommendedReason: rec.reason,
    recommendedFree: recFree.channel,
    recommendedFreeReason: recFree.reason,
  }
}

export function resolveChannelConfig(
  requested: ReviewChannelId,
  snapshot: QuotaSnapshot,
): ChannelResolution {
  let channel: ConcreteChannelId
  if (requested === 'auto-free') {
    if (!snapshot.recommendedFree) {
      throw new Error(`no_free_channel_available: ${snapshot.recommendedFreeReason}（auto-free 模式禁止自动消耗 OpenAI 付费 API）`)
    }
    channel = snapshot.recommendedFree
  } else if (requested === 'auto') {
    channel = snapshot.recommended
  } else {
    channel = requested
  }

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

export function formatChannelShortLabel(channel: ConcreteChannelId): string {
  switch (channel) {
    case 'agy-gemini': return '反重力 Gemini'
    case 'agy-claude': return '反重力 Claude/GPT'
    case 'codex-local': return '本机 Codex'
    case 'openai-api': return 'OpenAI GPT-6 赠金'
  }
}
