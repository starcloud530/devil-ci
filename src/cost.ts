export type TokenUsage = {
  model: string | null
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  estimated_cost_usd: number | null
  pricing_note: string
}

type ModelPricingPerMillion = {
  input: number
  cachedInput: number
  output: number
  label: string
}

// Reference USD per 1M tokens for OpenAI Codex / GPT-5 series.
// Falls back to conservative flagship estimate when model name is omitted or unrecognized.
const MODEL_PRICING: Array<{ match: RegExp; price: ModelPricingPerMillion }> = [
  { match: /gpt-5(?:\.\d+)?-mini/i, price: { input: 0.25, cachedInput: 0.025, output: 2.0, label: 'gpt-5-mini' } },
  { match: /gpt-5(?:\.\d+)?-nano/i, price: { input: 0.05, cachedInput: 0.005, output: 0.4, label: 'gpt-5-nano' } },
  { match: /gpt-5(?:\.\d+)?-pro/i, price: { input: 15.0, cachedInput: 1.5, output: 120.0, label: 'gpt-5-pro' } },
  { match: /codex|gpt-5/i, price: { input: 1.75, cachedInput: 0.175, output: 14.0, label: 'gpt-5/codex' } },
  { match: /o3-mini|o4-mini/i, price: { input: 1.1, cachedInput: 0.275, output: 4.4, label: 'o4-mini' } },
  { match: /o3/i, price: { input: 2.0, cachedInput: 0.5, output: 8.0, label: 'o3' } },
]

const DEFAULT_FALLBACK_PRICING: ModelPricingPerMillion = {
  input: 1.75,
  cachedInput: 0.175,
  output: 14.0,
  label: 'default-codex-estimate',
}

export function estimateCostUsd(
  model: string | null,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): { cost: number; note: string } {
  const matched = model ? MODEL_PRICING.find((entry) => entry.match.test(model)) : undefined
  const price = matched?.price ?? DEFAULT_FALLBACK_PRICING
  const uncachedInput = Math.max(0, inputTokens - cachedInputTokens)
  const cost = (
    (uncachedInput * price.input)
    + (cachedInputTokens * price.cachedInput)
    + (outputTokens * price.output)
  ) / 1_000_000
  const rounded = Math.round(cost * 10_000) / 10_000
  const note = matched ? `${price.label} 公开单价估算` : `${price.label} 估算（以账单为准）`
  return { cost: rounded, note }
}

/**
 * Parses `codex exec --json` JSONL stdout and aggregates all `turn.completed` usage events.
 */
export function parseCodexJsonlUsage(stdout: string, configuredModel?: string): TokenUsage {
  let detectedModel: string | null = configuredModel?.trim() || null
  let inputTokens = 0
  let cachedInputTokens = 0
  let outputTokens = 0
  let sawUsage = false

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (!detectedModel && typeof parsed.model === 'string' && parsed.model.trim()) {
      detectedModel = parsed.model.trim()
    }
    const usage = parsed.usage && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage)
      ? parsed.usage as Record<string, unknown>
      : null
    if (!usage) continue
    const inp = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
    const cached = typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : 0
    const out = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
    if (inp > 0 || cached > 0 || out > 0) {
      sawUsage = true
      inputTokens += inp
      cachedInputTokens += cached
      outputTokens += out
    }
  }

  if (!sawUsage) {
    return {
      model: detectedModel,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: null,
      pricing_note: '未捕获到 usage 事件',
    }
  }

  const { cost, note } = estimateCostUsd(detectedModel, inputTokens, cachedInputTokens, outputTokens)
  return {
    model: detectedModel,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    estimated_cost_usd: cost,
    pricing_note: note,
  }
}

export function sumUsage(items: readonly (TokenUsage | undefined | null)[]): TokenUsage {
  let inputTokens = 0
  let cachedInputTokens = 0
  let outputTokens = 0
  let totalCost = 0
  let anyCost = false
  const models = new Set<string>()

  for (const item of items) {
    if (!item) continue
    if (item.model) models.add(item.model)
    inputTokens += item.input_tokens
    cachedInputTokens += item.cached_input_tokens
    outputTokens += item.output_tokens
    if (typeof item.estimated_cost_usd === 'number') {
      totalCost += item.estimated_cost_usd
      anyCost = true
    }
  }

  return {
    model: models.size > 0 ? [...models].join(', ') : null,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    estimated_cost_usd: anyCost ? Math.round(totalCost * 10_000) / 10_000 : null,
    pricing_note: anyCost ? '按各阶段公开单价累计估算（实际以 OpenAI 账单为准）' : '未捕获到 usage 事件',
  }
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatUsd(cost: number | null): string {
  if (cost === null) return '—'
  if (cost < 0.001 && cost > 0) return '<$0.001'
  return `$${cost.toFixed(4)}`
}
