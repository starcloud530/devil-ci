import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { parseCodexJsonlUsage, type TokenUsage } from './cost.ts'
import { isolatedGitEnv } from './git.ts'
import { resolveDevilCiCliPath } from './mcp-submit.ts'
import {
  formatSubmissionFailureDiagnostics,
  readAcceptedSubmission,
  type SubmitTicket,
} from './submit-report.ts'

export type CodexExecOptions = {
  codexBinary: string
  checkoutDir: string
  workDir: string
  schemaPath: string
  outputJsonPath: string
  prompt: string
  model?: string
  reasoningEffort?: string
  apiKey?: string
  apiBaseUrl?: string
  useLocalLogin?: boolean
  timeoutMs: number
  label: string
  submitTicket?: SubmitTicket
  enableMcpSubmit?: boolean
  extraEnv?: Record<string, string>
}

export type CodexExecResult = {
  rawJson: unknown
  stdoutPath: string
  stderrPath: string
  durationMs: number
  usage: TokenUsage
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue
    out = out.split(secret).join('[REDACTED]')
  }
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[REDACTED]')
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, 'gh_[REDACTED]')
  return out
}

function extractCodexJsonlError(stdout: string): string | null {
  let lastError: string | null = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line) as { type?: unknown; message?: unknown; error?: { message?: unknown } }
      if (parsed.type === 'turn.failed' && typeof parsed.error?.message === 'string') {
        lastError = parsed.error.message
      } else if (parsed.type === 'error' && typeof parsed.message === 'string') {
        lastError = parsed.message
      }
    } catch {
      continue
    }
  }
  return lastError
}

