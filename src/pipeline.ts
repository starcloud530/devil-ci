import { assertSafeRelativePath, readFileAtCommit } from './git.ts'
import type { DevilMode, PipelineDefinition, PipelineStage, PipelineStep } from './types.ts'

export type BuiltinCheckId =
  | 'builtin:security-secrets'
  | 'builtin:correctness'
  | 'builtin:test-audit'
  | 'builtin:contract-fact'
  | 'builtin:cost-perf'
  | 'builtin:judge'

export type BuiltinCheckSpec = {
  id: BuiltinCheckId
  defaultName: string
  title: string
  focus: string[]
}

export const BUILTIN_CHECKS: Record<BuiltinCheckId, BuiltinCheckSpec> = {
  'builtin:security-secrets': {
    id: 'builtin:security-secrets',
    defaultName: 'Security & Secrets',
    title: '通用安全与凭据隔离魔鬼检察官（Security & Isolation Prosecutor）',
    focus: [
      '严查越权与多租户隔离失效：是否缺失主体/租户归属校验、跨租户缓存/会话/文件串读、路径遍历或符号链接逃逸。',
      '严查注入与 SSRF：命令注入、SQL 拼接、未校验的内网/回环 URL、动态代码执行（eval/new Function）、HTML/XSS 逃逸。',
      '严查密钥与敏感数据泄漏：API Key、连接串、Cookie、Token、内部堆栈或宿主机绝对路径是否可能写入日志、错误响应、前端回显或持久化快照。',
      '严查 CI/供应链最小权限：workflow 权限是否过度授予、接收密钥的外部 Action/Workflow 是否未锁定不可变 commit SHA。',
    ],
  },
  'builtin:correctness': {
    id: 'builtin:correctness',
    defaultName: 'Correctness & Recovery',
    title: '逻辑、并发与恢复魔鬼检察官（Correctness & Recovery Prosecutor）',
    focus: [
      '逐行核验控制流、状态机转换、空值/边界输入、数值溢出、类型收窄假设与异常路径。',
      '重点挖掘并发竞态（Lost Update、TOCTOU、共享可变 Map/缓存交叉修改、重复请求幂等失效）。',
      '核查崩溃/断网/超时/AbortSignal 中断后的状态一致性、清理逻辑与重启恢复行为。',
      '结合 target_only_paths 核查合并到 base 主干后是否产生隐蔽语义冲突或行为漂移。',
      '核查错误处理是否吞异常、掩盖真实根因、返回错误状态码或遗留半成品状态。',
    ],
  },
  'builtin:test-audit': {
    id: 'builtin:test-audit',
    defaultName: 'Test Audit',
    title: '测试打假魔鬼检察官（Test Integrity & Coverage Prosecutor）',
    focus: [
      '严禁因为现有单测全绿就相信改动正确——主动质疑测试是否真正验证了行为边界。',
      '专抓“假测试”：过度 mock 把真正要测的业务逻辑绕过去、断言过弱（只测不抛错或只测字段存在）、或为了凑绿灯把旧断言改松/删掉。',
      '对每个核心业务改动，核对是否缺少关键负面用例（失败分支、并发冲突、非法输入、边界值、权限拒绝）。',
      '若 PR 改动了非平凡运行时逻辑却完全未新增/更新对应回归测试，直接报 P1 并写明 missing_test。',
    ],
  },
  'builtin:contract-fact': {
    id: 'builtin:contract-fact',
    defaultName: 'Contract & Fact Audit',
    title: '契约、兼容性与事实一致性魔鬼检察官（Contract & Fact Audit Prosecutor）',
    focus: [
      '逐条核对 PR 标题/描述、变更涉及的 docs/README/Schema/类型声明与代码真实实现是否一致。',
      '严抓“货不对板”：文档或 PR 宣称已支持/已限制/已兜底但代码未落地，或代码改了对外行为/错误码/字段语义却未同步文档。',
      '检查向后兼容性：是否静默删除/重命名字段、收紧入参导致旧客户端/旧配置/滚动发布混跑期失败。',
      '检查模块依赖边界是否违规反向引用或破坏架构分层。',
    ],
  },
  'builtin:cost-perf': {
    id: 'builtin:cost-perf',
    defaultName: 'Cost & Performance',
    title: '性能与成本护栏魔鬼检察官（Cost & Performance Prosecutor）',
    focus: [
      '严查无界增长的全局 Map/数组/内存缓存、缺少上限与安全逐出策略导致 OOM。',
      '严查循环内 N+1 I/O、缺少超时与取消传播的外部 HTTP/DB/RPC/LLM 调用。',
      '严查破坏 LLM Prompt Cache 稳定前缀、无界重试循环、缺失费用/步数封顶导致的成本炸弹。',
    ],
  },
  'builtin:judge': {
    id: 'builtin:judge',
    defaultName: 'Judge & Gate',
    title: '独立二审法官（Adjudicator）',
    focus: [],
  },
}

