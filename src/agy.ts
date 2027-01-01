import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { redactSecrets } from './codex.ts'
import type { TokenUsage } from './cost.ts'

export type AgyExecOptions = {
  agyBinary: string
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  reasoningEffort?: string
  timeoutMs: number
  label: string
  extraEnv?: Record<string, string>
}

export type AgyExecResult = {
  rawJson: unknown
  stdoutPath: string
  stderrPath: string
  durationMs: number
  usage: TokenUsage
}

const VALID_AGY_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const MODEL_EMBEDS_EFFORT_RE = /-(?:none|low|medium|high|xhigh|max)$/i

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('empty_response')
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim())
    }
    const first = trimmed.indexOf('{')
    const last = trimmed.lastIndexOf('}')
    if (first >= 0 && last > first) {
      return JSON.parse(trimmed.slice(first, last + 1))
    }
    throw new Error('no_json_object_found')
  }
}

function parseAgyEnvelope(stdout: string): {
  status?: string
  response?: string
  structured_output?: unknown
  error?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    thinking_tokens?: number
    cache_read_tokens?: number
  }
} {
  const trimmed = stdout.trim()
  try {
    return JSON.parse(trimmed) as ReturnType<typeof parseAgyEnvelope>
  } catch {
    // Some CLI invocations print progress lines before the final JSON line.
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!
      if (!line.startsWith('{')) continue
      try {
        return JSON.parse(line) as ReturnType<typeof parseAgyEnvelope>
      } catch {
        continue
      }
    }
    throw new Error(`agy_invalid_envelope: ${trimmed.slice(-400)}`)
  }
}

