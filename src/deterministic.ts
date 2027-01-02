import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

import { resolveBuiltinCheck } from './builtin-checks.ts'
import { runGit, type PreparedWorkspace } from './git.ts'
import type { Finding, JudgeAdjudication, ReviewTaskShard } from './types.ts'

export type AddedDiffLine = {
  path: string
  line: number
  text: string
}

export type HybridPrepassResult = {
  findings: Finding[]
  autoAdjudications: JudgeAdjudication[]
  /** When true, deterministic P0/P1 hard blockers already fired; skip AI for this shard to save quota. */
  shortCircuitAi: boolean
}

const PLACEHOLDER_RE = /(?:example|sample|dummy|fake|placeholder|changeme|redacted|your[_-]|mock[_-]|test[_-]?(?:key|token|secret)|xxxx+|000000|<[^>]+>|\$\{\{?[^}]+\}?\}|process\.env\.|os\.environ|secrets\.)/i

type SecretRule = {
  id: string
  label: string
  regex: RegExp
}

const SECRET_RULES: SecretRule[] = [
  { id: 'openai-key', label: 'OpenAI API Key', regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/ },
  { id: 'anthropic-key', label: 'Anthropic API Key', regex: /\bsk-ant-(?:api03-)?[A-Za-z0-9_-]{24,}\b/ },
  { id: 'github-pat', label: 'GitHub Personal/App Token', regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { id: 'aws-access-key', label: 'AWS Access Key ID', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'google-api-key', label: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'slack-token', label: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/ },
  { id: 'stripe-live-key', label: 'Stripe Live Secret Key', regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
  { id: 'private-key-pem', label: 'PEM Private Key', regex: /^-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----$/ },
  { id: 'db-url-secret', label: 'Database URL with Embedded Password', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s:@]+:([^/\s@]{8,})@(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|example\.com|example\.invalid)\b)[^\s'"]+/i },
]

const FORBIDDEN_FILE_RULES: Array<{ regex: RegExp; reason: string; priority: 0 | 1 }> = [
  { regex: /(?:^|\/)\.env(?:\.(?!example$|sample$|template$|dist$|defaults$)[^/]+)?$/i, reason: '敏感环境配置文件（.env）不应提交进代码仓库', priority: 0 },
  { regex: /\.(?:pem|p12|pfx)$/i, reason: '私钥或证书文件不应明文提交进代码仓库', priority: 0 },
  { regex: /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)$/i, reason: 'SSH 私钥文件严禁提交进代码仓库', priority: 0 },
  { regex: /\.plist$/i, reason: '本机 macOS LaunchAgent/plist 配置文件不应提交进代码仓库', priority: 1 },
  { regex: /(?:^|\/)\.DS_Store$/, reason: 'macOS 系统元数据文件 .DS_Store 不应提交进仓库', priority: 1 },
]

const VENDOR_OR_CACHE_RE = /(?:^|\/)(?:node_modules|\.venv|venv|__pycache__|\.pytest_cache|target\/(?:debug|release))\//
const SOURCE_CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|scala)$/i

const MAX_BLOB_BYTES = 2 * 1024 * 1024 // 2 MB
export const LARGE_SOURCE_FILE_LINE_THRESHOLD = 1000

function maskSecret(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 10) return '***REDACTED***'
  return `${trimmed.slice(0, 6)}***REDACTED***`
}

export function parseAddedDiffLines(diffOutput: string): AddedDiffLine[] {
  const out: AddedDiffLine[] = []
  let currentPath: string | null = null
  let currentLine = 0

  for (const rawLine of diffOutput.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ b/')) {
      currentPath = rawLine.slice(6).trim()
      continue
    }
    if (rawLine.startsWith('+++ /dev/null')) {
      currentPath = null
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine)
    if (hunk) {
      currentLine = Number(hunk[1])
      continue
    }
    if (!currentPath || currentLine <= 0) continue
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      out.push({ path: currentPath, line: currentLine, text: rawLine.slice(1) })
      currentLine += 1
    } else if (!rawLine.startsWith('-') && !rawLine.startsWith('\\')) {
      currentLine += 1
    }
  }
  return out
}

