import { BUILTIN_CHECKS, isBuiltinCheckId } from './pipeline.ts'
import type {
  DevilMode,
  Finding,
  PrBackground,
  ReviewLane,
  ReviewTaskShard,
} from './types.ts'

const LEGACY_LANE_MISSIONS: Record<string, { title: string; focus: string[] }> = {
  correctness: BUILTIN_CHECKS['builtin:correctness'],
  'test-audit': BUILTIN_CHECKS['builtin:test-audit'],
  'contract-fact': BUILTIN_CHECKS['builtin:contract-fact'],
  'security-cost': {
    title: '安全、多租户与性能成本魔鬼检察官（Security, Isolation & Cost Prosecutor）',
    focus: [
      ...BUILTIN_CHECKS['builtin:security-secrets'].focus,
      ...BUILTIN_CHECKS['builtin:cost-perf'].focus,
    ],
  },
}

function resolveShardMission(shard: ReviewTaskShard): { title: string; focus: string[] } {
  const builtinSpec = isBuiltinCheckId(shard.usesBuiltin) ? BUILTIN_CHECKS[shard.usesBuiltin] : undefined
  const legacySpec = LEGACY_LANE_MISSIONS[shard.lane]
  const title = shard.stepName
    ? `${shard.stepName} 魔鬼检察官（${shard.lane}）`
    : builtinSpec?.title ?? legacySpec?.title ?? `${shard.lane} 专职魔鬼检察官`
  const focus: string[] = [
    ...(builtinSpec?.focus ?? (!shard.customFocus?.length && legacySpec ? legacySpec.focus : [])),
    ...(shard.customFocus ?? []),
  ]
  if (focus.length === 0) {
    focus.push('严格按照本轮生效规则与步骤专属规则逐行白盒审查分配的全部路径，只报告有确凿源码证据和可达触发路径的真实缺陷。')
  }
  return { title, focus }
}

export function buildProsecutorPrompt(input: {
  shard: ReviewTaskShard
  mode: DevilMode
  baseSha: string
  headSha: string
  mergeBaseSha: string
  reviewTreeSha: string
  rulesSha256: string
  contextSha256: string
  mergedRules: string
  targetOnlyPaths: readonly string[]
  prBackground?: PrBackground
}): string {
  const mission = resolveShardMission(input.shard)
  const idPrefix = `${input.shard.lane}-s${input.shard.shardIndex}`
  const priorBlock = input.shard.priorFindings.length > 0
    ? JSON.stringify(input.shard.priorFindings, null, 2)
    : '[]'

  const prBlock = input.prBackground
    ? [
      `PR #${input.prBackground.number ?? 'N/A'}: ${input.prBackground.title}`,
      input.prBackground.body ? `PR 描述：\n${input.prBackground.body}` : 'PR 描述：（空）',
    ].join('\n')
    : '（无外部 PR 文本，以 git diff 与仓库文档为准）'

  const effectiveRules = input.shard.extraRulesText
    ? `${input.mergedRules}\n\n${input.shard.extraRulesText}`
    : input.mergedRules

  return [
    `你是 Devil CI 的【${mission.title}】。`,
    `当前审阅强度：${input.mode.toUpperCase()}（${input.mode === 'nightmare' ? '噩梦级严审：绝不放过任何可证实的真实缺陷与测试缺口' : '严格模式'}）。`,
    '',
    '## 只读与执行边界',
    '- 你处于只读沙箱，严禁修改任何文件，严禁尝试 git commit/checkout/reset，严禁运行会改写工作区的命令。',
    '- 你可以自由使用只读命令阅读任意源码、运行 `git diff` / `git show` / `git grep` 追踪完整上下游调用链。',
    '- 请务必核对 `git diff <mergeBaseSha> <headSha> -- <path>` 以及当前 checkout 中的完整合入态源码（test-merge tree）。',
    '- 最终只能输出符合 `--output-schema` 要求的纯 JSON 对象，不要夹带 Markdown 围栏或多余说明。',
    '',
    '## 本轮冻结上下文（原样写入输出 JSON 对应字段）',
    `- lane: "${input.shard.lane}"`,
    `- shard_index: ${input.shard.shardIndex} (共 ${input.shard.totalShards} 片)`,
    `- base_sha: ${input.baseSha}`,
    `- head_sha: ${input.headSha}`,
    `- merge_base_sha: ${input.mergeBaseSha}`,
    `- review_tree_sha: ${input.reviewTreeSha}`,
    `- rules_sha256: "${input.rulesSha256}"`,
    `- context_sha256: "${input.contextSha256}"`,
    `- finding id 前缀必须为 "${idPrefix}-f1", "${idPrefix}-f2", ...`,
    '',
    '## 本轮专职审查重点',
    ...mission.focus.map((item, i) => `${i + 1}. ${item}`),
    '',
    '## 必须 100% 完整覆盖的变更路径（reviewed_paths 必须覆盖下列全部路径，少一个即判定审查失败）',
    ...input.shard.assignedPaths.map((p) => `- ${p}`),
    '',
    '## 目标分支分叉后的并行改动路径（用于合并影响分析）',
    ...(input.targetOnlyPaths.length > 0 ? input.targetOnlyPaths.slice(0, 80).map((p) => `- ${p}`) : ['- （无）']),
    '',
    '## PR 背景声明',
    prBlock,
    '',
    '## 上一轮未结项旧债（prior_resolutions 必须逐条核验并给出源码证据，未修干净的必须 reopened 并在 findings 中以原级别重新报告）',
    priorBlock,
    '',
    '## 本轮生效规则（已锁定自 base 分支）',
    effectiveRules,
  ].join('\n')
}

