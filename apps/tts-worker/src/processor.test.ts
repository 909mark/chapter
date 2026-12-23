import { describe, it, expect, beforeEach } from 'vitest';
import { TTSJobProcessor, JobWithRelations, WorkerDatabase, CachedChunkRecord } from './processor';
import { createCacheHash } from './chunker';
import { AudioStorage, StoredAudio } from './storage';
import { EventPublisher, UserEvent } from './queue';
import { TTSProviderRegistry } from './providers/registry';
import { TTSProvider, SynthesizeRequest, SynthesizeResult } from './providers/types';

class InMemoryStorage implements AudioStorage {
  public files = new Map<string, Buffer>();

  getPath(key: string): string {
    return `/mem/audio/${key}`;
  }

  async save(key: string, data: Buffer): Promise<StoredAudio> {
    this.files.set(key, data);
    return { path: this.getPath(key), size: data.length };
  }

  async exists(key: string): Promise<boolean> {
    return this.files.has(key);
  }

  async read(key: string): Promise<Buffer> {
    const buf = this.files.get(key);
    if (!buf) throw new Error('ENOENT');
    return buf;
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }
}

class SpyEventPublisher implements EventPublisher {
  public events: Array<{ userId: string; event: UserEvent }> = [];

  async publishUserEvent(userId: string, event: UserEvent): Promise<void> {
    this.events.push({ userId, event });
  }

  async close(): Promise<void> {}
}

function createMockDb(initialJob: JobWithRelations | null) {
  let job: JobWithRelations | null = initialJob ? { ...initialJob } : null;
  const cache = new Map<string, Record<string, unknown>>();
  const notifications: Array<Record<string, unknown>> = [];

  const db: WorkerDatabase = {
    audioGenerationJob: {
      async findUnique({ where }) {
        if (!job || job.id !== where.id) return null;
        return job;
      },
      async update({ data }) {
        if (!job) throw new Error('Job not found');
        job = { ...job, ...data } as JobWithRelations;
        return { ...job };
      },
    },
    tTSCache: {
      async findMany({ where }) {
        const results: CachedChunkRecord[] = [];
        for (const hash of where.contentHash.in) {
          const item = cache.get(hash);
          if (item) {
            results.push({
              id: String(item.id || hash),
              contentHash: hash,
              audioPath: String(item.audioPath),
            });
          }
        }
        return results;
      },
      async upsert({ where, create, update }) {
        const merged = { ...(cache.get(where.contentHash) || {}), ...create, ...update };
        cache.set(where.contentHash, merged);
        return merged;
      },
    },
    notification: {
      async create({ data }) {
        const rec = {
          id: `notif-${notifications.length + 1}`,
          userId: data.userId,
          type: data.type,
          title: data.title,
          body: data.body,
          metadata: data.metadata ?? null,
          readAt: null,
          createdAt: new Date(),
        };
        notifications.push(rec);
        return rec;
      },
    },
  };

  return { db, getJob: () => job, cache, notifications };
}

function makeJob(overrides: Partial<JobWithRelations> = {}): JobWithRelations {
  return {
    id: 'job-1',
    userId: 'user-1',
    bookId: 'book-1',
    chapterId: 'chap-1',
    providerId: 'mock',
    voiceId: 'mock-neutral',
    settings: { speed: 1.0 },
    status: 'scheduled',
    totalChunks: 0,
    completedChunks: 0,
    errorMessage: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    book: { id: 'book-1', title: 'Test Book' },
    chapter: {
      id: 'chap-1',
      index: 0,
      title: 'Opening Chapter',
      textContent: 'First paragraph of the chapter.\n\nSecond paragraph of the chapter.',
      startPosition: 0,
    },
    ...overrides,
  };
}