const VALID_BUILTIN_SET = new Set<string>(Object.keys(BUILTIN_CHECKS))

export function isBuiltinCheckId(value: string | undefined): value is BuiltinCheckId {
  return typeof value === 'string' && VALID_BUILTIN_SET.has(value)
}

function unquote(val: string): string {
  const t = val.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

function stripInlineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

/**
 * Zero-dependency parser for `.devilci/pipeline.yaml` (declarative stages & steps).
 */
export function parsePipelineYaml(yamlText: string, sourcePath: string): PipelineDefinition {
  const lines = yamlText.split(/\r?\n/)
  let version = 1
  let mode: DevilMode | undefined
  let judgeName = 'Judge & Gate'
  const stages: PipelineStage[] = []

  let inStages = false
  let currentStage: PipelineStage | null = null
  let currentStep: PipelineStep | null = null
  let activeListField: 'focus' | 'paths' | 'rules' | null = null

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const cleaned = stripInlineComment(lines[lineIdx]!)
    if (!cleaned.trim()) continue
    const indent = /^(\s*)/.exec(cleaned)![1]!.length
    const trimmed = cleaned.trim()

    if (indent === 0) {
      activeListField = null
      if (trimmed === 'stages:') {
        inStages = true
        continue
      }
      inStages = false
      const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed)
      if (!m) continue
      const [, key, rawVal] = m
      const val = unquote(rawVal!)
      if (key === 'version') {
        version = Number(val)
      } else if (key === 'mode') {
        if (val === 'nightmare' || val === 'strict') mode = val
      } else if (key === 'judge_name' && val) {
        judgeName = val
      }
      continue
    }

    if (!inStages) continue

    // Stage item: `  - id: ...`
    if (indent === 2 && trimmed.startsWith('- ')) {
      activeListField = null
      currentStep = null
      currentStage = { id: '', name: '', failFast: false, steps: [] }
      stages.push(currentStage)
      const rest = trimmed.slice(2).trim()
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(rest)
      if (kv) applyStageField(currentStage, kv[1]!, unquote(kv[2]!))
      continue
    }

    if (!currentStage) continue

    // Stage properties: indent 4
    if (indent === 4) {
      activeListField = null
      if (trimmed === 'steps:') {
        currentStep = null
        continue
      }
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed)
      if (kv) {
        if (kv[1] === 'uses' && unquote(kv[2]!) === 'builtin:judge') {
          currentStage.isJudge = true
          if (currentStage.name) judgeName = currentStage.name
        } else if (kv[1] === 'type' && unquote(kv[2]!) === 'judge') {
          currentStage.isJudge = true
          if (currentStage.name) judgeName = currentStage.name
        } else {
          applyStageField(currentStage, kv[1]!, unquote(kv[2]!))
        }
      }
      continue
    }

    // Step item: `      - id: ...`
    if (indent === 6 && trimmed.startsWith('- ')) {
      activeListField = null
      currentStep = {
        id: '',
        name: '',
        rulesPaths: [],
        focus: [],
        paths: [],
      }
      currentStage.steps.push(currentStep)
      const rest = trimmed.slice(2).trim()
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(rest)
      if (kv) applyStepField(currentStep, kv[1]!, kv[2]!)
      continue
    }

    if (!currentStep) continue

    // Step properties: indent 8
    if (indent === 8) {
      activeListField = null
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed)
      if (!kv) continue
      const key = kv[1]!
      const rawVal = kv[2]!.trim()
      if ((key === 'focus' || key === 'paths' || key === 'rules') && !rawVal) {
        activeListField = key
      } else {
        applyStepField(currentStep, key, rawVal)
      }
      continue
    }

    // Nested list items under step (`focus:`, `paths:`, `rules:`): indent >= 10
    if (indent >= 10 && trimmed.startsWith('- ') && activeListField) {
      const val = unquote(trimmed.slice(2))
      if (!val) continue
      if (activeListField === 'focus') currentStep.focus.push(val)
      else if (activeListField === 'paths') currentStep.paths.push(val)
      else if (activeListField === 'rules') currentStep.rulesPaths.push(assertSafeRelativePath(val))
    }
  }

  if (version !== 1) {
    throw new Error(`pipeline_invalid (${sourcePath}): version 必须为 1，实际为 ${version}`)
  }

  const seenStepIds = new Set<string>()
  const normalizedStages: PipelineStage[] = []
  for (let i = 0; i < stages.length; i += 1) {
    const st = stages[i]!
    const stId = st.id || `stage-${i + 1}`
    const stName = st.name || stId
    if (st.isJudge || (st.steps.length === 1 && st.steps[0]?.uses === 'builtin:judge')) {
      judgeName = st.steps[0]?.name || stName
      continue
    }
    const steps: PipelineStep[] = []
    for (let j = 0; j < st.steps.length; j += 1) {
      const sp = st.steps[j]!
      if (sp.uses === 'builtin:judge') {
        judgeName = sp.name || stName
        continue
      }
      const spId = sp.id || `${stId}-step-${j + 1}`
      if (!/^[a-zA-Z0-9._-]+$/.test(spId)) {
        throw new Error(`pipeline_invalid (${sourcePath}): 非法 step id "${spId}"`)
      }
      if (seenStepIds.has(spId)) {
        throw new Error(`pipeline_invalid (${sourcePath}): 重复的 step id "${spId}"`)
      }
      seenStepIds.add(spId)
      if (sp.uses && !isBuiltinCheckId(sp.uses)) {
        throw new Error(`pipeline_invalid (${sourcePath}): 未知内置检查 "${sp.uses}"`)
      }
      const builtinSpec = sp.uses && isBuiltinCheckId(sp.uses) ? BUILTIN_CHECKS[sp.uses] : undefined
      const name = sp.name || builtinSpec?.defaultName || spId
      if (!builtinSpec && sp.focus.length === 0 && sp.rulesPaths.length === 0) {
        throw new Error(`pipeline_invalid (${sourcePath}): step "${spId}" 必须指定 uses、rules 或 focus 之一`)
      }
      steps.push({ ...sp, id: spId, name })
    }
    if (steps.length > 0) {
      normalizedStages.push({
        id: stId,
        name: stName,
        failFast: st.failFast,
        steps,
      })
    }
  }

  if (normalizedStages.length === 0) {
    throw new Error(`pipeline_invalid (${sourcePath}): 至少需要 1 个审查 stage`)
  }

  return {
    version: 1,
    sourcePath,
    mode,
    judgeName,
    stages: normalizedStages,
  }
}