export function buildJudgePrompt(input: {
  mode: DevilMode
  baseSha: string
  headSha: string
  mergeBaseSha: string
  rulesSha256: string
  contextSha256: string
  mergedRules: string
  candidates: Array<{ lane: ReviewLane; finding: Finding }>
}): string {
  return [
    '你是 Devil CI 的【独立二审法官 / 误报过滤器（Adjudicator）】。',
    '你与 Layer 1 魔鬼检察官完全隔离。你的唯一职责是：逐条核验下列 P0/P1/P2 候选指控，去源码中亲自查证触发路径是否真的成立、是否存在上层守卫或类型约束使其不可达。',
    '',
    '## 裁决铁律（疑罪从阻，拒绝和稀泥）',
    '1. 检察官的主张不是既定事实。你必须在只读沙箱里打开对应文件和上下游调用链核实证据。',
    '2. 只有在你找到**确凿源码反证**（例如：上层已校验拦截、分支死代码、检察官读错了行号或语义、纯风格/命名偏好）时，才判 `dismiss`，并在 `counter_evidence` 写出具体文件与行号反证。',
    '3. 若触发路径在当前合入态源码中**确实可达且构成真实风险/缺陷/测试作假/契约违背**，判 `block` 并给出准确 `confidence`（0~1）与 `final_priority`（0~3）。',
    '4. 若因信息不足无法证实也无法证伪，必须判 `insufficient`，绝不要猜！在 Devil 模式下，P0/P1 的 `insufficient` 默认仍阻断（宁可拦截也不放过潜在炸弹）。',
    '5. 严禁修改任何文件；必须为候选列表中的**每一条** `finding_id` 输出裁决，一条都不能漏。',
    '',
    '## 本轮冻结指纹（原样写入输出 JSON）',
    `- mode: ${input.mode}`,
    `- base_sha: ${input.baseSha}`,
    `- head_sha: ${input.headSha}`,
    `- merge_base_sha: ${input.mergeBaseSha}`,
    `- rules_sha256: "${input.rulesSha256}"`,
    `- context_sha256: "${input.contextSha256}"`,
    '',
    '## 生效规则（锁定自 base）',
    input.mergedRules,
    '',
    '## 待裁决的候选指控清单',
    JSON.stringify(input.candidates, null, 2),
  ].join('\n')
}
