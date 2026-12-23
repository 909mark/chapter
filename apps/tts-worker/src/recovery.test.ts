import { describe, it, expect } from 'vitest';
import { recoverPendingJobs, RecoverableJobRecord, RecoveryDatabase } from './recovery';
import { EventPublisher, TTSJobPayload, UserEvent } from './queue';

function makeRecoverableJob(
  id: string,
  status: string,
  createdAtOffsetMs: number
): RecoverableJobRecord {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + createdAtOffsetMs);
  return {
    id,
    userId: 'user-1',
    bookId: 'book-1',
    chapterId: `chap-${id}`,
    status,
    totalChunks: 10,
    completedChunks: status === 'processing' ? 3 : 0,
    errorMessage: null,
    startedAt: status === 'processing' ? createdAt : null,
    completedAt: null,
    createdAt,
    updatedAt: createdAt,
    book: { id: 'book-1', title: 'Test Book' },
    chapter: { id: `chap-${id}`, index: 0, title: `Chapter ${id}` },
  };
}

class InMemoryRecoveryDb {
  public jobs: RecoverableJobRecord[];

  constructor(initial: RecoverableJobRecord[]) {
    this.jobs = initial.map((j) => ({ ...j }));
  }

  asDb(): RecoveryDatabase {
    return {
      audioGenerationJob: {
        findMany: async ({ where, orderBy }) => {
          const statuses =
            typeof where.status === 'string' ? [where.status] : where.status.in;
          return this.jobs
            .filter((j) => statuses.includes(j.status))
            .sort((a, b) =>
              orderBy.createdAt === 'asc'
                ? a.createdAt.getTime() - b.createdAt.getTime()
                : b.createdAt.getTime() - a.createdAt.getTime()
            );
        },
        update: async ({ where, data }) => {
          const target = this.jobs.find((j) => j.id === where.id);
          if (!target) throw new Error(`Job not found: ${where.id}`);
          Object.assign(target, data);
          return { ...target };
        },
      },
    };
  }
}

describe('recoverPendingJobs', () => {
  it('resets orphaned processing jobs to scheduled and enqueues missing scheduled jobs in FIFO order without duplicates', async () => {
    const db = new InMemoryRecoveryDb([
      makeRecoverableJob('job-done', 'done', 0),
      makeRecoverableJob('job-proc', 'processing', 1000),
      makeRecoverableJob('job-sched-in-redis', 'scheduled', 2000),
      makeRecoverableJob('job-sched-missing', 'scheduled', 3000),
      makeRecoverableJob('job-error', 'error', 4000),
    ]);

    const redisList: string[] = ['job-sched-in-redis'];
    const events: Array<{ userId: string; event: UserEvent }> = [];

    const publisher: EventPublisher = {
      publishUserEvent: async (userId, event) => {
        events.push({ userId, event });
      },
      close: async () => {},
    };

    const result = await recoverPendingJobs({
      db: db.asDb(),
      queue: {
        listPendingJobIds: async () => [...redisList],
        push: async (payload: TTSJobPayload) => {
          redisList.push(payload.jobId);
        },
      },
      publisher,
    });

    expect(result).toEqual({
      resetProcessingCount: 1,
      enqueuedScheduledCount: 2,
      alreadyQueuedCount: 1,
    });

    expect(db.jobs.find((j) => j.id === 'job-proc')?.status).toBe('scheduled');
    expect(db.jobs.find((j) => j.id === 'job-proc')?.completedChunks).toBe(3);
    expect(redisList).toEqual(['job-sched-in-redis', 'job-proc', 'job-sched-missing']);
    expect(events).toHaveLength(1);
    expect(events[0].event.type).toBe('tts.job.updated');
  });
});
