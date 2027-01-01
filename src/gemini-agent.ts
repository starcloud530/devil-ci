import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { estimateCostUsd, type TokenUsage } from './cost.ts'
import { runReadOnlyTool } from './openai-agent.ts'

export type GeminiAgentOptions = {
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  thinkingLevel?: string
  apiKey?: string
  apiBaseUrl?: string
  timeoutMs: number
  label: string
  maxTurns?: number
  defaultBaseSha?: string
  defaultHeadSha?: string
}

export type GeminiAgentResult = {
  rawJson: unknown
  transcriptPath: string
  durationMs: number
  usage: TokenUsage
}

const DEFAULT_MODEL = 'gemini-4-neon'
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

function normalizeThinkingLevel(raw?: string): 'LOW' | 'MEDIUM' | 'HIGH' {
  const v = (raw ?? 'high').trim().toUpperCase()
  if (v === 'LOW' || v === 'MINIMAL') return 'LOW'
  if (v === 'MEDIUM') return 'MEDIUM'
  return 'HIGH'
}

function buildGeminiFunctionDeclarations() {
  return [
    {
      name: 'read_file',
      description: '读取仓库内指定文件的带行号源码。大文件请传 start_line / end_line 分段读取。',
      parameters: {
        type: 'OBJECT',
        required: ['path'],
        properties: {
          path: { type: 'STRING', description: '相对仓库根目录的文件路径' },
          start_line: { type: 'INTEGER', description: '起始行号（1-based，省略表示从第 1 行开始）' },
          end_line: { type: 'INTEGER', description: '结束行号（含，省略表示最多读 250 行）' },
        },
      },
    },
    {
      name: 'list_dir',
      description: '列出仓库内某个目录的文件与子目录（只读）。',
      parameters: {
        type: 'OBJECT',
        required: ['path'],
        properties: {
          path: { type: 'STRING', description: '相对目录路径，根目录传 "."' },
        },
      },
    },
    {
      name: 'grep_code',
      description: '在仓库中通过 git grep 搜索代码符号、调用方或关键词（带行号）。',
      parameters: {
        type: 'OBJECT',
        required: ['pattern'],
        properties: {
          pattern: { type: 'STRING', description: '固定字符串或正则搜索词' },
          path: { type: 'STRING', description: '可选限定子目录/文件，省略则全仓搜索' },
        },
      },
    },
    {
      name: 'git_diff',
      description: '查看本次 PR 在某个文件或全仓的 unified diff。',
      parameters: {
        type: 'OBJECT',
        properties: {
          path: { type: 'STRING', description: '可选相对路径，省略则全仓 diff' },
          base_rev: { type: 'STRING', description: '基线 SHA，省略使用默认 merge-base' },
          head_rev: { type: 'STRING', description: '目标 SHA，省略使用默认 head' },
        },
      },
    },
    {
      name: 'git_show',
      description: '读取指定历史 commit（如 base SHA）中的某文件内容，用于对比改动前行为。',
      parameters: {
        type: 'OBJECT',
        required: ['rev', 'path'],
        properties: {
          rev: { type: 'STRING', description: '40 位 commit SHA' },
          path: { type: 'STRING', description: '相对文件路径' },
        },
      },
    },
  ]
}

type GeminiPart = {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  functionCall?: {
    id?: string
    name: string
    args?: Record<string, unknown>
  }
  functionResponse?: {
    id?: string
    name: string
    response: Record<string, unknown>
  }
}