export async function runAgyReadOnly(options: AgyExecOptions): Promise<AgyExecResult> {
  const started = Date.now()
  const workDir = resolve(options.workDir)
  await Promise.all([
    mkdir(workDir, { recursive: true, mode: 0o700 }),
    mkdir(dirname(resolve(options.outputJsonPath)), { recursive: true, mode: 0o700 }),
  ])

  const readOnlySettings = JSON.stringify({
    permissions: {
      allow: [
        'command(git diff:*)',
        'command(git show:*)',
        'command(git status:*)',
        'command(git log:*)',
        'command(git ls-files:*)',
        'command(git grep:*)',
        'command(git rev-parse:*)',
        'command(ls:*)',
        'command(rg:*)',
        'command(grep:*)',
        'command(cat:*)',
        'command(head:*)',
        'command(tail:*)',
        'command(find:*)',
        'command(wc:*)',
        'command(sed:*)',
        'command(nl:*)',
      ],
    },
  })

  const timeoutSec = Math.max(30, Math.ceil(options.timeoutMs / 1000))
  const baseArgs: string[] = [
    '--output-format', 'json',
    '--json-schema', resolve(options.schemaPath),
    '--disable-slash-commands',
    '--sandbox',
    '--settings', readOnlySettings,
    '--print-timeout', `${timeoutSec}s`,
  ]
  const modelName = options.model?.trim()
  if (modelName) {
    baseArgs.push('--model', modelName)
  }
  const effort = options.reasoningEffort?.trim().toLowerCase()
  const modelEmbedsEffort = Boolean(modelName && MODEL_EMBEDS_EFFORT_RE.test(modelName))
  const passEffort = Boolean(effort && VALID_AGY_EFFORTS.has(effort) && !modelEmbedsEffort)
  const args = passEffort ? [...baseArgs, '--effort', effort!] : [...baseArgs]

  const promptPath = join(workDir, `${options.label}.prompt.txt`)
  const stdoutPath = join(workDir, `${options.label}.stdout.log`)
  const stderrPath = join(workDir, `${options.label}.stderr.log`)
  await writeFile(promptPath, options.prompt, { encoding: 'utf8', mode: 0o600 })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.extraEnv ?? {}),
    DEVIL_CI_LABEL: options.label,
  }

  const maxAttempts = 2
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let { code, stdout, stderr, timedOut } = await spawnWithTimeout(
      options.agyBinary,
      args,
      {
        cwd: resolve(options.checkoutDir),
        env,
        stdin: options.prompt,
        timeoutMs: options.timeoutMs + 15_000,
      },
    )

    // Compatibility fallback: if an agy model rejects --effort even without an effort suffix, retry once without --effort.
    if (!timedOut && code !== 0 && passEffort && /--effort is not supported/i.test(`${stderr}\n${stdout}`)) {
      ({ code, stdout, stderr, timedOut } = await spawnWithTimeout(
        options.agyBinary,
        baseArgs,
        {
          cwd: resolve(options.checkoutDir),
          env,
          stdin: options.prompt,
          timeoutMs: options.timeoutMs + 15_000,
        },
      ))
    }

    const secrets = [process.env.OPENAI_API_KEY, process.env.GITHUB_TOKEN, process.env.GH_TOKEN]
    await Promise.all([
      writeFile(stdoutPath, redactSecrets(stdout, secrets), { encoding: 'utf8', mode: 0o600 }),
      writeFile(stderrPath, redactSecrets(stderr, secrets), { encoding: 'utf8', mode: 0o600 }),
    ])

    const durationMs = Date.now() - started

    if (timedOut) {
      throw new Error(`agy_timeout: ${options.label} 超时 (${timeoutSec}s)`)
    }
    if (code !== 0) {
      const detail = redactSecrets(stderr || stdout, secrets).trim().slice(-600)
      throw new Error(`agy_failed: ${options.label} 退出码 ${code}${detail ? ` | ${detail}` : ''}`)
    }

    let envelope: ReturnType<typeof parseAgyEnvelope>
    try {
      envelope = parseAgyEnvelope(stdout)
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err))
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1500))
        continue
      }
      throw lastError
    }

    if (envelope.status && envelope.status !== 'SUCCESS') {
      const detail = redactSecrets(String(envelope.error ?? envelope.response ?? ''), secrets).slice(-500)
      throw new Error(`agy_status_${envelope.status}: ${options.label}${detail ? ` | ${detail}` : ''}`)
    }

    let parsed: unknown = envelope.structured_output
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (typeof envelope.response !== 'string' || !envelope.response.trim()) {
        lastError = new Error(`agy_missing_output: ${options.label} 未返回 structured_output 或 JSON response`)
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1500))
          continue
        }
        throw lastError
      }
      try {
        parsed = parseJsonObject(envelope.response)
      } catch (err: unknown) {
        lastError = new Error(`agy_invalid_json: ${options.label} 输出不是合法 JSON (${err instanceof Error ? err.message : String(err)})`)
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1500))
          continue
        }
        throw lastError
      }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      lastError = new Error(`agy_invalid_json: ${options.label} 输出不是 JSON 对象`)
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1500))
        continue
      }
      throw lastError
    }

    await writeFile(resolve(options.outputJsonPath), JSON.stringify(parsed, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })

    const rawUsage = envelope.usage ?? {}
    const usage: TokenUsage = {
      model: options.model?.trim() ? `agy:${options.model.trim()}` : 'agy:default',
      input_tokens: typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0,
      cached_input_tokens: typeof rawUsage.cache_read_tokens === 'number' ? rawUsage.cache_read_tokens : 0,
      output_tokens: (typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0)
        + (typeof rawUsage.thinking_tokens === 'number' ? rawUsage.thinking_tokens : 0),
      estimated_cost_usd: 0,
      pricing_note: 'Antigravity 本机套餐额度（$0 API 费）',
    }

    return { rawJson: parsed, stdoutPath, stderrPath, durationMs, usage }
  }

  throw lastError ?? new Error(`agy_missing_output: ${options.label} 重试后仍未返回有效 JSON`)
}

function spawnWithTimeout(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin: string; timeoutMs: number },
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let timedOut = false
    let settled = false

    const killTree = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, signal)
        } else {
          child.kill(signal)
        }
      } catch {
        // Already exited.
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      setTimeout(() => killTree('SIGKILL'), 5000).unref()
    }, options.timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', (err) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        rejectPromise(err)
      }
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        resolvePromise({
          code: code ?? 1,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          timedOut,
        })
      }
    })

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits early.
    })
    child.stdin.end(options.stdin)
  })
}
