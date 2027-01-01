import {
  BUILTIN_CHECKS_CATALOG,
  filterPathsByBuiltinScope,
  getBuiltinPresetPipeline,
  isBuiltinCheckId,
  isBuiltinPresetId,
  isHybridBuiltin,
  listBuiltinChecks,
  resolveBuiltinCheck,
  type BuiltinCheckId,
  type BuiltinCheckKind,
  type BuiltinCheckSpec,
  type BuiltinPresetId,
  type BuiltinScopeKind,
} from './builtin-checks.ts'
import { assertSafeRelativePath, readFileAtCommit } from './git.ts'
import type { DevilMode, MergeMethod, PipelineDefinition, PipelineMergePolicy, PipelineStage, PipelineStep } from './types.ts'

export {
  BUILTIN_CHECKS_CATALOG,
  filterPathsByBuiltinScope,
  getBuiltinPresetPipeline,
  isBuiltinCheckId,
  isBuiltinPresetId,
  isHybridBuiltin,
  listBuiltinChecks,
  resolveBuiltinCheck,
  type BuiltinCheckId,
  type BuiltinCheckKind,
  type BuiltinCheckSpec,
  type BuiltinPresetId,
  type BuiltinScopeKind,
}

export const BUILTIN_CHECKS: Record<BuiltinCheckId, BuiltinCheckSpec> = BUILTIN_CHECKS_CATALOG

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

function parseInlineList(rawVal: string): string[] {
  if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
    return rawVal
      .slice(1, -1)
      .split(',')
      .map((item) => unquote(item))
      .filter(Boolean)
  }
  const single = unquote(rawVal)
  return single ? [single] : []
}

/**
 * Zero-dependency parser for `.devilci/pipeline.yaml` (declarative stages, steps, extends: builtin:default & disable).
 */
