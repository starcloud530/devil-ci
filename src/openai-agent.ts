import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import { estimateCostUsd, type TokenUsage } from './cost.ts'
import { isolatedGitEnv } from './git.ts'
import {
  formatSubmissionFailureDiagnostics,
  handleSubmitReportCall,
  readAcceptedSubmission,
  type SubmitTicket,
} from './submit-report.ts'

const execFileAsync = promisify(execFile)

export type OpenAiAgentOptions = {
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  reasoningEffort?: string
  apiKey?: string
  apiBaseUrl?: string
  timeoutMs: number
  label: string
  maxTurns?: number
  defaultBaseSha?: string
  defaultHeadSha?: string
  submitTicket?: SubmitTicket
}

export type OpenAiAgentResult = {
  rawJson: unknown
  transcriptPath: string
  durationMs: number
  usage: TokenUsage
}

const DEFAULT_MODEL = 'gpt-5.4'
const MAX_TOOL_OUTPUT_CHARS = 28_000
const MAX_CONSECUTIVE_TOOL_FAILURES = 5

function truncateToolOutput(text: string, hint?: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  const head = text.slice(0, MAX_TOOL_OUTPUT_CHARS)
  return `${head}\n\n[... 输出已截断（总长度 ${text.length} 字符）${hint ? `；${hint}` : ''} ...]`
}

