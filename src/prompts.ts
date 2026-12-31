import type {
  DevilMode,
  Finding,
  PrBackground,
  ReviewLane,
  ReviewTaskShard,
} from './types.ts'

const LANE_MISSIONS: Record<ReviewLane, { title: string; focus: string[] }> = {
  correctness: {
    title: '逻辑、并发与恢复魔鬼检察官（Correctness & Recovery Prosecutor）',
    focus: [
      '逐行核验控制流、状态机转换、空值/边界输入、数值溢出、类型收窄假设与异常路径。',
      '重点挖掘并发竞态（Lost Update、TOCTOU、共享可变 Map/缓存交叉修改、重复请求幂等失效）。',
      '核查崩溃/断网/超时/AbortSignal 中断后的状态一致性、清理逻辑与重启恢复行为。',
      '结合 target_only_paths 核查合并到 base 主干后是否产生隐蔽语义冲突或行为漂移。',
      '核查错误处理是否吞异常、掩盖真实根因、返回错误状态码或遗留半成品状态。',
    ],
  },
  'test-audit': {
    title: '测试打假魔鬼检察官（Test Integrity & Coverage Prosecutor）',
    focus: [
      '严禁因为现有单测全绿就相信改动正确——主动质疑测试是否真正验证了行为边界。',
      '专抓“假测试”：过度 mock 把真正要测的业务逻辑绕过去、断言过弱（只测不抛错或只测字段存在）、或为了凑绿灯把旧断言改松/删掉。',
      '对每个核心业务改动，核对是否缺少关键负面用例（失败分支、并发冲突、非法输入、边界值、权限拒绝）。',
      '若 PR 改动了非平凡运行时逻辑却完全未新增/更新对应回归测试，直接报 P1 并写明 missing_test。',
    ],
  },
  'contract-fact': {
    title: '契约、兼容性与事实一致性魔鬼检察官（Contract & Fact Audit Prosecutor）',
    focus: [
      '逐条核对 PR 标题/描述、变更涉及的 docs/README/Schema/类型声明与代码真实实现是否一致。',
      '严抓“货不对板”：文档或 PR 宣称已支持/已限制/已兜底但代码未落地，或代码改了对外行为/错误码/字段语义却未同步文档。',
      '检查向后兼容性：是否静默删除/重命名字段、收紧入参导致旧客户端/旧配置/滚动发布混跑期失败。',
      '检查模块依赖边界是否违规反向引用或破坏架构分层。',
    ],
  },
  'security-cost': {
    title: '安全、多租户与性能成本魔鬼检察官（Security, Isolation & Cost Prosecutor）',
    focus: [
      '严查越权与多租户隔离失效：是否缺失 tenant/user 归属校验、跨租户缓存/会话/文件串读、路径遍历/符号链接逃逸。',
      '严查注入与 SSRF：命令注入、SQL 拼接、未校验的内网/回环 URL、动态代码执行（eval/new Function）、HTML/XSS 逃逸。',
      '严查密钥与敏感数据泄漏：API Key、连接串、Cookie、内部堆栈或绝对路径是否可能写入日志、错误响应、前端回显或持久化快照。',
      '严查性能与成本炸弹：无界增长的全局 Map/数组缓存、循环内 N+1 I/O、缺少超时/熔断的外部调用或 Agent 循环、破坏 LLM Prompt Cache 前缀。',
    ],
  },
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
  const mission = LANE_MISSIONS[input.shard.lane]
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
    input.mergedRules,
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