async function getAddedLinesForPaths(
  workspace: PreparedWorkspace,
  paths: readonly string[],
): Promise<AddedDiffLine[]> {
  if (paths.length === 0) return []
  const res = await runGit(
    workspace.repoPath,
    ['diff', '--unified=0', '--no-color', '--no-ext-diff', workspace.mergeBaseSha, workspace.headSha, '--', ...paths],
    true,
  )
  if (res.code !== 0 || !res.stdout) return []
  return parseAddedDiffLines(res.stdout)
}

function makeFinding(
  idPrefix: string,
  counter: number,
  data: Omit<Finding, 'id'>,
): Finding {
  return {
    id: `${idPrefix}-det${counter}`,
    ...data,
  }
}

async function runSecretsPrepass(
  workspace: PreparedWorkspace,
  assignedPaths: readonly string[],
  idPrefix: string,
): Promise<Finding[]> {
  const findings: Finding[] = []
  const added = await getAddedLinesForPaths(workspace, assignedPaths)
  for (const item of added) {
    if (PLACEHOLDER_RE.test(item.text)) continue
    for (const rule of SECRET_RULES) {
      const m = rule.regex.exec(item.text)
      if (!m) continue
      const secretFragment = m[1] ?? m[0]
      if (PLACEHOLDER_RE.test(secretFragment)) continue
      findings.push(makeFinding(idPrefix, findings.length + 1, {
        path: item.path,
        line: item.line,
        priority: 0,
        category: 'secret-leak',
        title: `新增代码疑似包含明文 ${rule.label}`,
        trigger: `PR 在 ${item.path}:${item.line} 新增了匹配 ${rule.id} 模式的真实凭据字面量。`,
        impact: '凭据提交到 Git 历史后会被所有具备读权限者（公开仓则为全网）直接获取，导致账号或虚拟资产沦陷。',
        evidence: `${item.path}:${item.line} 命中规则 ${rule.id}（已脱敏：${maskSecret(secretFragment)}）`,
        required_fix: '立即移除明文凭据，改由环境变量或密钥管理服务注入，并立刻吊销/轮换已暴露的密钥。',
        missing_test: null,
      }))
      break
    }
  }
  return findings
}