type GeminiContent = {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

type GeminiResponsePayload = {
  candidates?: Array<{
    content?: GeminiContent
    finishReason?: string
  }>
  usageMetadata?: {
    promptTokenCount?: number
    cachedContentTokenCount?: number
    candidatesTokenCount?: number
    thoughtsTokenCount?: number
  }
  error?: { message?: string; code?: number }
}

async function callGeminiGenerateContent(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<GeminiResponsePayload> {
  let lastError: Error | undefined
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
      const text = await resp.text()
      if (resp.status === 429 || resp.status >= 500) {
        lastError = new Error(`Gemini API HTTP ${resp.status}: ${text.slice(0, 400)}`)
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
        continue
      }
      if (!resp.ok) {
        throw new Error(`Gemini API HTTP ${resp.status}: ${text.slice(0, 600)}`)
      }
      return JSON.parse(text) as GeminiResponsePayload
    } catch (err: unknown) {
      if (signal.aborted) throw new Error('Gemini API 请求超时')
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt < 2 && /fetch failed|ECONNRESET|ETIMEDOUT|HTTP 429|HTTP 5\d\d/i.test(lastError.message)) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
        continue
      }
      throw lastError
    }
  }
  throw lastError ?? new Error('Gemini API 请求失败')
}

function parseJsonWithFallback(rawText: string): unknown {
  const trimmed = rawText.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim())
    }
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
    }
    throw new Error('gemini_invalid_json: 模型未返回合法 JSON')
  }
}

/**
 * Built-in zero-dependency read-only code review agent over Google Gemini API (`generateContent`).
 * Supports multi-turn function calling (read_file / list_dir / grep_code / git_diff / git_show),
 * preserves `thoughtSignature` across turns, enforces `thinkingLevel`, and outputs JSON matching `schemaPath`.
 */