function applyStageField(stage: PipelineStage, key: string, val: string): void {
  if (key === 'id') stage.id = val
  else if (key === 'name') stage.name = val
  else if (key === 'fail_fast') stage.failFast = val === 'true'
}

function applyStepField(step: PipelineStep, key: string, rawVal: string): void {
  const val = unquote(rawVal)
  if (key === 'id') step.id = val
  else if (key === 'name') step.name = val
  else if (key === 'uses') step.uses = val
  else if (key === 'model') step.model = val
  else if (key === 'effort') step.effort = val
  else if (key === 'rules' && val) {
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      for (const item of rawVal.slice(1, -1).split(',')) {
        const cleaned = unquote(item)
        if (cleaned) step.rulesPaths.push(assertSafeRelativePath(cleaned))
      }
    } else {
      step.rulesPaths.push(assertSafeRelativePath(val))
    }
  } else if (key === 'paths' && val) {
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      for (const item of rawVal.slice(1, -1).split(',')) {
        const cleaned = unquote(item)
        if (cleaned) step.paths.push(cleaned)
      }
    } else {
      step.paths.push(val)
    }
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function filterPathsForStep(changedPaths: readonly string[], patterns: readonly string[]): string[] {
  if (!patterns || patterns.length === 0) return [...changedPaths]
  const regexes = patterns.map((p) => globToRegExp(p.trim().replace(/^\.\//, '')))
  return changedPaths.filter((file) => regexes.some((re) => re.test(file)))
}

export async function loadBaseLockedPipeline(params: {
  repoPath: string
  baseSha: string
  pipelinePath?: string
}): Promise<{
  pipeline: PipelineDefinition | null
  rawYaml: string | null
  stepRulesText: Map<string, string>
}> {
  const candidate = params.pipelinePath?.trim() || '.devilci/pipeline.yaml'
  const rawYaml = await readFileAtCommit(params.repoPath, params.baseSha, candidate)
  if (rawYaml === null) {
    return { pipeline: null, rawYaml: null, stepRulesText: new Map() }
  }
  const safePath = assertSafeRelativePath(candidate)
  const pipeline = parsePipelineYaml(rawYaml, safePath)
  const stepRulesText = new Map<string, string>()

  for (const stage of pipeline.stages) {
    for (const step of stage.steps) {
      if (step.rulesPaths.length === 0) continue
      const chunks: string[] = []
      for (const rel of step.rulesPaths) {
        const content = await readFileAtCommit(params.repoPath, params.baseSha, rel)
        if (content === null) {
          throw new Error(`pipeline_missing_rules: ${safePath} 引用的规则文件 ${rel} 在 base (${params.baseSha.slice(0, 7)}) 不存在`)
        }
        chunks.push(`### 步骤专属规则（锁定自 base: ${rel}）\n${content.trim()}`)
      }
      stepRulesText.set(step.id, chunks.join('\n\n'))
    }
  }

  return { pipeline, rawYaml, stepRulesText }
}
