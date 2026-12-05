import {
  PermissionDeniedError,
  type ReviewVerdict,
  ReviewVerdictSchema,
  type TaskRecord,
  type TaskStatus,
} from '@ai-workforce/shared';
import type { AuditStore } from '@ai-workforce/audit-log';
import type { ExecutionEngine } from '@ai-workforce/execution-engine';

export interface ReviewOutcome {
  verdict: ReviewVerdict;
  nextStatus: Extract<TaskStatus, 'COMPLETED' | 'CHANGES_REQUESTED' | 'ESCALATED_TO_HUMAN'>;
}

export class ReviewEngine {
  constructor(
    private readonly executionEngine: ExecutionEngine,
    private readonly auditStore: AuditStore,
    private readonly qaAgentId = 'ai-qa-engineer',
    private readonly maxReviewCycles = 3,
  ) {}

  async reviewTask(
    task: TaskRecord,
    workerOutput: string,
    artifacts: string[],
    traceId: string,
  ): Promise<ReviewOutcome> {
    if (task.assignedAgentId === this.qaAgentId) {
      throw new PermissionDeniedError(
        'Self-approval prohibited: QA agent cannot review its own task output',
        { taskId: task.id, qaAgentId: this.qaAgentId },
      );
    }

    const syntheticReviewTask: TaskRecord = {
      ...task,
      title: `QA Review: ${task.title}`,
      description: [
        `Evaluate the submitted output for task '${task.title}' against all acceptance criteria.`,
        `Worker Output:\n${workerOutput}`,
        `Produced Artifacts: ${artifacts.join(', ') || 'none'}`,
        `Return ONLY JSON matching { "verdict": "PASS" | "CHANGES_REQUESTED", "score": number, "findings": string[], "summary": string }.`,
      ].join('\n\n'),
      assignedAgentId: this.qaAgentId,
      reviewFeedback: null,
    };

    const qaResult = await this.executionEngine.executeTask(syntheticReviewTask, this.qaAgentId, {
      traceId,
      responseJson: true,
    });

    const verdict = this.parseVerdict(qaResult.output);

    let nextStatus: ReviewOutcome['nextStatus'];
    if (verdict.verdict === 'PASS') {
      nextStatus = 'COMPLETED';
    } else if (task.reviewCycleCount + 1 >= this.maxReviewCycles) {
      nextStatus = 'ESCALATED_TO_HUMAN';
    } else {
      nextStatus = 'CHANGES_REQUESTED';
    }

    await this.auditStore.record({
      traceId,
      directiveId: task.rootDirectiveId,
      taskId: task.id,
      agentId: this.qaAgentId,
      actorType: 'AI_AGENT',
      action: `review.verdict:${verdict.verdict}`,
      status: 'OK',
      details: {
        score: verdict.score,
        findings: verdict.findings,
        nextStatus,
        reviewCycle: task.reviewCycleCount + 1,
      },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });

    return { verdict, nextStatus };
  }

  private parseVerdict(raw: string): ReviewVerdict {
    try {
      const cleaned = raw
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();
      const parsed = JSON.parse(cleaned);
      const validated = ReviewVerdictSchema.safeParse(parsed);
      if (validated.success) return validated.data;
    } catch {
      // Fallback handled below
    }

    return {
      verdict: 'CHANGES_REQUESTED',
      score: 0,
      findings: [`QA agent produced non-conforming verdict payload: ${raw.slice(0, 200)}`],
      summary: 'Malformed QA verdict; requesting revision.',
    };
  }
}
