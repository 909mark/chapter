import { TextChunker, createCacheHash, createChunkerForMaxChars } from './chunker';
import { AudioStorage } from './storage';
import { EventPublisher } from './queue';
import { TTSProviderRegistry } from './providers/registry';

export interface JobWithRelations {
  id: string;
  userId: string;
  bookId: string;
  chapterId: string;
  providerId: string;
  voiceId: string;
  settings: unknown;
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
    textContent: string;
    startPosition: number;
  };
}

export interface NotificationRecord {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata: unknown;
  readAt: Date | null;
  createdAt: Date;
}

export interface CachedChunkRecord {
  id: string;
  contentHash: string;
  audioPath: string;
}

export interface WorkerDatabase {
  audioGenerationJob: {
    findUnique(args: {
      where: { id: string };
      include: { book: true; chapter: true };
    }): Promise<JobWithRelations | null>;
    update(args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<Record<string, unknown>>;
  };
  tTSCache: {
    findMany(args: {
      where: { contentHash: { in: string[] } };
      select: { id: true; contentHash: true; audioPath: true };
    }): Promise<CachedChunkRecord[]>;
    upsert(args: {
      where: { contentHash: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }): Promise<unknown>;
  };
  notification: {
    create(args: {
      data: {
        userId: string;
        type: string;
        title: string;
        body: string;
        metadata?: Record<string, unknown>;
      };
    }): Promise<NotificationRecord>;
  };
}

export interface ProcessResult {
  outcome: 'ignored' | 'skipped' | 'done' | 'error';
  reason?: string;
  totalChunks?: number;
  completedChunks?: number;
}

export interface TTSJobProcessorDeps {
  db: WorkerDatabase;
  storage: AudioStorage;
  providers: TTSProviderRegistry;
  publisher: EventPublisher;
  chunker?: TextChunker;
}

export class TTSJobProcessor {
  private readonly db: WorkerDatabase;
  private readonly storage: AudioStorage;
  private readonly providers: TTSProviderRegistry;
  private readonly publisher: EventPublisher;
  private readonly customChunker?: TextChunker;

  constructor(deps: TTSJobProcessorDeps) {
    this.db = deps.db;
    this.storage = deps.storage;
    this.providers = deps.providers;
    this.publisher = deps.publisher;
    this.customChunker = deps.chunker;
  }

  async processJob(jobId: string): Promise<ProcessResult> {
    const job = await this.db.audioGenerationJob.findUnique({
      where: { id: jobId },
      include: { book: true, chapter: true },
    });

    if (!job) {
      return { outcome: 'ignored', reason: 'job_not_found' };
    }

    if (job.status !== 'scheduled') {
      return { outcome: 'ignored', reason: `status_${job.status}` };
    }

    const chapterLabel = job.chapter.title?.trim() || `Chapter ${job.chapter.index + 1}`;
    const bookTitle = job.book.title || 'Untitled Book';
    const settings =
      job.settings && typeof job.settings === 'object' && !Array.isArray(job.settings)
        ? (job.settings as Record<string, unknown>)
        : {};

    // Transition to processing
    const startedAt = new Date();
    const processingJob = await this.db.audioGenerationJob.update({
      where: { id: job.id },
      data: {
        status: 'processing',
        startedAt,
        errorMessage: null,
      },
    });
    await this.safePublish(job.userId, {
      type: 'tts.job.updated',
      data: this.serializeJobEvent(processingJob, job),
    });

    try {
      const provider = this.providers.get(job.providerId);
      if (!provider) {
        throw new Error(`TTS provider "${job.providerId}" is not configured or available`);
      }

      const activeChunker = this.customChunker ?? createChunkerForMaxChars(provider.maxChunkChars);
      const chunks = activeChunker.chunk(
        job.chapter.textContent || '',
        job.chapter.startPosition || 0
      );

      if (chunks.length === 0) {
        const skippedJob = await this.db.audioGenerationJob.update({
          where: { id: job.id },
          data: {
            status: 'skipped',
            totalChunks: 0,
            completedChunks: 0,
            completedAt: new Date(),
          },
        });
        await this.safePublish(job.userId, {
          type: 'tts.job.updated',
          data: this.serializeJobEvent(skippedJob, job),
        });
        return { outcome: 'skipped', reason: 'no_speakable_text', totalChunks: 0, completedChunks: 0 };
      }

      const chunkHashes = chunks.map((c) =>
        createCacheHash(c.text, job.providerId, job.voiceId, settings)
      );

      // Check which chunks are already cached (DB record exists AND audio file present)
      const existingRecords = await this.db.tTSCache.findMany({
        where: { contentHash: { in: chunkHashes } },
        select: { id: true, contentHash: true, audioPath: true },
      });

      const cachedHashes = new Set<string>();
      for (const rec of existingRecords) {
        const fileKey = rec.audioPath.split(/[\\/]/).pop() || rec.audioPath;
        if (await this.storage.exists(fileKey)) {
          cachedHashes.add(rec.contentHash);
        }
      }

      // If 100% of chunks are already cached before generation, mark skipped
      if (cachedHashes.size === chunks.length) {
        const skippedJob = await this.db.audioGenerationJob.update({
          where: { id: job.id },
          data: {
            status: 'skipped',
            totalChunks: chunks.length,
            completedChunks: chunks.length,
            completedAt: new Date(),
          },
        });
        await this.safePublish(job.userId, {
          type: 'tts.job.updated',
          data: this.serializeJobEvent(skippedJob, job),
        });
        return {
          outcome: 'skipped',
          reason: 'already_cached',
          totalChunks: chunks.length,
          completedChunks: chunks.length,
        };
      }

      // Record totalChunks
      let completedChunks = cachedHashes.size;
      const initializedJob = await this.db.audioGenerationJob.update({
        where: { id: job.id },
        data: {
          totalChunks: chunks.length,
          completedChunks,
        },
      });
      await this.safePublish(job.userId, {
        type: 'tts.job.updated',
        data: this.serializeJobEvent(initializedJob, job),
      });

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const contentHash = chunkHashes[i];

        if (cachedHashes.has(contentHash)) {
          continue;
        }

        const synthesized = await provider.synthesize({
          text: chunk.text,
          voiceId: job.voiceId || provider.defaultVoiceId,
          settings,
        });

        const audioFormat = synthesized.format || 'wav';
        const fileKey = `${contentHash}.${audioFormat}`;
        const stored = await this.storage.save(fileKey, synthesized.audioData);

        const cacheData = {
          bookId: job.bookId,
          chapterId: job.chapterId,
          startPosition: chunk.startPosition,
          endPosition: chunk.endPosition,
          textContent: chunk.text,
          providerId: job.providerId,
          voiceId: job.voiceId,
          settings,
          audioPath: stored.path,
          audioFormat,
          audioSize: stored.size,
          audioDuration: synthesized.duration,
          wordTimestamps: synthesized.wordTimestamps ?? null,
          lastAccessed: new Date(),
        };

        await this.db.tTSCache.upsert({
          where: { contentHash },
          create: {
            contentHash,
            ...cacheData,
          },
          update: cacheData,
        });

        completedChunks += 1;
        console.log(
          `[tts-worker] Job ${job.id}: chunk ${completedChunks}/${chunks.length} done (${chunk.text.length} chars, ${synthesized.duration.toFixed(1)}s)`
        );
        const progressJob = await this.db.audioGenerationJob.update({
          where: { id: job.id },
          data: { completedChunks },
        });
        await this.safePublish(job.userId, {
          type: 'tts.job.updated',
          data: this.serializeJobEvent(progressJob, job),
        });
      }

      const doneJob = await this.db.audioGenerationJob.update({
        where: { id: job.id },
        data: {
          status: 'done',
          totalChunks: chunks.length,
          completedChunks: chunks.length,
          completedAt: new Date(),
        },
      });

      const notification = await this.db.notification.create({
        data: {
          userId: job.userId,
          type: 'tts_job_done',
          title: 'Audio Ready',
          body: `Finished generating audio for "${chapterLabel}" in ${bookTitle}.`,
          metadata: {
            bookId: job.bookId,
            chapterId: job.chapterId,
            jobId: job.id,
          },
        },
      });

      await this.safePublish(job.userId, {
        type: 'tts.job.updated',
        data: this.serializeJobEvent(doneJob, job),
      });
      await this.safePublish(job.userId, {
        type: 'notification.created',
        data: notification,
      });

      return {
        outcome: 'done',
        totalChunks: chunks.length,
        completedChunks: chunks.length,
      };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      const failedJob = await this.db.audioGenerationJob.update({
        where: { id: job.id },
        data: {
          status: 'error',
          errorMessage,
          completedAt: new Date(),
        },
      });

      const notification = await this.db.notification.create({
        data: {
          userId: job.userId,
          type: 'tts_job_error',
          title: 'Audio Generation Failed',
          body: `Failed to generate audio for "${chapterLabel}" in ${bookTitle}: ${errorMessage}`,
          metadata: {
            bookId: job.bookId,
            chapterId: job.chapterId,
            jobId: job.id,
          },
        },
      });

      await this.safePublish(job.userId, {
        type: 'tts.job.updated',
        data: this.serializeJobEvent(failedJob, job),
      });
      await this.safePublish(job.userId, {
        type: 'notification.created',
        data: notification,
      });

      return { outcome: 'error', reason: errorMessage };
    }
  }

  private serializeJobEvent(updated: Record<string, unknown>, original: JobWithRelations) {
    return {
      ...updated,
      book: {
        id: original.book.id,
        title: original.book.title,
      },
      chapter: {
        id: original.chapter.id,
        index: original.chapter.index,
        title: original.chapter.title || `Chapter ${original.chapter.index + 1}`,
      },
    };
  }

  private async safePublish(
    userId: string,
    event: { type: 'tts.job.updated' | 'notification.created'; data: unknown }
  ): Promise<void> {
    try {
      await this.publisher.publishUserEvent(userId, event);
    } catch (err: unknown) {
      console.error(
        '[tts-worker] Failed to publish event:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}
