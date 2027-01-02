import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { handleSubmitReportCall } from './submit-report.ts'

const execFileAsync = promisify(execFile)

export const DEVIL_CI_MCP_SERVER_NAME = 'devil-ci-submit'

const SUBMIT_TOOL_DEFINITION = {
  name: 'submit_report',
  description: [
    '提交当前 Devil CI 审阅步骤（Prosecutor 或 Judge）的结构化 JSON 报告，并实时运行完整校验（Schema、指纹、100% 路径覆盖、旧债核验/二审完整性）。',
    '若返回 ok=false 与 errors 数组（可能同时包含多项 400/409/422 错误），请一次性修正全部错误后重新调用；每步最多允许提交 5 次。',
    '若返回 ok=true (HTTP 200)，报告已原子落盘，请立即停止工具调用并简短回复 SUBMITTED。',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['ticket_id', 'report'],
    properties: {
      ticket_id: {
        type: 'string',
        description: '提示词中给出的本步骤专属 submit_ticket_id（原样传入）',
      },
      report: {
        type: 'object',
        description: '严格符合本步骤输出 Schema 的完整 JSON 报告对象',
      },
    },
  },
}

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export async function processMcpJsonRpcMessage(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  const id = req.id
  const method = req.method ?? ''

  // JSON-RPC notifications (no id) must not receive a response.
  if (id === undefined && method.startsWith('notifications/')) {
    return null
  }

  if (method === 'initialize') {
    const requestedVersion = typeof req.params?.protocolVersion === 'string'
      ? req.params.protocolVersion
      : '2024-11-05'
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: DEVIL_CI_MCP_SERVER_NAME,
          version: '1.0.0',
        },
      },
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: id ?? null, result: {} }
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        tools: [SUBMIT_TOOL_DEFINITION],
      },
    }
  }

  if (method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
    const toolArgs = (req.params?.arguments && typeof req.params.arguments === 'object')
      ? req.params.arguments as Record<string, unknown>
      : {}
    if (toolName !== 'submit_report') {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 404, code: 'unknown_tool', message: `未知工具: ${toolName}` }) }],
        },
      }
    }
    const outcome = await handleSubmitReportCall({
      ticketId: toolArgs.ticket_id,
      report: toolArgs.report,
    })
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        isError: !outcome.ok,
        content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
      },
    }
  }

  if (id === undefined) return null

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  }
}

/**
 * Starts the zero-dependency stdio MCP server (`devil-ci mcp-submit`).
 * Auto-detects both MCP newline-delimited JSON-RPC framing and Content-Length framing.
 */
export async function runSubmitMcpServer(): Promise<void> {
  let buffer = Buffer.alloc(0)
  let useContentLengthFraming = false

  const writeResponse = (obj: Record<string, unknown>) => {
    const body = JSON.stringify(obj)
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(body, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${body}`)
    } else {
      process.stdout.write(`${body}\n`)
    }
  }

  const dispatchMessage = async (rawJson: string) => {
    const trimmed = rawJson.trim()
    if (!trimmed) return
    let parsed: JsonRpcRequest
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }
    try {
      const resp = await processMcpJsonRpcMessage(parsed)
      if (resp) writeResponse(resp)
    } catch (err: unknown) {
      if (parsed.id !== undefined) {
        writeResponse({
          jsonrpc: '2.0',
          id: parsed.id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        })
      }
    }
  }

  let processing = Promise.resolve()

  const drainBuffer = () => {
    while (buffer.length > 0) {
      // Skip leading whitespace before detecting framing
      let start = 0
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1
      }
      if (start > 0) buffer = buffer.subarray(start)
      if (buffer.length === 0) break

      const headStr = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii')
      if (/^Content-Length:/i.test(headStr)) {
        useContentLengthFraming = true
        const sepIdx = buffer.indexOf('\r\n\r\n')
        if (sepIdx < 0) break
        const headerText = buffer.subarray(0, sepIdx).toString('ascii')
        const m = /Content-Length:\s*(\d+)/i.exec(headerText)
        if (!m) {
          buffer = buffer.subarray(sepIdx + 4)
          continue
        }
        const len = Number(m[1])
        const total = sepIdx + 4 + len
        if (buffer.length < total) break
        const payload = buffer.subarray(sepIdx + 4, total).toString('utf8')
        buffer = buffer.subarray(total)
        processing = processing.then(() => dispatchMessage(payload))
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx < 0) break
      const line = buffer.subarray(0, nlIdx).toString('utf8')
      buffer = buffer.subarray(nlIdx + 1)
      processing = processing.then(() => dispatchMessage(line))
    }
  }

  await new Promise<void>((resolvePromise) => {
    process.stdin.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      drainBuffer()
    })
    process.stdin.on('end', () => {
      if (buffer.length > 0 && !useContentLengthFraming) {
        const tail = buffer.toString('utf8').trim()
        buffer = Buffer.alloc(0)
        if (tail) processing = processing.then(() => dispatchMessage(tail))
      }
      void processing.finally(() => resolvePromise())
    })
    process.stdin.resume()
  })
}

export function resolveDevilCiCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, 'cli.js')
}

export async function isAgySubmitMcpConfigured(homeOverride?: string): Promise<boolean> {
  const baseHome = homeOverride ?? process.env.HOME ?? homedir()
  const configPath = join(baseHome, '.gemini', 'config', 'mcp_config.json')
  try {
    const raw = JSON.parse(await readFile(configPath, 'utf8')) as {
      mcpServers?: Record<string, unknown>
    }
    return Boolean(raw.mcpServers && typeof raw.mcpServers[DEVIL_CI_MCP_SERVER_NAME] === 'object')
  } catch {
    return false
  }
}

export async function installSubmitMcpForAgy(options?: { agyBinary?: string; cliPath?: string }): Promise<{
  serverName: string
  command: string
  args: string[]
}> {
  const agyBin = options?.agyBinary ?? process.env.DEVIL_CI_AGY_BIN ?? 'agy'
  const cliPath = options?.cliPath ?? resolveDevilCiCliPath()
  const stableNode = existsSync('/opt/homebrew/bin/node')
    ? '/opt/homebrew/bin/node'
    : existsSync('/usr/local/bin/node')
      ? '/usr/local/bin/node'
      : process.execPath
  // Remove existing registration first (ignore error if absent), then add fresh path.
  await execFileAsync(agyBin, ['mcp', 'remove', DEVIL_CI_MCP_SERVER_NAME], { timeout: 15_000 }).catch(() => {})
  await execFileAsync(
    agyBin,
    ['mcp', 'add', DEVIL_CI_MCP_SERVER_NAME, stableNode, cliPath, 'mcp-submit'],
    { timeout: 15_000 },
  )
  return {
    serverName: DEVIL_CI_MCP_SERVER_NAME,
    command: stableNode,
    args: [cliPath, 'mcp-submit'],
  }
}
