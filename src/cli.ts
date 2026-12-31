#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { formatUsd } from './cost.ts'
import { planDevilReview, runDevilReview, runJudgeFromLanes, runSingleLane } from './engine.ts'
import { extractPriorFindingsFromComment } from './render.ts'
import type { DevilBackend, DevilMode, DevilReviewOptions, PrBackground, PriorFinding, ReviewLane } from './types.ts'

const VALID_LANES = new Set<ReviewLane>(['correctness', 'test-audit', 'contract-fact', 'security-cost'])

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

async function buildBaseOptions(flags: Record<string, string | boolean>): Promise<DevilReviewOptions | null> {
  const repoPath = strFlag(flags, 'repo') ?? process.cwd()
  const baseRef = strFlag(flags, 'base')
  const headRef = strFlag(flags, 'head') ?? 'HEAD'
  const outputDir = strFlag(flags, 'output')
  if (!baseRef || !outputDir) {
    process.stderr.write('必须提供 --base 与 --output\n')
    process.exitCode = 2
    return null
  }
  const rawMode = strFlag(flags, 'mode') ?? 'nightmare'
  const mode: DevilMode = rawMode === 'strict' ? 'strict' : 'nightmare'
  const prEventPath = strFlag(flags, 'pr-event')
  const prBackground = prEventPath ? await readPrEvent(resolve(prEventPath)) : undefined
  const priorFindings = await loadPriors(flags)

  const rawBackend = strFlag(flags, 'backend') ?? process.env.DEVIL_CI_BACKEND
  const backend: DevilBackend | undefined = rawBackend === 'codex'
    ? 'codex'
    : rawBackend === 'openai-agent'
      ? 'openai-agent'
      : undefined

  return {
    repoPath: resolve(repoPath),
    baseRef,
    headRef,
    outputDir: resolve(outputDir),
    mode,
    backend,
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
  }
}

function printHelp(): void {
  process.stdout.write([
    'Devil CI — 噩梦级对抗式 AI 代码审查引擎',
    '',
    '用法：',
    '  devil-ci review --repo <dir> --base <ref> --head <ref> --output <dir> [选项]   # 一站式全流程',
    '  devil-ci plan   --repo <dir> --base <ref> --head <ref> --output <dir> [选项]   # 计算触发通道',
    '  devil-ci lane   --lane <name> --repo <dir> --base <ref> --head <ref> --output <dir>',
    '  devil-ci judge  --lanes-dir <dir> --repo <dir> --base <ref> --head <ref> --output <dir>',
    '  devil-ci extract-priors --input <comment.md> --output <priors.json>',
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

  const baseOptions = await buildBaseOptions(flags)
  if (!baseOptions) return

  try {
    if (command === 'plan') {
      const plan = await planDevilReview(baseOptions)
      process.stdout.write(JSON.stringify(plan) + '\n')
      return
    }

    if (command === 'lane') {
      const lane = strFlag(flags, 'lane') as ReviewLane | undefined
      if (!lane || !VALID_LANES.has(lane)) {
        process.stderr.write('lane 命令需要 --lane correctness|test-audit|contract-fact|security-cost\n')
        process.exitCode = 2
        return
      }
      const bundle = await runSingleLane({ ...baseOptions, onlyLane: lane })
      const findings = bundle.shards.reduce((s, r) => s + (r.report?.findings.length ?? 0), 0)
      process.stdout.write(
        `[devil-ci:lane] lane=${lane} shards=${bundle.shards.length} findings=${findings} errors=${bundle.errors.length} est_cost=${formatUsd(bundle.usage.estimated_cost_usd)}\n`,
      )
      if (bundle.errors.length > 0) process.exitCode = 2
      return
    }

    if (command === 'judge') {
      const lanesDir = strFlag(flags, 'lanes-dir')
      if (!lanesDir) {
        process.stderr.write('judge 命令需要 --lanes-dir <dir>\n')
        process.exitCode = 2
        return
      }
      const verdict = await runJudgeFromLanes({ ...baseOptions, lanesDir: resolve(lanesDir) })
      process.stdout.write(
        `[devil-ci:judge] conclusion=${verdict.conclusion} blocking=${verdict.blocking_findings.length} advisory=${verdict.advisory_findings.length} dismissed=${verdict.dismissed_findings.length} errors=${verdict.errors.length} est_cost=${formatUsd(verdict.total_usage.estimated_cost_usd)}\n`,
      )
      if (verdict.conclusion === 'blocked') process.exitCode = 1
      else if (verdict.conclusion === 'error') process.exitCode = 2
      return
    }

    if (command === 'review') {
      const verdict = await runDevilReview(baseOptions)
      process.stdout.write(
        `[devil-ci] conclusion=${verdict.conclusion} blocking=${verdict.blocking_findings.length} advisory=${verdict.advisory_findings.length} dismissed=${verdict.dismissed_findings.length} errors=${verdict.errors.length} est_cost=${formatUsd(verdict.total_usage.estimated_cost_usd)}\n`,
      )
      if (verdict.conclusion === 'blocked') process.exitCode = 1
      else if (verdict.conclusion === 'error') process.exitCode = 2
      return
    }

    process.stderr.write(`未知命令: ${command}\n`)
    printHelp()
    process.exitCode = 2
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[devil-ci] FATAL: ${message}\n`)
    process.exitCode = 2
  }
}

void main()