export function parsePipelineYaml(yamlText: string, sourcePath: string): PipelineDefinition {
  const lines = yamlText.split(/\r?\n/)
  let version = 1
  let mode: DevilMode | undefined
  let judgeName: string | undefined
  let extendsPreset: BuiltinPresetId | undefined
  let mergePolicy: PipelineMergePolicy | undefined
  const disabledStepIds = new Set<string>()
  const globalRulesPaths: string[] = []
  const stages: PipelineStage[] = []

  let topListSection: 'stages' | 'disable' | 'rules' | 'merge' | null = null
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
        topListSection = 'stages'
        continue
      }
      if (trimmed === 'disable:') {
        topListSection = 'disable'
        continue
      }
      if (trimmed === 'rules:') {
        topListSection = 'rules'
        continue
      }
      if (trimmed === 'merge:') {
        topListSection = 'merge'
        mergePolicy ??= { auto: false, method: 'squash', deleteBranch: true }
        continue
      }
      topListSection = null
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
      } else if (key === 'extends' && val) {
        if (!isBuiltinPresetId(val)) {
          throw new Error(`pipeline_invalid (${sourcePath}): 未知预设 "${val}"（支持 builtin:default）`)
        }
        extendsPreset = val
      } else if (key === 'disable' && rawVal!.trim()) {
        for (const item of parseInlineList(rawVal!.trim())) disabledStepIds.add(item)
      } else if (key === 'rules' && rawVal!.trim()) {
        for (const item of parseInlineList(rawVal!.trim())) globalRulesPaths.push(assertSafeRelativePath(item))
      }
      continue
    }

    if (topListSection === 'disable' && trimmed.startsWith('- ')) {
      const id = unquote(trimmed.slice(2))
      if (id) disabledStepIds.add(id)
      continue
    }

    if (topListSection === 'rules' && trimmed.startsWith('- ')) {
      const r = unquote(trimmed.slice(2))
      if (r) globalRulesPaths.push(assertSafeRelativePath(r))
      continue
    }

    if (topListSection === 'merge') {
      const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed)
      if (!kv) continue
      const mKey = kv[1]!
      const mVal = unquote(kv[2]!)
      mergePolicy ??= { auto: false, method: 'squash', deleteBranch: true }
      if (mKey === 'auto') {
        if (mVal !== 'true' && mVal !== 'false') {
          throw new Error(`pipeline_invalid (${sourcePath}): merge.auto 必须为 true 或 false，实际为 "${mVal}"`)
        }
        mergePolicy.auto = mVal === 'true'
      } else if (mKey === 'method') {
        if (mVal !== 'squash' && mVal !== 'merge' && mVal !== 'rebase') {
          throw new Error(`pipeline_invalid (${sourcePath}): merge.method 必须为 squash|merge|rebase，实际为 "${mVal}"`)
        }
        mergePolicy.method = mVal as MergeMethod
      } else if (mKey === 'delete_branch') {
        if (mVal !== 'true' && mVal !== 'false') {
          throw new Error(`pipeline_invalid (${sourcePath}): merge.delete_branch 必须为 true 或 false，实际为 "${mVal}"`)
        }
        mergePolicy.deleteBranch = mVal === 'true'
      }
      continue
    }

    if (topListSection !== 'stages') continue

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

  let mergedRawStages: PipelineStage[] = []
  let resolvedJudgeName = judgeName ?? '6. Judge & Gate'
  if (extendsPreset) {
    const presetDef = getBuiltinPresetPipeline(extendsPreset, mode)
    if (!judgeName) resolvedJudgeName = presetDef.judgeName
    mergedRawStages = presetDef.stages.map((st) => ({
      ...st,
      steps: st.steps
        .filter((sp) => !disabledStepIds.has(sp.id))
        .map((sp) => ({
          ...sp,
          rulesPaths: [...new Set([...sp.rulesPaths, ...globalRulesPaths])],
          focus: [...sp.focus],
          paths: [...sp.paths],
        })),
    }))
  }

  const rawStagesToNormalize: PipelineStage[] = [...mergedRawStages]
  for (const st of stages) {
    if (st.isJudge || (st.steps.length === 1 && st.steps[0]?.uses === 'builtin:judge')) {
      resolvedJudgeName = st.steps[0]?.name || st.name || resolvedJudgeName
      continue
    }
    const existingIdx = st.id ? rawStagesToNormalize.findIndex((x) => x.id === st.id) : -1
    if (existingIdx >= 0 && extendsPreset) {
      const existing = rawStagesToNormalize[existingIdx]!
      const overrideById = new Map(st.steps.map((sp) => [sp.id, sp]))
      const combinedSteps = existing.steps.map((sp) => overrideById.get(sp.id) ?? sp)
      for (const sp of st.steps) {
        if (!existing.steps.some((e) => e.id === sp.id)) combinedSteps.push(sp)
      }
      rawStagesToNormalize[existingIdx] = {
        ...existing,
        name: st.name || existing.name,
        failFast: st.failFast || existing.failFast,
        steps: combinedSteps,
      }
    } else {
      rawStagesToNormalize.push(st)
    }
  }

  const seenStepIds = new Set<string>()
  const normalizedStages: PipelineStage[] = []
  for (let i = 0; i < rawStagesToNormalize.length; i += 1) {
    const st = rawStagesToNormalize[i]!
    const stId = st.id || `stage-${i + 1}`
    const stName = st.name || stId
    const steps: PipelineStep[] = []
    for (let j = 0; j < st.steps.length; j += 1) {
      const sp = st.steps[j]!
      if (sp.uses === 'builtin:judge') {
        resolvedJudgeName = sp.name || stName
        continue
      }
      const spId = sp.id || `${stId}-step-${j + 1}`
      if (disabledStepIds.has(spId)) continue
      if (!/^[a-zA-Z0-9._-]+$/.test(spId)) {
        throw new Error(`pipeline_invalid (${sourcePath}): 非法 step id "${spId}"`)
      }
      if (seenStepIds.has(spId)) {
        throw new Error(`pipeline_invalid (${sourcePath}): 重复的 step id "${spId}"`)
      }
      seenStepIds.add(spId)
      const builtinSpec = sp.uses ? resolveBuiltinCheck(sp.uses) : undefined
      if (sp.uses && !builtinSpec) {
        throw new Error(`pipeline_invalid (${sourcePath}): 未知内置检查 "${sp.uses}"`)
      }
      const name = sp.name || builtinSpec?.defaultName || spId
      const rulesPaths = [...new Set([...sp.rulesPaths, ...globalRulesPaths])]
      if (!builtinSpec && sp.focus.length === 0 && rulesPaths.length === 0) {
        throw new Error(`pipeline_invalid (${sourcePath}): step "${spId}" 必须指定 uses、rules 或 focus 之一`)
      }
      steps.push({ ...sp, id: spId, name, rulesPaths })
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
    judgeName: resolvedJudgeName,
    merge: mergePolicy,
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
    for (const item of parseInlineList(rawVal)) {
      step.rulesPaths.push(assertSafeRelativePath(item))
    }
  } else if (key === 'paths' && val) {
    for (const item of parseInlineList(rawVal)) {
      step.paths.push(item)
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

export function filterPathsForStep(
  changedPaths: readonly string[],
  patterns: readonly string[],
  usesBuiltin?: string,
): string[] {
  if (patterns && patterns.length > 0) {
    const regexes = patterns.map((p) => globToRegExp(p.trim().replace(/^\.\//, '')))
    return changedPaths.filter((file) => regexes.some((re) => re.test(file)))
  }
  return filterPathsByBuiltinScope(changedPaths, usesBuiltin)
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