export async function runCodexReadOnly(options: CodexExecOptions): Promise<CodexExecResult> {
  const started = Date.now()
  const workDir = resolve(options.workDir)
  const homeDir = join(workDir, 'home')
  const tmpDir = join(workDir, 'tmp')
  const codexHome = join(workDir, 'codex-home')

  await Promise.all([
    mkdir(homeDir, { recursive: true, mode: 0o700 }),
    mkdir(tmpDir, { recursive: true, mode: 0o700 }),
    mkdir(codexHome, { recursive: true, mode: 0o700 }),
    mkdir(dirname(resolve(options.outputJsonPath)), { recursive: true, mode: 0o700 }),
  ])
  await writeFile(
    join(codexHome, 'config.toml'),
    'approval_policy = "never"\nsandbox_mode = "read-only"\n',
    { encoding: 'utf8', mode: 0o600 },
  )

  const useLocalLogin = options.useLocalLogin === true && !options.apiKey
  const userHome = process.env.HOME || homedir()
  const localCodexHome = process.env.CODEX_HOME || join(userHome, '.codex')
  const useMcpSubmit = Boolean(
    options.submitTicket
    && options.enableMcpSubmit !== false
    && process.env.DEVIL_CI_DISABLE_MCP_SUBMIT !== '1',
  )
  const lastMessageOutPath = useMcpSubmit
    ? join(workDir, `${options.label}.last-message.txt`)
    : resolve(options.outputJsonPath)

  const env: NodeJS.ProcessEnv = {
    ...isolatedGitEnv(process.env),
    ...(options.extraEnv ?? {}),
    HOME: useLocalLogin ? userHome : homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    CODEX_HOME: useLocalLogin ? localCodexHome : codexHome,
    DEVIL_CI_LABEL: options.label,
  }
  if (options.apiKey) {
    env.CODEX_API_KEY = options.apiKey
    env.OPENAI_API_KEY = options.apiKey
  }
  if (options.apiBaseUrl) env.OPENAI_BASE_URL = options.apiBaseUrl

  const args: string[] = [
    '--ask-for-approval', 'never',
  ]
  if (useMcpSubmit) {
    const cliPath = resolveDevilCiCliPath()
    args.push(
      '-c', `mcp_servers.devil_ci_submit.command=${JSON.stringify(process.execPath)}`,
      '-c', `mcp_servers.devil_ci_submit.args=${JSON.stringify([cliPath, 'mcp-submit'])}`,
    )
  }
  args.push(
    'exec',
    '--sandbox', 'read-only',
    '--skip-git-repo-check',
    '--json',
    '--ephemeral',
    '--no-read-memories',
    '--web-search', 'disabled',
  )
  if (!useMcpSubmit) {
    args.push('--output-schema', resolve(options.schemaPath))
  }
  args.push('-o', lastMessageOutPath)

  if (!useLocalLogin) {
    args.push('--ignore-user-config')
  }
  if (options.model?.trim()) {
    args.push('-m', options.model.trim())
  }
  if (options.reasoningEffort?.trim()) {
    args.push('--effort', options.reasoningEffort.trim())
  }
  args.push('-')

  const promptPath = join(workDir, `${options.label}.prompt.txt`)
  const stdoutPath = join(workDir, `${options.label}.stdout.log`)
  const stderrPath = join(workDir, `${options.label}.stderr.log`)
  await writeFile(promptPath, options.prompt, { encoding: 'utf8', mode: 0o600 })

  const { code, stdout, stderr, timedOut } = await spawnWithTimeout(
    options.codexBinary,
    args,
    {
      cwd: resolve(options.checkoutDir),
      env,
      stdin: options.prompt,
      timeoutMs: options.timeoutMs,
    },
  )

  const secrets = [options.apiKey, process.env.CODEX_API_KEY, process.env.OPENAI_API_KEY, process.env.GITHUB_TOKEN]
  await Promise.all([
    writeFile(stdoutPath, redactSecrets(stdout, secrets), { encoding: 'utf8', mode: 0o600 }),
    writeFile(stderrPath, redactSecrets(stderr, secrets), { encoding: 'utf8', mode: 0o600 }),
  ])

  const durationMs = Date.now() - started

  // If MCP submit_report already validated and atomically wrote outputJsonPath, accept it immediately.
  if (options.submitTicket) {
    const submitted = await readAcceptedSubmission(options.submitTicket.output_json_path)
    if (submitted) {
      const usage = parseCodexJsonlUsage(stdout, options.model)
      return { rawJson: submitted, stdoutPath, stderrPath, durationMs, usage }
    }
  }

  const preserveFailureLogs = async () => {
    const evidenceDir = dirname(resolve(options.outputJsonPath))
    await Promise.all([
      copyFile(stdoutPath, join(evidenceDir, `${options.label}.failed.stdout.log`)).catch(() => {}),
      copyFile(stderrPath, join(evidenceDir, `${options.label}.failed.stderr.log`)).catch(() => {}),
    ])
  }

  if (timedOut) {
    await preserveFailureLogs()
    const fallback = `codex_timeout: ${options.label} 超时 (${Math.round(options.timeoutMs / 1000)}s)`
    if (options.submitTicket) {
      throw new Error(await formatSubmissionFailureDiagnostics(options.submitTicket.error_json_path, options.label, fallback))
    }
    throw new Error(fallback)
  }
  if (code !== 0) {
    await preserveFailureLogs()
    const jsonlError = extractCodexJsonlError(stdout)
    const detail = redactSecrets(jsonlError || stderr || stdout, secrets).trim().slice(-600)
    const fallback = `codex_failed: ${options.label} 退出码 ${code}${detail ? ` | ${detail}` : ''}`
    if (options.submitTicket) {
      throw new Error(await formatSubmissionFailureDiagnostics(options.submitTicket.error_json_path, options.label, fallback))
    }
    throw new Error(fallback)
  }

  if (options.submitTicket) {
    const diag = await formatSubmissionFailureDiagnostics(options.submitTicket.error_json_path, options.label, '')
    if (diag) {
      await preserveFailureLogs()
      throw new Error(diag)
    }
  }

  let rawText: string
  try {
    rawText = await readFile(lastMessageOutPath, 'utf8')
  } catch {
    throw new Error(`codex_missing_output: ${options.label} 未生成输出文件 ${options.outputJsonPath}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err: unknown) {
    throw new Error(`codex_invalid_json: ${options.label} 输出不是合法 JSON (${err instanceof Error ? err.message : String(err)})`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`codex_invalid_json: ${options.label} 输出不是 JSON 对象`)
  }

  if (lastMessageOutPath !== resolve(options.outputJsonPath)) {
    await writeFile(resolve(options.outputJsonPath), JSON.stringify(parsed, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  const usage = parseCodexJsonlUsage(stdout, options.model)
  return { rawJson: parsed, stdoutPath, stderrPath, durationMs, usage }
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
      setTimeout(() => killTree('SIGKILL'), 3000).unref()
    }, Math.max(1000, options.timeoutMs))
    timer.unref()

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(new Error(`codex_spawn_failed: 无法启动 ${command}: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
      })
    })

    child.stdin.on('error', () => undefined)
    child.stdin.end(options.stdin, 'utf8')
  })
}
