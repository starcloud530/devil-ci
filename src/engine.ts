import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCodexReadOnly } from './codex.ts'
import {
  captureWorkspaceFingerprint,
  fingerprintsEqual,
  prepareReviewWorkspace,
  sha256Text,
} from './git.ts'
import { buildJudgePrompt, buildProsecutorPrompt } from './prompts.ts'
import { renderMarkdownReport } from './render.ts'
import { buildReviewPlan, composeMergedRules } from './routing.ts'
import type {
  DevilReviewOptions,
  DevilVerdict,
  Finding,
  JudgeAdjudication,
  LaneExecutionRecord,
  ResolvedFindingDecision,
  ReviewLane,
} from './types.ts'
import {
  evaluateFindingDecision,
  isCandidateForJudge,
  validateJudgeReport,
  validateProsecutorReport,
} from './validate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
// Works both from src/ and compiled dist/src/
const REPO_ROOT = HERE.endsWith(join('dist', 'src')) ? resolve(HERE, '..', '..') : resolve(HERE, '..')
const PROSECUTOR_SCHEMA = join(REPO_ROOT, 'schemas', 'prosecutor-report.schema.json')
const JUDGE_SCHEMA = join(REPO_ROOT, 'schemas', 'judge-verdict.schema.json')

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

export async function runDevilReview(options: DevilReviewOptions): Promise<DevilVerdict> {
  const started = Date.now()
  const outputDir = resolve(options.outputDir)
  const workRoot = join(outputDir, '_work')
  const evidenceDir = join(outputDir, 'evidence')
  await Promise.all([
    mkdir(outputDir, { recursive: true, mode: 0o700 }),
    mkdir(evidenceDir, { recursive: true, mode: 0o700 }),
  ])

  const priorFindings = options.priorFindings ?? []
  const codexBinary = options.codexBinary || process.env.DEVIL_CI_CODEX_BIN || 'codex'
  const timeoutMs = options.timeoutMs ?? 600_000
  const concurrency = options.concurrency ?? 4

  const workspace = await prepareReviewWorkspace({
    repoPath: options.repoPath,
    baseRef: options.baseRef,
    headRef: options.headRef,
    workRoot,
    rulesPath: options.rulesPath,
    skipMergeTree: options.skipMergeTree,
  })

  try {
    const mergedRules = composeMergedRules(workspace.baseRulesText, workspace.rulesPath)
    const rulesSha256 = sha256Text(mergedRules)
    const contextPayload = {
      mode: options.mode,
      base_sha: workspace.baseSha,
      head_sha: workspace.headSha,
      merge_base_sha: workspace.mergeBaseSha,
      review_tree_sha: workspace.reviewTreeSha,
      rules_path: workspace.rulesPath,
      rules_sha256: rulesSha256,
      changed_paths: workspace.changedPaths,
      target_only_paths: workspace.targetOnlyPaths,
      prior_ids: priorFindings.map((p) => p.id),
    }
    const contextSha256 = sha256Text(JSON.stringify(contextPayload))

    await writeFile(
      join(outputDir, 'context.json'),
      JSON.stringify({ ...contextPayload, context_sha256: contextSha256 }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    )

    const plan = buildReviewPlan({
      changedPaths: workspace.changedPaths,
      mode: options.mode,
      hasPrBackground: Boolean(options.prBackground && (options.prBackground.title || options.prBackground.body)),
      priorFindings,
      maxPathsPerShard: options.maxPathsPerShard,
      maxShardsPerLane: options.maxShardsPerLane,
    })

    if (plan.length === 0) {
      const verdict: DevilVerdict = {
        schema_version: 1,
        conclusion: 'pass',
        mode: options.mode,
        base_sha: workspace.baseSha,
        head_sha: workspace.headSha,
        merge_base_sha: workspace.mergeBaseSha,
        review_tree_sha: workspace.reviewTreeSha,
        rules_path: workspace.rulesPath,
        rules_sha256: rulesSha256,
        context_sha256: contextSha256,
        changed_paths: workspace.changedPaths,
        target_only_paths: workspace.targetOnlyPaths,
        lanes: [],
        blocking_findings: [],
        advisory_findings: [],
        dismissed_findings: [],
        unresolved_prior_ids: [],
        errors: [],
        duration_ms: Date.now() - started,
      }
      await persistOutputs(outputDir, verdict)
      return verdict
    }

    const beforeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
    const errors: string[] = []

    // Layer 1: Parallel read-only prosecutor shards.
    const laneRecords = await runPool(plan, concurrency, async (shard): Promise<LaneExecutionRecord> => {
      const laneStarted = Date.now()
      const label = `prosecutor-${shard.lane}-s${shard.shardIndex}`
      const prompt = buildProsecutorPrompt({
        shard,
        mode: options.mode,
        baseSha: workspace.baseSha,
        headSha: workspace.headSha,
        mergeBaseSha: workspace.mergeBaseSha,
        reviewTreeSha: workspace.reviewTreeSha,
        rulesSha256,
        contextSha256,
        mergedRules,
        targetOnlyPaths: workspace.targetOnlyPaths,
        prBackground: options.prBackground,
      })
      const outJson = join(evidenceDir, `${label}.report.json`)
      try {
        const execResult = await runCodexReadOnly({
          codexBinary,
          checkoutDir: workspace.checkoutDir,
          workDir: join(workRoot, label),
          schemaPath: PROSECUTOR_SCHEMA,
          outputJsonPath: outJson,
          prompt,
          model: options.prosecutorModel,
          reasoningEffort: options.prosecutorReasoningEffort ?? 'high',
          apiKey: options.apiKey,
          apiBaseUrl: options.apiBaseUrl,
          timeoutMs,
          label,
          extraEnv: options.extraEnv,
        })

        // Anti-tamper check right after execution.
        const afterFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
        if (!fingerprintsEqual(beforeFingerprint, afterFingerprint)) {
          throw new Error(`reviewer_modified_checkout: ${label} 越过只读沙箱修改了工作区文件`)
        }

        const report = validateProsecutorReport(execResult.rawJson, {
          shard,
          rulesSha256,
          contextSha256,
        })

        return {
          lane: shard.lane,
          shardIndex: shard.shardIndex,
          status: report.findings.length > 0 ? 'findings' : 'passed',
          assignedPaths: shard.assignedPaths,
          reviewedPaths: report.reviewed_paths,
          durationMs: Date.now() - laneStarted,
          report,
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        errors.push(`${label}: ${message}`)
        return {
          lane: shard.lane,
          shardIndex: shard.shardIndex,
          status: 'failed',
          assignedPaths: shard.assignedPaths,
          reviewedPaths: [],
          durationMs: Date.now() - laneStarted,
          error: message,
        }
      }
    })

    // Final workspace integrity verification across all parallel shards.
    const postLayer1Fingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
    if (!fingerprintsEqual(beforeFingerprint, postLayer1Fingerprint)) {
      errors.push('reviewer_modified_checkout: Layer 1 审阅结束后工作区指纹发生变化')
    }

    // Collect findings from all succeeded shards (dedup IDs if multiple shards somehow collided).
    const allFindings: Array<{ lane: ReviewLane; finding: Finding }> = []
    const seenIds = new Set<string>()
    for (const record of laneRecords) {
      if (!record.report) continue
      for (const finding of record.report.findings) {
        let id = finding.id
        if (seenIds.has(id)) {
          id = `${record.lane}-s${record.shardIndex}-${id}`
        }
        seenIds.add(id)
        allFindings.push({
          lane: record.lane,
          finding: id === finding.id ? finding : { ...finding, id },
        })
      }
    }

    // Check unresolved prior IDs across lanes.
    const resolvedPriorSet = new Set<string>()
    for (const record of laneRecords) {
      if (!record.report) continue
      for (const res of record.report.prior_resolutions) {
        if (res.status === 'resolved' || res.status === 'not_applicable') {
          resolvedPriorSet.add(res.prior_id)
        }
      }
    }
    const unresolvedPriorIds = priorFindings
      .map((p) => p.id)
      .filter((id) => !resolvedPriorSet.has(id))

    // Layer 2: Independent Adjudicator / Judge for blocking candidates.
    const judgeCandidates = allFindings.filter((item) => isCandidateForJudge(item.finding, options.mode))
    const adjudicationMap = new Map<string, JudgeAdjudication>()

    if (judgeCandidates.length > 0) {
      const judgePrompt = buildJudgePrompt({
        mode: options.mode,
        baseSha: workspace.baseSha,
        headSha: workspace.headSha,
        mergeBaseSha: workspace.mergeBaseSha,
        rulesSha256,
        contextSha256,
        mergedRules,
        candidates: judgeCandidates,
      })
      const judgeOutJson = join(evidenceDir, 'judge.report.json')
      try {
        const judgeExec = await runCodexReadOnly({
          codexBinary,
          checkoutDir: workspace.checkoutDir,
          workDir: join(workRoot, 'judge'),
          schemaPath: JUDGE_SCHEMA,
          outputJsonPath: judgeOutJson,
          prompt: judgePrompt,
          model: options.judgeModel ?? options.prosecutorModel,
          reasoningEffort: options.judgeReasoningEffort ?? 'high',
          apiKey: options.apiKey,
          apiBaseUrl: options.apiBaseUrl,
          timeoutMs,
          label: 'judge',
          extraEnv: options.extraEnv,
        })

        const postJudgeFingerprint = await captureWorkspaceFingerprint(workspace.checkoutDir)
        if (!fingerprintsEqual(beforeFingerprint, postJudgeFingerprint)) {
          throw new Error('reviewer_modified_checkout: 二审法官越过只读沙箱修改了工作区文件')
        }

        const validatedJudge = validateJudgeReport(judgeExec.rawJson, {
          rulesSha256,
          contextSha256,
          candidateIds: judgeCandidates.map((c) => c.finding.id),
        })
        for (const adj of validatedJudge.adjudications) {
          adjudicationMap.set(adj.finding_id, adj)
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        errors.push(`judge: ${message}`)
        // Fail-closed: judge failure leaves adjudicationMap empty so P0/P1/nightmare-P2 candidates still BLOCK.
      }
    }

    const blockingFindings: ResolvedFindingDecision[] = []
    const advisoryFindings: ResolvedFindingDecision[] = []
    const dismissedFindings: ResolvedFindingDecision[] = []

    for (const item of allFindings) {
      const adj = adjudicationMap.get(item.finding.id) ?? null
      const evaluated = evaluateFindingDecision(item, adj, options.mode)
      if (evaluated.blocking) {
        blockingFindings.push(evaluated)
      } else if (adj?.verdict === 'dismiss') {
        dismissedFindings.push(evaluated)
      } else {
        advisoryFindings.push(evaluated)
      }
    }

    // Sort blocking findings by severity (P0 first) then path/line.
    blockingFindings.sort((a, b) => (
      (a.adjudication?.final_priority ?? a.finding.priority) - (b.adjudication?.final_priority ?? b.finding.priority)
      || a.finding.path.localeCompare(b.finding.path)
      || a.finding.line - b.finding.line
    ))

    // Conclusion priority: fail-closed on execution errors OR blocking findings.
    const conclusion = errors.length > 0
      ? 'error'
      : blockingFindings.length > 0
        ? 'blocked'
        : 'pass'

    const verdict: DevilVerdict = {
      schema_version: 1,
      conclusion,
      mode: options.mode,
      base_sha: workspace.baseSha,
      head_sha: workspace.headSha,
      merge_base_sha: workspace.mergeBaseSha,
      review_tree_sha: workspace.reviewTreeSha,
      rules_path: workspace.rulesPath,
      rules_sha256: rulesSha256,
      context_sha256: contextSha256,
      changed_paths: workspace.changedPaths,
      target_only_paths: workspace.targetOnlyPaths,
      lanes: laneRecords,
      blocking_findings: blockingFindings,
      advisory_findings: advisoryFindings,
      dismissed_findings: dismissedFindings,
      unresolved_prior_ids: unresolvedPriorIds,
      errors,
      duration_ms: Date.now() - started,
    }

    await persistOutputs(outputDir, verdict)
    return verdict
  } finally {
    await workspace.cleanup()
  }
}

async function persistOutputs(outputDir: string, verdict: DevilVerdict): Promise<void> {
  const markdown = renderMarkdownReport(verdict)
  await Promise.all([
    writeFile(join(outputDir, 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }),
    writeFile(join(outputDir, 'summary.md'), markdown, { encoding: 'utf8', mode: 0o600 }),
  ])
}