describe('TTSJobProcessor', () => {
  let storage: InMemoryStorage;
  let publisher: SpyEventPublisher;
  let providers: TTSProviderRegistry;

  beforeEach(() => {
    storage = new InMemoryStorage();
    publisher = new SpyEventPublisher();
    providers = new TTSProviderRegistry({ defaultProvider: 'mock' });
  });

  it('ignores missing or non-scheduled jobs', async () => {
    const missing = createMockDb(null);
    const proc1 = new TTSJobProcessor({ db: missing.db, storage, providers, publisher });
    expect((await proc1.processJob('job-404')).outcome).toBe('ignored');

    const cancelled = createMockDb(makeJob({ status: 'done' }));
    const proc2 = new TTSJobProcessor({ db: cancelled.db, storage, providers, publisher });
    expect((await proc2.processJob('job-1')).outcome).toBe('ignored');
    expect(publisher.events).toHaveLength(0);
  });

  it('marks job skipped when chapter has no speakable text', async () => {
    const mockDb = createMockDb(
      makeJob({
        chapter: {
          id: 'chap-1',
          index: 0,
          title: 'Blank Page',
          textContent: '   \n\n  ',
          startPosition: 0,
        },
      })
    );
    const processor = new TTSJobProcessor({ db: mockDb.db, storage, providers, publisher });

    const res = await processor.processJob('job-1');
    expect(res.outcome).toBe('skipped');
    expect(mockDb.getJob()?.status).toBe('skipped');
    expect(mockDb.notifications).toHaveLength(0);
    expect(publisher.events.map((e) => e.event.type)).toEqual([
      'tts.job.updated',
      'tts.job.updated',
    ]);
  });

  it('synthesizes chunks, writes storage & cache, marks done, and creates notification', async () => {
    const mockDb = createMockDb(makeJob());
    const processor = new TTSJobProcessor({ db: mockDb.db, storage, providers, publisher });

    const res = await processor.processJob('job-1');
    expect(res.outcome).toBe('done');
    expect(res.totalChunks).toBe(1);
    expect(res.completedChunks).toBe(1);
    expect(mockDb.getJob()?.status).toBe('done');
    expect(storage.files.size).toBe(1);
    expect(mockDb.cache.size).toBe(1);
    expect(mockDb.notifications).toHaveLength(1);
    expect(mockDb.notifications[0].type).toBe('tts_job_done');
    expect(publisher.events.some((e) => e.event.type === 'notification.created')).toBe(true);
  });

  it('marks job skipped when all chunks are already cached', async () => {
    const mockDb = createMockDb(makeJob());
    const processor = new TTSJobProcessor({ db: mockDb.db, storage, providers, publisher });

    // First run populates cache
    await processor.processJob('job-1');

    // Reset job back to scheduled and run again
    await mockDb.db.audioGenerationJob.update({
      where: { id: 'job-1' },
      data: { status: 'scheduled', completedChunks: 0 },
    });

    const res2 = await processor.processJob('job-1');
    expect(res2.outcome).toBe('skipped');
    expect(res2.reason).toBe('already_cached');
    expect(mockDb.getJob()?.status).toBe('skipped');
  });

  it('marks job error and creates error notification when provider fails', async () => {
    const failingProvider: TTSProvider = {
      id: 'broken',
      displayName: 'Broken',
      defaultVoiceId: 'v1',
      healthCheck: async () => false,
      synthesize: async (_req: SynthesizeRequest): Promise<SynthesizeResult> => {
        throw new Error('Upstream TTS 503');
      },
    };
    providers.register(failingProvider);

    const mockDb = createMockDb(makeJob({ providerId: 'broken' }));
    const processor = new TTSJobProcessor({ db: mockDb.db, storage, providers, publisher });

    const res = await processor.processJob('job-1');
    expect(res.outcome).toBe('error');
    expect(mockDb.getJob()?.status).toBe('error');
    expect(mockDb.getJob()?.errorMessage).toContain('Upstream TTS 503');
    expect(mockDb.notifications).toHaveLength(1);
    expect(mockDb.notifications[0].type).toBe('tts_job_error');
    expect(publisher.events.some((e) => e.event.type === 'notification.created')).toBe(true);
  });

  it('respects provider maxChunkChars and emits incremental completedChunks progress', async () => {
    const chunkSizes: number[] = [];
    const smallChunkProvider: TTSProvider = {
      id: 'cpu-http',
      displayName: 'CPU HTTP',
      defaultVoiceId: 'v1',
      maxChunkChars: 120,
      healthCheck: async () => true,
      synthesize: async (req: SynthesizeRequest): Promise<SynthesizeResult> => {
        chunkSizes.push(req.text.length);
        return {
          audioData: Buffer.from('RIFF' + '\x00'.repeat(60)),
          format: 'wav',
          sampleRate: 24000,
          duration: 1.5,
        };
      },
    };
    providers.register(smallChunkProvider);

    const longText = [
      'First sentence is moderately long so it takes up space in the chapter.',
      'Second sentence continues the story with more words and detail.',
      'Third sentence adds even more text to force multiple small chunks.',
      'Fourth sentence wraps up the paragraph cleanly.',
    ].join(' ');

    const mockDb = createMockDb(
      makeJob({
        providerId: 'cpu-http',
        chapter: {
          id: 'chap-1',
          index: 0,
          title: 'Chunked Chapter',
          textContent: longText,
          startPosition: 0,
        },
      })
    );
    const processor = new TTSJobProcessor({ db: mockDb.db, storage, providers, publisher });

    const res = await processor.processJob('job-1');
    expect(res.outcome).toBe('done');
    expect(res.totalChunks).toBeGreaterThan(1);
    expect(res.completedChunks).toBe(res.totalChunks);
    expect(chunkSizes.every((len) => len <= 140)).toBe(true);

    const jobUpdates = publisher.events
      .filter((e) => e.event.type === 'tts.job.updated')
      .map((e) => (e.event.data as { completedChunks?: number }).completedChunks);
    expect(jobUpdates).toContain(1);
    expect(jobUpdates).toContain(res.totalChunks);
  });

  it('produces canonicalized deterministic cache hashes independent of key order', () => {
    const h1 = createCacheHash('Hello world', 'mock', 'mock-neutral', {
      b: 2,
      a: 1,
      unused: undefined,
    });
    const h2 = createCacheHash('Hello world', 'mock', 'mock-neutral', {
      a: 1,
      b: 2,
    });
    const h3 = createCacheHash('Hello world', 'openai', 'mock-neutral', {
      a: 1,
      b: 2,
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});
