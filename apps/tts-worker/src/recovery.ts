import { EventPublisher, JobQueue } from './queue';

export interface RecoverableJobRecord {
  id: string;
  userId: string;
  bookId: string;
  chapterId: string;
  status: string;
  totalChunks: number;
  completedChunks: number;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  book: {
    id: string;
    title: string;
  };
  chapter: {
    id: string;
    index: number;
    title: string | null;
  };
}

export interface RecoveryDatabase {
  audioGenerationJob: {
    findMany(args: {
      where: { status: string | { in: string[] } };
      orderBy: { createdAt: 'asc' | 'desc' };
      include: { book: true; chapter: true };
    }): Promise<RecoverableJobRecord[]>;
    update(args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<Record<string, unknown>>;
  };
}

export interface RecoveryResult {
  resetProcessingCount: number;
  enqueuedScheduledCount: number;
  alreadyQueuedCount: number;
}

/**
 * Recover orphaned processing jobs and unqueued scheduled jobs on worker startup.
 *
 * 1. Any job left in `processing` (from a prior worker restart/crash) is reset to
 *    `scheduled` so `TTSJobProcessor` will resume it (skipping already-cached chunks).
 * 2. All `scheduled` jobs in DB (in FIFO `createdAt` order) that are missing from
 *    the Redis queue are pushed without duplicating existing queue entries.
 */
export async function recoverPendingJobs(deps: {
  db: RecoveryDatabase;
  queue: Pick<JobQueue, 'listPendingJobIds' | 'push'>;
  publisher?: EventPublisher;
}): Promise<RecoveryResult> {
  const { db, queue, publisher } = deps;

  const orphanedProcessing = await db.audioGenerationJob.findMany({
    where: { status: 'processing' },
    orderBy: { createdAt: 'asc' },
    include: { book: true, chapter: true },
  });

  let resetProcessingCount = 0;
  for (const job of orphanedProcessing) {
    const updated = await db.audioGenerationJob.update({
      where: { id: job.id },
      data: {
        status: 'scheduled',
        errorMessage: null,
      },
    });
    resetProcessingCount += 1;

    if (publisher) {
      try {
        await publisher.publishUserEvent(job.userId, {
          type: 'tts.job.updated',
          data: {
            ...updated,
            book: { id: job.book.id, title: job.book.title },
            chapter: {
              id: job.chapter.id,
              index: job.chapter.index,
              title: job.chapter.title || `Chapter ${job.chapter.index + 1}`,
            },
          },
        });
      } catch (err: unknown) {
        console.error(
          '[tts-worker] Failed to publish recovery event:',
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  const scheduledJobs = await db.audioGenerationJob.findMany({
    where: { status: 'scheduled' },
    orderBy: { createdAt: 'asc' },
    include: { book: true, chapter: true },
  });

  const existingIds = new Set(await queue.listPendingJobIds());
  let enqueuedScheduledCount = 0;
  let alreadyQueuedCount = 0;

  for (const job of scheduledJobs) {
    if (existingIds.has(job.id)) {
      alreadyQueuedCount += 1;
      continue;
    }
    await queue.push({ jobId: job.id });
    existingIds.add(job.id);
    enqueuedScheduledCount += 1;
  }

  return {
    resetProcessingCount,
    enqueuedScheduledCount,
    alreadyQueuedCount,
  };
}