async function runRepoHygienePrepass(
  workspace: PreparedWorkspace,
  assignedPaths: readonly string[],
  idPrefix: string,
): Promise<Finding[]> {
  const findings: Finding[] = []
  const pathSet = new Set(assignedPaths)

  // 1. Forbidden sensitive/local filenames
  for (const p of assignedPaths) {
    for (const rule of FORBIDDEN_FILE_RULES) {
      if (rule.regex.test(p)) {
        findings.push(makeFinding(idPrefix, findings.length + 1, {
          path: p,
          line: 1,
          priority: rule.priority,
          category: 'repo-hygiene',
          title: `禁止提交敏感或本机文件：${p}`,
          trigger: `PR 变更包含路径 ${p}。`,
          impact: rule.reason,
          evidence: `changed_paths 包含 ${p}`,
          required_fix: `从 Git 中移除 ${p} 并将其加入 .gitignore（若为环境变量模板请改名为 .env.example 且仅放占位符）。`,
          missing_test: null,
        }))
        break
      }
    }
  }

  // 2. Committed vendor / build cache directories
  const vendorHits = assignedPaths.filter((p) => VENDOR_OR_CACHE_RE.test(p))
  if (vendorHits.length > 0) {
    findings.push(makeFinding(idPrefix, findings.length + 1, {
      path: vendorHits[0]!,
      line: 1,
      priority: 1,
      category: 'committed-vendor-cache',
      title: `误提交依赖或构建缓存目录（共 ${vendorHits.length} 个文件）`,
      trigger: `PR 新增/修改了依赖或缓存目录文件（如 ${vendorHits.slice(0, 3).join(', ')}）。`,
      impact: '污染代码审查与仓库体积，引入不可复现的本机构建产物或缓存文件。',
      evidence: `命中路径：${vendorHits.slice(0, 5).join(', ')}`,
      required_fix: '移除已提交的依赖/缓存目录文件，并在 .gitignore 中忽略对应目录。',
      missing_test: null,
    }))
  }

  // 3. Inspect merged tree modes & blob sizes (escaping symlinks & oversized non-LFS files)
  if (assignedPaths.length > 0) {
    const ls = await runGit(
      workspace.repoPath,
      ['ls-tree', '-r', '-l', workspace.reviewTreeSha, '--', ...assignedPaths],
      true,
    )
    if (ls.code === 0 && ls.stdout) {
      for (const line of ls.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue
        const m = /^(\d{6})\s+\S+\s+[0-9a-f]+\s+(\d+|-)\t(.+)$/.exec(line)
        if (!m) continue
        const [, mode, sizeStr, relPath] = m
        if (!relPath || !pathSet.has(relPath)) continue

        if (mode === '120000') {
          const targetRes = await runGit(workspace.repoPath, ['show', `${workspace.reviewTreeSha}:${relPath}`], true)
          const target = targetRes.stdout.trim()
          const resolved = posix.normalize(posix.join(posix.dirname(relPath), target))
          if (target.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
            findings.push(makeFinding(idPrefix, findings.length + 1, {
              path: relPath,
              line: 1,
              priority: 0,
              category: 'escaping-symlink',
              title: `符号链接逃逸仓库根目录：${relPath} -> ${target}`,
              trigger: `检出或读取 ${relPath} 时会指向仓库外路径 ${target}。`,
              impact: '可能造成 CI/审阅/打包阶段越界读取宿主机敏感文件或在不同机器上直接损坏。',
              evidence: `git ls-tree mode=120000, target=${target}`,
              required_fix: '删除指向仓库外的符号链接，改为仓库内相对路径或正常文件。',
              missing_test: null,
            }))
          }
          continue
        }

        const size = Number(sizeStr)
        if (
          Number.isFinite(size)
          && size > MAX_BLOB_BYTES
          && !/(?:lock\.json|lock\.yaml|Cargo\.lock|uv\.lock|poetry\.lock)$/i.test(relPath)
        ) {
          findings.push(makeFinding(idPrefix, findings.length + 1, {
            path: relPath,
            line: 1,
            priority: 1,
            category: 'oversized-file',
            title: `提交超大文件（${(size / (1024 * 1024)).toFixed(2)} MB）：${relPath}`,
            trigger: `PR 提交了超过 2MB 的非 LFS 大文件 ${relPath}。`,
            impact: '会永久膨胀 Git 仓库历史体积，拖慢所有开发者和 CI Runner 的克隆速度。',
            evidence: `git ls-tree size=${size} bytes (> ${MAX_BLOB_BYTES})`,
            required_fix: '移除大文件、压缩资源或改用 Git LFS / 外部对象存储托管。',
            missing_test: null,
          }))
        }
      }
    }
  }

  // 4. Unresolved Git merge conflict markers in added non-markdown lines
  const added = await getAddedLinesForPaths(workspace, assignedPaths)
  const conflictLinesByFile = new Map<string, number[]>()
  for (const item of added) {
    if (/^(?:<<<<<<<\s|=======\s*$|>>>>>>>\s)/.test(item.text)) {
      if (/\.(?:md|mdx)$/i.test(item.path)) continue
      const list = conflictLinesByFile.get(item.path) ?? []
      list.push(item.line)
      conflictLinesByFile.set(item.path, list)
    }
  }
  for (const [file, lines] of conflictLinesByFile) {
    findings.push(makeFinding(idPrefix, findings.length + 1, {
      path: file,
      line: lines[0]!,
      priority: 0,
      category: 'merge-conflict-marker',
      title: `文件残留未解决的 Git 合并冲突标记（共 ${lines.length} 处）`,
      trigger: `编译、解析或运行 ${file}:${lines[0]} 时遇到冲突标记。`,
      impact: '会导致语法错误、配置失效或生产运行时崩溃。',
      evidence: `${file}:${lines.slice(0, 5).join(', ')} 命中 <<<<<<< / ======= / >>>>>>> 标记`,
      required_fix: '完整解决合并冲突并删除所有冲突标记后再提交。',
      missing_test: null,
    }))
  }

  return findings
}

