#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { runDevilReview } from './engine.ts'
import { extractPriorFindingsFromComment } from './render.ts'
import type { DevilMode, PrBackground, PriorFinding } from './types.ts'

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

function printHelp(): void {
  process.stdout.write([
    'Devil CI — 噩梦级对抗式 AI 代码审查引擎',
    '',
    '用法：',
    '  devil-ci review --repo <dir> --base <ref> --head <ref> --output <dir> [选项]',
    '  devil-ci extract-priors --input <comment.md> --output <priors.json>',
    '',
    '选项：',
    '  --mode nightmare|strict          审查模式（默认 nightmare）',
    '  --rules-path <rel-path>          项目规则相对路径（强制从 base 读取，默认 .devilci/rules.md）',
    '  --pr-event <github-event.json>   GitHub pull_request 事件 JSON（读取 PR 标题与描述）',
    '  --prior-comment <file>           上一轮 Devil CI 评论正文（自动提取未结清阻断项）',
    '  --prior-findings <file>          上一轮未结清阻断项 JSON',
    '  --prosecutor-model <model>       Layer 1 检察官模型名',
    '  --prosecutor-effort <effort>     Layer 1 推理深度（默认 high）',
    '  --judge-model <model>            Layer 2 法官模型名（默认同检察官）',
    '  --judge-effort <effort>          Layer 2 推理深度（默认 high）',
    '  --codex-bin <path>               Codex CLI 路径（默认 codex）',
    '  --timeout-sec <seconds>          单次 Codex 调用超时秒数（默认 600）',
    '  --max-paths-per-shard <n>        单分片最大路径数（默认 25）',
    '  --max-shards <n>                 单通道最大分片数（默认 4）',
    '  --concurrency <n>                并行分片数（默认 4）',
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

  if (command !== 'review') {
    process.stderr.write(`未知命令: ${command}\n`)
    printHelp()
    process.exitCode = 2
    return
  }

  const repoPath = strFlag(flags, 'repo') ?? process.cwd()
  const baseRef = strFlag(flags, 'base')
  const headRef = strFlag(flags, 'head') ?? 'HEAD'
  const outputDir = strFlag(flags, 'output')

  if (!baseRef || !outputDir) {
    process.stderr.write('devil-ci review 必须提供 --base 与 --output\n')
    process.exitCode = 2
    return
  }

  const rawMode = strFlag(flags, 'mode') ?? 'nightmare'
  const mode: DevilMode = rawMode === 'strict' ? 'strict' : 'nightmare'
  const prEventPath = strFlag(flags, 'pr-event')
  const prBackground = prEventPath ? await readPrEvent(resolve(prEventPath)) : undefined
  const priorFindings = await loadPriors(flags)

  try {
    const verdict = await runDevilReview({
      repoPath: resolve(repoPath),
      baseRef,
      headRef,
      outputDir: resolve(outputDir),
      mode,
      rulesPath: strFlag(flags, 'rules-path'),
      prBackground,
      priorFindings,
      prosecutorModel: strFlag(flags, 'prosecutor-model') ?? process.env.DEVIL_CI_PROSECUTOR_MODEL,
      prosecutorReasoningEffort: strFlag(flags, 'prosecutor-effort') ?? process.env.DEVIL_CI_PROSECUTOR_EFFORT,
      judgeModel: strFlag(flags, 'judge-model') ?? process.env.DEVIL_CI_JUDGE_MODEL,
      judgeReasoningEffort: strFlag(flags, 'judge-effort') ?? process.env.DEVIL_CI_JUDGE_EFFORT,
      codexBinary: strFlag(flags, 'codex-bin'),
      apiKey: process.env.OPENAI_API_KEY,
      apiBaseUrl: process.env.OPENAI_BASE_URL,
      timeoutMs: (numFlag(flags, 'timeout-sec') ?? 600) * 1000,
      maxPathsPerShard: numFlag(flags, 'max-paths-per-shard'),
      maxShardsPerLane: numFlag(flags, 'max-shards'),
      concurrency: numFlag(flags, 'concurrency'),
      skipMergeTree: flags['skip-merge-tree'] === true,
    })

    process.stdout.write(
      `[devil-ci] conclusion=${verdict.conclusion} blocking=${verdict.blocking_findings.length} advisory=${verdict.advisory_findings.length} dismissed=${verdict.dismissed_findings.length} errors=${verdict.errors.length}\n`,
    )
    if (verdict.conclusion === 'blocked') process.exitCode = 1
    else if (verdict.conclusion === 'error') process.exitCode = 2
    else process.exitCode = 0
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[devil-ci] FATAL: ${message}\n`)
    process.exitCode = 2
  }
}

void main()