async function resolveSafePath(checkoutDir: string, relPath: string): Promise<string> {
  const rootReal = await realpath(checkoutDir)
  const cleaned = relPath.trim().replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('\0') || isAbsolute(relPath)) {
    throw new Error(`非法路径: ${relPath}`)
  }
  const candidate = resolve(rootReal, cleaned)
  const rel = relative(rootReal, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径越界: ${relPath}`)
  }
  const targetReal = await realpath(candidate)
  const realRel = relative(rootReal, targetReal)
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error(`符号链接越界: ${relPath}`)
  }
  return targetReal
}

async function execReadOnlyGit(checkoutDir: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', checkoutDir, ...args], {
      env: isolatedGitEnv(),
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    })
    return stdout || stderr
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string }
    if (args[0] === 'grep' && e.code === 1) return '(无匹配结果)'
    return `git error: ${e.stderr || e.message || String(err)}`
  }
}

function buildReadOnlyToolDefs(includeSubmitTool: boolean) {
  const defs: Array<Record<string, unknown>> = [
    {
      type: 'function',
      name: 'read_file',
      description: '读取仓库内指定文件的带行号源码。大文件请传 start_line / end_line 分段读取。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'start_line', 'end_line'],
        properties: {
          path: { type: 'string', description: '相对仓库根目录的文件路径' },
          start_line: { type: ['integer', 'null'], description: '起始行号（1-based，null 表示从第 1 行开始）' },
          end_line: { type: ['integer', 'null'], description: '结束行号（含，null 表示最多读 250 行）' },
        },
      },
      strict: true,
    },
    {
      type: 'function',
      name: 'list_dir',
      description: '列出仓库内某个目录的文件与子目录（只读）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: '相对目录路径，根目录传 "."' },
        },
      },
      strict: true,
    },
    {
      type: 'function',
      name: 'grep_code',
      description: '在仓库中通过 git grep 搜索代码符号、调用方或关键词（带行号）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['pattern', 'path'],
        properties: {
          pattern: { type: 'string', description: '固定字符串或正则搜索词' },
          path: { type: ['string', 'null'], description: '可选限定子目录/文件，全仓搜传 null' },
        },
      },
      strict: true,
    },
    {
      type: 'function',
      name: 'git_diff',
      description: '查看本次 PR 在某个文件或全仓的 unified diff。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'base_rev', 'head_rev'],
        properties: {
          path: { type: ['string', 'null'], description: '可选相对路径，全仓传 null' },
          base_rev: { type: ['string', 'null'], description: '基线 SHA，null 使用默认 merge-base' },
          head_rev: { type: ['string', 'null'], description: '目标 SHA，null 使用默认 head' },
        },
      },
      strict: true,
    },
    {
      type: 'function',
      name: 'git_show',
      description: '读取指定历史 commit（如 base SHA）中的某文件内容，用于对比改动前行为。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['rev', 'path'],
        properties: {
          rev: { type: 'string', description: '40 位 commit SHA' },
          path: { type: 'string', description: '相对文件路径' },
        },
      },
      strict: true,
    },
  ]

  if (includeSubmitTool) {
    defs.push({
      type: 'function',
      name: 'submit_report',
      description: '提交当前步骤的结构化审阅 JSON 报告并实时运行 Schema、SHA256 指纹与 100% 路径覆盖校验；最多重试 5 次，通过返回 HTTP 200。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['ticket_id', 'report'],
        properties: {
          ticket_id: { type: 'string', description: '提示词中的 submit_ticket_id' },
          report: { type: 'object', description: '完整审阅报告 JSON 对象' },
        },
      },
      strict: false,
    })
  }
  return defs
}

export async function runReadOnlyTool(
  name: string,
  rawArgs: string,
  ctx: { checkoutDir: string; defaultBaseSha?: string; defaultHeadSha?: string },
): Promise<string> {
  let args: Record<string, unknown>
  try {
    args = JSON.parse(rawArgs || '{}') as Record<string, unknown>
  } catch {
    return 'error: 工具参数不是合法 JSON'
  }

  try {
    if (name === 'read_file') {
      const rel = String(args.path ?? '')
      const full = await resolveSafePath(ctx.checkoutDir, rel)
      const info = await stat(full)
      if (!info.isFile()) return `error: ${rel} 不是普通文件`
      const text = await readFile(full, 'utf8')
      const lines = text.split(/\r?\n/)
      const start = typeof args.start_line === 'number' && args.start_line >= 1 ? Math.floor(args.start_line) : 1
      const defaultEnd = Math.min(lines.length, start + 249)
      const end = typeof args.end_line === 'number' && args.end_line >= start
        ? Math.min(lines.length, Math.floor(args.end_line))
        : defaultEnd
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${String(start + i).padStart(5, ' ')}| ${line}`)
        .join('\n')
      const header = `File: ${rel} (lines ${start}-${end} of ${lines.length})\n`
      return truncateToolOutput(header + numbered, '请用更小的 start_line/end_line 分段读取')
    }

    if (name === 'list_dir') {
      const rel = String(args.path ?? '.').trim() || '.'
      const full = rel === '.' ? await realpath(ctx.checkoutDir) : await resolveSafePath(ctx.checkoutDir, rel)
      const entries = await readdir(full, { withFileTypes: true })
      const formatted = entries
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join('\n')
      return formatted || '(空目录)'
    }

    if (name === 'grep_code') {
      const pattern = String(args.pattern ?? '').trim()
      if (!pattern) return 'error: pattern 不能为空'
      const gitArgs = ['grep', '-n', '-I', '--max-count', '40', '-E', pattern]
      if (typeof args.path === 'string' && args.path.trim()) {
        const safeSub = args.path.trim().replace(/^\/+/, '')
        if (safeSub.includes('..') || safeSub.startsWith('-')) return 'error: 非法 path'
        gitArgs.push('--', safeSub)
      }
      const out = await execReadOnlyGit(ctx.checkoutDir, gitArgs)
      return truncateToolOutput(out, '请缩小 path 或 pattern 范围')
    }

    if (name === 'git_diff') {
      const base = (typeof args.base_rev === 'string' && /^[0-9a-f]{7,40}$/i.test(args.base_rev.trim()))
        ? args.base_rev.trim()
        : ctx.defaultBaseSha
      const head = (typeof args.head_rev === 'string' && /^[0-9a-f]{7,40}$/i.test(args.head_rev.trim()))
        ? args.head_rev.trim()
        : ctx.defaultHeadSha
      if (!base || !head) return 'error: 缺少 base_rev / head_rev'
      const gitArgs = ['diff', '--no-ext-diff', '--no-textconv', '-U5', base, head]
      if (typeof args.path === 'string' && args.path.trim()) {
        const safeSub = args.path.trim().replace(/^\/+/, '')
        if (safeSub.includes('..') || safeSub.startsWith('-')) return 'error: 非法 path'
        gitArgs.push('--', safeSub)
      }
      const out = await execReadOnlyGit(ctx.checkoutDir, gitArgs)
      return truncateToolOutput(out || '(无 diff 变化)', '请指定具体 path 查看单文件 diff')
    }

    if (name === 'git_show') {
      const rev = String(args.rev ?? '').trim()
      const rel = String(args.path ?? '').trim().replace(/^\/+/, '')
      if (!/^[0-9a-f]{7,40}$/i.test(rev)) return 'error: rev 必须是合法 commit SHA'
      if (!rel || rel.includes('..') || rel.startsWith('-')) return 'error: 非法 path'
      const out = await execReadOnlyGit(ctx.checkoutDir, ['show', `${rev}:${rel}`])
      return truncateToolOutput(out, '请缩小查询范围')
    }

    return `error: 未知只读工具 ${name}`
  } catch (err: unknown) {
    return `error: ${err instanceof Error ? err.message : String(err)}`
  }
}