async function runLargeFileWarningPrepass(
  workspace: PreparedWorkspace,
  assignedPaths: readonly string[],
  idPrefix: string,
): Promise<Finding[]> {
  const warnings: Finding[] = []
  for (const relPath of assignedPaths) {
    if (!SOURCE_CODE_EXT_RE.test(relPath)) continue
    if (/(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$/i.test(relPath)) continue
    try {
      const content = await readFile(join(workspace.checkoutDir, relPath), 'utf8')
      const lineCount = content.split(/\r?\n/).length
      if (lineCount > LARGE_SOURCE_FILE_LINE_THRESHOLD) {
        warnings.push(makeFinding(idPrefix, warnings.length + 1, {
          path: relPath,
          line: 1,
          priority: 3, // Strictly P3 non-blocking warning
          category: 'large-source-file',
          title: `大文件行数提醒（非阻塞警告）：${relPath} 共 ${lineCount} 行`,
          trigger: `文件 ${relPath} 当前已达 ${lineCount} 行（超过 ${LARGE_SOURCE_FILE_LINE_THRESHOLD} 行建议阈值）。`,
          impact: '单文件体量过大会降低阅读效率与模块内聚性，后续维护和局部优化成本上升（本项仅作非阻塞警告）。',
          evidence: `${relPath} 行数 = ${lineCount} (> ${LARGE_SOURCE_FILE_LINE_THRESHOLD})`,
          required_fix: '建议按职责拆分为多个清晰子模块，并通过入口函数串联各阶段调用以保持上层输入输出类型稳定。',
          missing_test: null,
        }))
      }
    } catch {
      // Ignore deleted or unreadable files
    }
  }
  return warnings
}

/**
 * Runs deterministic pre-pass for hybrid built-in checks:
 * - `builtin:repo-commit-hygiene`: catches big files, forbidden files, vendor caches, escaping symlinks, conflict markers (short-circuits AI on P0/P1!)
 * - `builtin:secrets-virtual-assets`: catches plaintext secrets in added lines with automatic redaction (short-circuits AI on P0!)
 * - `builtin:code-aesthetics`: emits factual P3 non-blocking warnings for oversized source files (>1000 lines), then lets AI run full craftsmanship audit.
 */
export async function runHybridDeterministicPrepass(params: {
  shard: ReviewTaskShard
  workspace: PreparedWorkspace
}): Promise<HybridPrepassResult> {
  const spec = resolveBuiltinCheck(params.shard.usesBuiltin)
  const idPrefix = `${params.shard.lane}-s${params.shard.shardIndex}`

  if (spec?.id === 'builtin:repo-commit-hygiene') {
    const findings = await runRepoHygienePrepass(params.workspace, params.shard.assignedPaths, idPrefix)
    const autoAdjudications: JudgeAdjudication[] = findings.map((f) => ({
      finding_id: f.id,
      verdict: 'block',
      confidence: 1.0,
      final_priority: f.priority,
      reason: '仓库提交规范确定性扫描直接命中源码/树对象证据，无需大模型复核。',
      counter_evidence: null,
    }))
    return {
      findings,
      autoAdjudications,
      shortCircuitAi: findings.some((f) => f.priority <= 1),
    }
  }

  if (spec?.id === 'builtin:secrets-virtual-assets') {
    const findings = await runSecretsPrepass(params.workspace, params.shard.assignedPaths, idPrefix)
    const autoAdjudications: JudgeAdjudication[] = findings.map((f) => ({
      finding_id: f.id,
      verdict: 'block',
      confidence: 1.0,
      final_priority: f.priority,
      reason: '确定性密钥扫描直接命中新增明文凭据（已在证据中脱敏），无需大模型复核。',
      counter_evidence: null,
    }))
    return {
      findings,
      autoAdjudications,
      shortCircuitAi: findings.some((f) => f.priority === 0),
    }
  }

  if (spec?.id === 'builtin:code-aesthetics') {
    const warnings = await runLargeFileWarningPrepass(params.workspace, params.shard.assignedPaths, idPrefix)
    return {
      findings: warnings,
      autoAdjudications: [],
      shortCircuitAi: false, // P3 warnings never block or skip AI craftsmanship audit
    }
  }

  return { findings: [], autoAdjudications: [], shortCircuitAi: false }
}
