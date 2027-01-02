import type { TokenUsage } from './cost.ts'

export type BuiltinLegacyLane = 'correctness' | 'test-audit' | 'contract-fact' | 'security-cost'

// Generalized step/lane ID: supports legacy 4 lanes as well as any custom step ID from `.devilci/pipeline.yaml`.
export type ReviewLane = string

export type PipelineStep = {
  id: string
  name: string
  uses?: string
  rulesPaths: string[]
  focus: string[]
  paths: string[]
  model?: string
  effort?: string
}

export type PipelineStage = {
  id: string
  name: string
  failFast: boolean
  isJudge?: boolean
  steps: PipelineStep[]
}

export type MergeMethod = 'squash' | 'merge' | 'rebase'

export type PipelineMergePolicy = {
  auto: boolean
  method: MergeMethod
  deleteBranch: boolean
}

export type PipelineDefinition = {
  version: 1
  sourcePath: string
  mode?: DevilMode
  judgeName: string
  merge?: PipelineMergePolicy
  stages: PipelineStage[]
}

export type DevilMode = 'nightmare' | 'strict'

export type DevilBackend = 'openai-agent' | 'gemini-agent' | 'codex' | 'agy'

export type FindingPriority = 0 | 1 | 2 | 3

export type ProsecutorDecision = 'pass' | 'changes_requested' | 'needs_review'

export type PriorResolutionStatus = 'resolved' | 'reopened' | 'regression' | 'not_applicable'

export type JudgeVerdictKind = 'block' | 'dismiss' | 'insufficient'

export type Finding = {
  id: string
  path: string
  line: number
  priority: FindingPriority
  category: string
  title: string
  trigger: string
  impact: string
  evidence: string
  required_fix: string
  missing_test: string | null
}

export type PriorFinding = {
  id: string
  lane: ReviewLane
  path: string
  line: number
  priority: FindingPriority
  title: string
  trigger: string
  impact: string
  evidence: string
}

export type PriorResolution = {
  prior_id: string
  status: PriorResolutionStatus
  evidence: string
}

export type ProsecutorReport = {
  schema_version: 1
  lane: ReviewLane
  shard_index: number
  rules_sha256: string
  context_sha256: string
  reviewed_paths: string[]
  decision: ProsecutorDecision
  summary: string
  findings: Finding[]
  prior_resolutions: PriorResolution[]
}

export type JudgeAdjudication = {
  finding_id: string
  verdict: JudgeVerdictKind
  confidence: number
  final_priority: FindingPriority
  reason: string
  counter_evidence: string | null
}

export type JudgeReport = {
  schema_version: 1
  rules_sha256: string
  context_sha256: string
  summary: string
  adjudications: JudgeAdjudication[]
}

export type PrBackground = {
  number?: number
  title: string
  body: string
  author?: string
  url?: string
}

export type ReviewTaskShard = {
  lane: ReviewLane
  stepName?: string
  stageId?: string
  usesBuiltin?: string
  customFocus?: string[]
  extraRulesText?: string
  modelOverride?: string
  effortOverride?: string
  shardIndex: number
  totalShards: number
  assignedPaths: string[]
  priorFindings: PriorFinding[]
}

export type ResolvedFindingDecision = {
  finding: Finding
  lane: ReviewLane
  adjudication: JudgeAdjudication | null
  blocking: boolean
  blockReason: string
}

export type LaneExecutionRecord = {
  lane: ReviewLane
  stepName?: string
  stageId?: string
  shardIndex: number
  status: 'passed' | 'findings' | 'failed' | 'skipped'
  assignedPaths: string[]
  reviewedPaths: string[]
  durationMs: number
  usage?: TokenUsage
  error?: string
  report?: ProsecutorReport
}

export type LaneBundleArtifact = {
  schema_version: 1
  lane: ReviewLane
  mode: DevilMode
  base_sha: string
  head_sha: string
  merge_base_sha: string
  review_tree_sha: string
  rules_path: string | null
  pipeline_path?: string | null
  fail_fast_stopped_stage?: string | null
  rules_sha256: string
  context_sha256: string
  changed_paths: string[]
  target_only_paths: string[]
  shards: LaneExecutionRecord[]
  usage: TokenUsage
  errors: string[]
  duration_ms: number
}

export type DevilConclusion = 'pass' | 'blocked' | 'error'

export type DevilVerdict = {
  schema_version: 1
  conclusion: DevilConclusion
  mode: DevilMode
  base_sha: string
  head_sha: string
  merge_base_sha: string
  review_tree_sha: string
  rules_path: string | null
  pipeline_path?: string | null
  fail_fast_stopped_stage?: string | null
  rules_sha256: string
  context_sha256: string
  changed_paths: string[]
  target_only_paths: string[]
  lanes: LaneExecutionRecord[]
  judge_usage?: TokenUsage
  total_usage: TokenUsage
  blocking_findings: ResolvedFindingDecision[]
  advisory_findings: ResolvedFindingDecision[]
  dismissed_findings: ResolvedFindingDecision[]
  unresolved_prior_ids: string[]
  errors: string[]
  duration_ms: number
}

export type DevilStageEvent =
  | {
    type: 'plan_done'
    changedPaths: number
    activeLanes: ReviewLane[]
    stepNames: Record<string, string>
    stages?: Array<{ id: string; name: string; stepIds: string[]; stepNames: string[] }>
    judgeName: string
    pipelinePath: string | null
  }
  | { type: 'stage_start'; stageId: string; stageName: string; stepCount: number }
  | {
    type: 'stage_done'
    stageId: string
    stageName: string
    status: 'passed' | 'blocked' | 'error' | 'skipped'
    durationMs: number
    blockingCount: number
    findingsCount: number
  }
  | { type: 'lane_start'; lane: ReviewLane; stepName: string }
  | {
    type: 'lane_done'
    lane: ReviewLane
    stepName: string
    ok: boolean
    skipped?: boolean
    skipReason?: string
    reviewed: number
    assigned: number
    findings: number
    durationMs: number
    error?: string
  }
  | { type: 'fail_fast_triggered'; stageId: string; stageName: string; skippedLanes: Array<{ lane: ReviewLane; stepName: string }>; skippedStages?: Array<{ id: string; name: string }> }
  | { type: 'judge_start'; candidateCount: number; judgeName: string }
  | { type: 'judge_done'; conclusion: DevilConclusion; blocking: number; dismissed: number; errors: number; judgeName: string }

export type DevilReviewOptions = {
  repoPath: string
  baseRef: string
  headRef: string
  outputDir: string
  mode: DevilMode
  rulesPath?: string
  pipelinePath?: string
  prBackground?: PrBackground
  priorFindings?: PriorFinding[]
  prosecutorModel?: string
  prosecutorReasoningEffort?: string
  judgeModel?: string
  judgeReasoningEffort?: string
  backend?: DevilBackend
  codexBinary?: string
  codexUseLocalLogin?: boolean
  agyBinary?: string
  apiKey?: string
  apiBaseUrl?: string
  geminiApiKey?: string
  geminiApiBaseUrl?: string
  timeoutMs?: number
  maxPathsPerShard?: number
  maxShardsPerLane?: number
  maxStepRetries?: number
  concurrency?: number
  skipMergeTree?: boolean
  onlyLane?: ReviewLane
  extraEnv?: Record<string, string>
  onStageEvent?: (event: DevilStageEvent) => void | Promise<void>
}