type ResponsesApiOutputItem = {
  type?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: Array<{ type?: string; text?: string }>
}

type ResponsesApiPayload = {
  id?: string
  model?: string
  output?: ResponsesApiOutputItem[]
  output_text?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    input_tokens_details?: { cached_tokens?: number }
  }
  error?: { message?: string; code?: string }
}

function extractFinalText(payload: ResponsesApiPayload): string {
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim()
  }
  const chunks: string[] = []
  for (const item of payload.output ?? []) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
          chunks.push(part.text)
        }
      }
    }
  }
  return chunks.join('\n').trim()
}

async function callResponsesApi(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ResponsesApiPayload> {
  let lastError: Error | undefined
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
      const text = await resp.text()
      if (resp.status === 429 || resp.status >= 500) {
        lastError = new Error(`OpenAI API HTTP ${resp.status}: ${text.slice(0, 400)}`)
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
        continue
      }
      if (!resp.ok) {
        throw new Error(`OpenAI API HTTP ${resp.status}: ${text.slice(0, 600)}`)
      }
      return JSON.parse(text) as ResponsesApiPayload
    } catch (err: unknown) {
      if (signal.aborted) throw new Error('openai_agent_timeout')
      lastError = err instanceof Error ? err : new Error(String(err))
      if (lastError.message.startsWith('OpenAI API HTTP 4') && !lastError.message.startsWith('OpenAI API HTTP 429')) {
        throw lastError
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      }
    }
  }
  throw lastError ?? new Error('OpenAI API 调用失败')
}

