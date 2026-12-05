import { describe, expect, it } from 'vitest';
import { TaskCycleError } from '@ai-workforce/shared';
import { DagScheduler, SqliteTaskStore } from '@ai-workforce/task-manager';

describe('DagScheduler & Persistent SqliteTaskStore', () => {
  it('orders valid acyclic subtasks topologically', () => {
    const scheduler = new DagScheduler();
    const ordered = scheduler.validateAcyclic([
      {
        key: 'qa',
        title: 'QA',
        description: 'Verify',
        assignedAgentId: 'ai-developer',
        dependencies: ['impl'],
        acceptanceCriteria: ['Passes'],
        priority: 'medium',
      },
      {
        key: 'research',
        title: 'Research',
        description: 'Gather info',
        assignedAgentId: 'ai-researcher',
        dependencies: [],
        acceptanceCriteria: ['Cited'],
        priority: 'medium',
      },
      {
        key: 'impl',
        title: 'Implement',
        description: 'Code',
        assignedAgentId: 'ai-developer',
        dependencies: ['research'],
        acceptanceCriteria: ['Compiles'],
        priority: 'high',
      },
    ]);

    expect(ordered.map((s) => s.key)).toEqual(['research', 'impl', 'qa']);
  });

  it('throws TaskCycleError on cyclic dependencies', () => {
    const scheduler = new DagScheduler();
    expect(() =>
      scheduler.validateAcyclic([
        {
          key: 'a',
          title: 'A',
          description: 'A',
          assignedAgentId: 'ai-developer',
          dependencies: ['b'],
          acceptanceCriteria: ['ok'],
          priority: 'medium',
        },
        {
          key: 'b',
          title: 'B',
          description: 'B',
          assignedAgentId: 'ai-developer',
          dependencies: ['a'],
          acceptanceCriteria: ['ok'],
          priority: 'medium',
        },
      ]),
    ).toThrow(TaskCycleError);
  });

  it('recovers stale leased queue items after worker crash', async () => {
    const store = new SqliteTaskStore(':memory:');
    const task = await store.create({
      title: 'Background job',
      description: 'Test crash recovery',
      acceptanceCriteria: ['Done'],
    });
    await store.enqueue(task.id);

    const claimed = await store.claimNext('worker-1');
    expect(claimed?.id).toBe(task.id);
    expect(await store.claimNext('worker-2')).toBeNull();

    // Simulate future timestamp past lease threshold
    const recovered = await store.recoverStaleLeases(new Date(Date.now() + 60000).toISOString());
    expect(recovered).toBe(1);

    const reClaimed = await store.claimNext('worker-2');
    expect(reClaimed?.id).toBe(task.id);
    await store.close();
  });
});