export async function runGeminiReadOnlyAgent(options: GeminiAgentOptions): Promise<GeminiAgentResult> {
  const apiKey = options.apiKey?.trim() || process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) {
    throw new Error('gemini_missing_key: 缺少 GEMINI_API_KEY，无法调用 Gemini API 通道')
  }
  const model = options.model?.trim() || DEFAULT_MODEL
  const baseUrl = (options.apiBaseUrl?.trim() || process.env.GEMINI_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`
  const thinkingLevel = normalizeThinkingLevel(options.thinkingLevel)
  const maxTurns = options.maxTurns ?? 18

  await mkdir(options.workDir, { recursive: true })
  await mkdir(dirname(options.outputJsonPath), { recursive: true })
  const schema = JSON.parse(await readFile(options.schemaPath, 'utf8')) as Record<string, unknown>

  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)

  const transcriptLines: string[] = []
  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0

  const contents: GeminiContent[] = [
    {
      role: 'user',
      parts: [{ text: options.prompt }],
    },
  ]

  const systemInstruction = {
    parts: [
      {
        text: [
          '你是严格、客观的只读代码审查专家。',
          '你可以调用只读工具（read_file / list_dir / grep_code / git_diff / git_show）核查仓库代码，严禁臆测未读过的代码。',
          '完成核查后，最终输出必须且只能是符合指定 JSON Schema 的单个合法 JSON 对象，不要包含额外解释文字。',
        ].join('\n'),
      },
    ],
  }

  try {
    let finalText = ''
    for (let turn = 0; turn < maxTurns; turn += 1) {
      const isFinalTurn = turn === maxTurns - 1
      const body: Record<string, unknown> = {
        systemInstruction,
        contents,
        generationConfig: {
          thinkingConfig: { thinkingLevel },
          ...(isFinalTurn ? { responseMimeType: 'application/json', responseJsonSchema: schema } : {}),
        },
      }
      if (!isFinalTurn) {
        body.tools = [{ functionDeclarations: buildGeminiFunctionDeclarations() }]
      }

      const payload = await callGeminiGenerateContent(url, apiKey, body, controller.signal)
      if (payload.error?.message) {
        throw new Error(`Gemini API error: ${payload.error.message}`)
      }
      const u = payload.usageMetadata
      if (u) {
        totalInput += u.promptTokenCount ?? 0
        totalCached += u.cachedContentTokenCount ?? 0
        totalOutput += (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)
      }

      const candidateContent = payload.candidates?.[0]?.content
      const parts = candidateContent?.parts ?? []
      transcriptLines.push(JSON.stringify({ turn, partsCount: parts.length, finishReason: payload.candidates?.[0]?.finishReason }))

      const functionCalls = parts.filter((p) => Boolean(p.functionCall?.name))
      if (functionCalls.length > 0 && !isFinalTurn) {
        // Preserve full model turn (including thoughtSignature) before appending tool responses.
        contents.push({ role: 'model', parts })
        const responseParts: GeminiPart[] = []
        for (const callPart of functionCalls) {
          const fc = callPart.functionCall!
          const output = await runReadOnlyTool(
            fc.name,
            JSON.stringify(fc.args ?? {}),
            {
              checkoutDir: options.checkoutDir,
              defaultBaseSha: options.defaultBaseSha,
              defaultHeadSha: options.defaultHeadSha,
            },
          )
          transcriptLines.push(JSON.stringify({ turn, tool: fc.name, args: fc.args, outputLen: output.length }))
          responseParts.push({
            functionResponse: {
              ...(fc.id ? { id: fc.id } : {}),
              name: fc.name,
              response: { result: output },
            },
          })
        }
        contents.push({ role: 'user', parts: responseParts })
        continue
      }

      const textParts = parts
        .filter((p) => !p.thought && typeof p.text === 'string' && p.text.trim())
        .map((p) => p.text!)
      finalText = textParts.join('\n').trim()

      // If the model finished text without structured output enforcement, validate JSON; if not valid JSON, do one strict JSON finalization turn.
      try {
        const parsed = parseJsonWithFallback(finalText)
        await writeFile(options.outputJsonPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
        const transcriptPath = `${options.workDir}/${options.label}.gemini-transcript.jsonl`
        await writeFile(transcriptPath, transcriptLines.join('\n') + '\n', 'utf8')
        const { cost, note } = estimateCostUsd(model, totalInput, totalCached, totalOutput)
        return {
          rawJson: parsed,
          transcriptPath,
          durationMs: Date.now() - startedAt,
          usage: {
            model,
            input_tokens: totalInput,
            cached_input_tokens: totalCached,
            output_tokens: totalOutput,
            estimated_cost_usd: cost,
            pricing_note: note,
          },
        }
      } catch {
        if (isFinalTurn) {
          throw new Error(`gemini_invalid_json (${options.label}): 最终回复非合法 JSON: ${finalText.slice(0, 240)}`)
        }
        contents.push({ role: 'model', parts })
        contents.push({
          role: 'user',
          parts: [{ text: '请停止额外说明，现在直接输出严格符合 JSON Schema 的单个合法 JSON 对象。' }],
        })
        // Next turn will enforce JSON schema if needed; request strict JSON immediately.
        const forcedPayload = await callGeminiGenerateContent(
          url,
          apiKey,
          {
            systemInstruction,
            contents,
            generationConfig: {
              thinkingConfig: { thinkingLevel },
              responseMimeType: 'application/json',
              responseJsonSchema: schema,
            },
          },
          controller.signal,
        )
        const fu = forcedPayload.usageMetadata
        if (fu) {
          totalInput += fu.promptTokenCount ?? 0
          totalCached += fu.cachedContentTokenCount ?? 0
          totalOutput += (fu.candidatesTokenCount ?? 0) + (fu.thoughtsTokenCount ?? 0)
        }
        const forcedParts = forcedPayload.candidates?.[0]?.content?.parts ?? []
        const forcedText = forcedParts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text!)
          .join('\n')
          .trim()
        const parsed = parseJsonWithFallback(forcedText)
        await writeFile(options.outputJsonPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
        const transcriptPath = `${options.workDir}/${options.label}.gemini-transcript.jsonl`
        await writeFile(transcriptPath, transcriptLines.join('\n') + '\n', 'utf8')
        const { cost, note } = estimateCostUsd(model, totalInput, totalCached, totalOutput)
        return {
          rawJson: parsed,
          transcriptPath,
          durationMs: Date.now() - startedAt,
          usage: {
            model,
            input_tokens: totalInput,
            cached_input_tokens: totalCached,
            output_tokens: totalOutput,
            estimated_cost_usd: cost,
            pricing_note: note,
          },
        }
      }
    }

    throw new Error(`gemini_max_turns (${options.label}): 超过最大工具轮数 ${maxTurns} 仍未输出 JSON`)
  } finally {
    clearTimeout(timer)
  }
}