export async function runOpenAiReadOnlyAgent(options: OpenAiAgentOptions): Promise<OpenAiAgentResult> {
  const started = Date.now()
  const apiKey = options.apiKey?.trim() || process.env.OPENAI_API_KEY?.trim()
  if (!apiKey) {
    throw new Error(`openai_missing_key: ${options.label} 缺少 OPENAI_API_KEY`)
  }

  const baseUrl = (options.apiBaseUrl?.trim() || process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const endpoint = `${baseUrl}/responses`
  const model = options.model?.trim() || DEFAULT_MODEL
  const maxTurns = Math.max(2, options.maxTurns ?? 24)
  const useSubmitTool = Boolean(options.submitTicket)
  const schemaRaw = JSON.parse(await readFile(resolve(options.schemaPath), 'utf8')) as Record<string, unknown>
  const schemaName = typeof schemaRaw.title === 'string' ? schemaRaw.title : 'DevilCiOutput'
  const { $schema: _ignored, ...strictSchema } = schemaRaw

  const workDir = resolve(options.workDir)
  await Promise.all([
    mkdir(workDir, { recursive: true, mode: 0o700 }),
    mkdir(dirname(resolve(options.outputJsonPath)), { recursive: true, mode: 0o700 }),
  ])

  const tools = buildReadOnlyToolDefs(useSubmitTool)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, options.timeoutMs))
  timer.unref()

  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0
  let resolvedModel = model
  const transcript: Array<Record<string, unknown>> = []
  let consecutiveToolFailures = 0
  let lastToolFailureSummary = ''

  const systemInstructions = [
    '你正在 Devil CI 严格只读审查沙箱中执行任务。',
    '请主动使用提供的只读工具（git_diff、read_file、grep_code、list_dir、git_show）完整阅读本轮分配的全部变更文件及其上下游源码，不要凭猜测下结论。',
    useSubmitTool
      ? '当你完成全部文件核查后，必须调用 submit_report 工具提交结构化报告；若工具返回 HTTP 400/409/422 聚合错误，请一次性修复全部错误后重试（最多 5 次）；收到 HTTP 200 后立即停止。'
      : '当你完成全部文件核查后，停止调用工具，直接输出严格符合 JSON Schema 的最终 JSON 结果。',
  ].join('\n')

  let input: unknown = [{ role: 'user', content: options.prompt }]
  let previousResponseId: string | undefined

  const buildResult = async (parsed: unknown): Promise<OpenAiAgentResult> => {
    const transcriptPath = join(workDir, `${options.label}.transcript.json`)
    await writeFile(transcriptPath, JSON.stringify({ model: resolvedModel, turns: transcript }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    const { cost, note } = estimateCostUsd(resolvedModel, totalInput, totalCached, totalOutput)
    return {
      rawJson: parsed,
      transcriptPath,
      durationMs: Date.now() - started,
      usage: {
        model: resolvedModel,
        input_tokens: totalInput,
        cached_input_tokens: totalCached,
        output_tokens: totalOutput,
        estimated_cost_usd: cost,
        pricing_note: note,
      },
    }
  }

  try {
    let finalJsonText = ''

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      const isFinalForcedTurn = turn === maxTurns && !useSubmitTool
      const body: Record<string, unknown> = {
        model,
        instructions: systemInstructions,
        input,
        store: true,
        tools: isFinalForcedTurn ? [] : tools,
      }
      if (!useSubmitTool) {
        body.text = {
          format: {
            type: 'json_schema',
            name: schemaName,
            strict: true,
            schema: strictSchema,
          },
        }
      }
      if (previousResponseId) body.previous_response_id = previousResponseId
      if (options.reasoningEffort?.trim()) {
        body.reasoning = { effort: options.reasoningEffort.trim() }
      }

      const res = await callResponsesApi(endpoint, apiKey, body, controller.signal)
      if (res.model) resolvedModel = res.model
      if (res.id) previousResponseId = res.id
      if (res.usage) {
        totalInput += res.usage.input_tokens ?? 0
        totalCached += res.usage.input_tokens_details?.cached_tokens ?? 0
        totalOutput += res.usage.output_tokens ?? 0
      }

      const functionCalls = (res.output ?? []).filter((item) => item.type === 'function_call' && item.call_id && item.name)
      transcript.push({
        turn,
        response_id: res.id,
        tool_calls: functionCalls.map((c) => ({ name: c.name, call_id: c.call_id })),
        usage: res.usage ?? null,
      })

      if (functionCalls.length === 0) {
        finalJsonText = extractFinalText(res)
        if (options.submitTicket && finalJsonText) {
          // If model printed JSON directly without invoking submit_report, try validating via handleSubmitReportCall
          try {
            const candidate = JSON.parse(finalJsonText)
            const submitRes = await handleSubmitReportCall({
              ticketId: options.submitTicket.ticket_id,
              report: candidate,
            })
            if (submitRes.ok) {
              const accepted = await readAcceptedSubmission(options.submitTicket.output_json_path)
              if (accepted) return await buildResult(accepted)
            }
            if (submitRes.remaining_attempts > 0 && turn < maxTurns) {
              input = [{
                role: 'user',
                content: `请调用 submit_report 工具提交报告。你直接输出的 JSON 校验未通过：${JSON.stringify(submitRes)}`,
              }]
              continue
            }
          } catch {
            // Fall through to normal error handling
          }
        }
        break
      }

      const toolOutputs: Array<{ type: 'function_call_output'; call_id: string; output: string }> = []
      let submitAccepted = false
      let submitExhaustedError: string | null = null

      for (const call of functionCalls) {
        if (call.name === 'submit_report' && options.submitTicket) {
          let parsedArgs: Record<string, unknown> = {}
          let parseFailed = false
          try {
            parsedArgs = JSON.parse(call.arguments ?? '{}') as Record<string, unknown>
          } catch {
            parseFailed = true
          }
          const outcome = parseFailed
            ? {
                ok: false,
                status: 400 as const,
                code: 'invalid_json_arguments',
                attempt: 0,
                max_attempts: options.submitTicket.max_attempts,
                remaining_attempts: options.submitTicket.max_attempts,
                aggregated_error_count: 1,
                errors: [{ statusCode: 400 as const, code: 'invalid_json_arguments', message: 'submit_report 工具参数不是合法 JSON' }],
                message: 'HTTP 400 invalid_json_arguments: submit_report 参数解析失败',
              }
            : await handleSubmitReportCall({
                ticketId: parsedArgs.ticket_id ?? options.submitTicket.ticket_id,
                report: parsedArgs.report,
              })
          toolOutputs.push({
            type: 'function_call_output',
            call_id: call.call_id!,
            output: JSON.stringify(outcome),
          })
          if (outcome.ok) {
            consecutiveToolFailures = 0
            submitAccepted = true
            break
          }
          consecutiveToolFailures += 1
          lastToolFailureSummary = `submit_report HTTP ${outcome.status} (${outcome.code}): ${outcome.message}`
          if (outcome.code === 'submit_attempts_exhausted') {
            submitExhaustedError = await formatSubmissionFailureDiagnostics(
              options.submitTicket.error_json_path,
              options.label,
              lastToolFailureSummary,
            )
            break
          }
          continue
        }

        const out = await runReadOnlyTool(call.name!, call.arguments ?? '{}', {
          checkoutDir: options.checkoutDir,
          defaultBaseSha: options.defaultBaseSha,
          defaultHeadSha: options.defaultHeadSha,
        })
        if (out.startsWith('error:')) {
          consecutiveToolFailures += 1
          lastToolFailureSummary = `${call.name} 失败: ${out.slice(0, 200)}`
        } else {
          consecutiveToolFailures = 0
        }
        toolOutputs.push({
          type: 'function_call_output',
          call_id: call.call_id!,
          output: out,
        })
      }

      if (submitAccepted && options.submitTicket) {
        const accepted = await readAcceptedSubmission(options.submitTicket.output_json_path)
        if (accepted) return await buildResult(accepted)
      }

      if (submitExhaustedError) {
        throw new Error(submitExhaustedError)
      }

      if (consecutiveToolFailures >= MAX_CONSECUTIVE_TOOL_FAILURES) {
        const fallback = `consecutive_tool_failures: ${options.label} 函数调用连续失败 ${consecutiveToolFailures}/${MAX_CONSECUTIVE_TOOL_FAILURES} 次 | ${lastToolFailureSummary}`
        if (options.submitTicket) {
          throw new Error(await formatSubmissionFailureDiagnostics(options.submitTicket.error_json_path, options.label, fallback))
        }
        throw new Error(fallback)
      }

      if (turn === maxTurns - 1) {
        input = [
          ...toolOutputs,
          {
            role: 'user',
            content: useSubmitTool
              ? '你已接近工具轮次上限，请立即调用 submit_report 提交最终审阅报告。'
              : '你已接近工具轮次上限，请立即基于已收集的全部证据输出符合 JSON Schema 的最终结论。',
          },
        ]
      } else {
        input = toolOutputs
      }
    }

    if (options.submitTicket) {
      const accepted = await readAcceptedSubmission(options.submitTicket.output_json_path)
      if (accepted) return await buildResult(accepted)
      const diag = await formatSubmissionFailureDiagnostics(
        options.submitTicket.error_json_path,
        options.label,
        `openai_missing_submission: ${options.label} 未通过 submit_report 提交有效报告`,
      )
      throw new Error(diag)
    }

    if (!finalJsonText) {
      throw new Error(`openai_empty_output: ${options.label} 未产出最终 JSON 报告`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(finalJsonText)
    } catch (err: unknown) {
      throw new Error(`openai_invalid_json: ${options.label} 输出不是合法 JSON (${err instanceof Error ? err.message : String(err)})`)
    }

    await writeFile(resolve(options.outputJsonPath), JSON.stringify(parsed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    return await buildResult(parsed)
  } finally {
    clearTimeout(timer)
  }
}
