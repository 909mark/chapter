import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { AudioJobStatus, TTSSettings } from '@chapter/types';
import { prisma } from '../../core/database';
import { publishUserEvent } from '../../core/redis';
import { audioStorage } from '../../core/audio-storage';
import { audioCacheService } from './audio-cache.service';
import { canonicalizeJson, createCacheHash, createChunkerForMaxChars } from './chunker';
import { audioJobQueue } from './job-queue';
import { ttsProviderRegistry } from './providers/registry';
import { getAudioContentType } from './providers/types';

interface CachedPreviewEntry {
  audioData: Buffer;
  format: string;
  duration: number;
  providerId: string;
}

const DEFAULT_PREVIEW_TEXT = 'Hello, this is a preview of my voice.';
const MAX_MEMORY_PREVIEW_ENTRIES = 50;
const previewMemoryCache = new Map<string, CachedPreviewEntry>();
const previewInFlight = new Map<string, Promise<CachedPreviewEntry>>();

function rememberPreviewInMemory(key: string, entry: CachedPreviewEntry): void {
  if (previewMemoryCache.has(key)) {
    previewMemoryCache.delete(key);
  } else if (previewMemoryCache.size >= MAX_MEMORY_PREVIEW_ENTRIES) {
    const oldestKey = previewMemoryCache.keys().next().value;
    if (oldestKey) {
      previewMemoryCache.delete(oldestKey);
    }
  }
  previewMemoryCache.set(key, entry);
}

async function readPreviewFromDisk(cacheHash: string): Promise<CachedPreviewEntry | null> {
  try {
    const metaKey = `previews/${cacheHash}.json`;
    if (!(await audioStorage.exists(metaKey))) {
      return null;
    }
    const metaRaw = await audioStorage.read(metaKey);
    const meta = JSON.parse(metaRaw.toString('utf-8')) as {
      format: string;
      duration: number;
      providerId: string;
    };
    const audioKey = `previews/${cacheHash}.${meta.format || 'wav'}`;
    if (!(await audioStorage.exists(audioKey))) {
      return null;
    }
    const audioData = await audioStorage.read(audioKey);
    return {
      audioData,
      format: meta.format || 'wav',
      duration: Number(meta.duration) || 0,
      providerId: meta.providerId || 'http',
    };
  } catch {
    return null;
  }
}

async function writePreviewToDisk(cacheHash: string, entry: CachedPreviewEntry): Promise<void> {
  try {
    const audioKey = `previews/${cacheHash}.${entry.format}`;
    const metaKey = `previews/${cacheHash}.json`;
    await audioStorage.save(audioKey, entry.audioData);
    await audioStorage.save(
      metaKey,
      Buffer.from(
        JSON.stringify({
          format: entry.format,
          duration: entry.duration,
          providerId: entry.providerId,
        }),
        'utf-8'
      )
    );
  } catch (err) {
    console.warn(
      '⚠️  Failed to persist TTS preview cache to disk:',
      err instanceof Error ? err.message : String(err)
    );
  }
}

const generateChapterSchema = z.object({
  providerId: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  settings: z.record(z.unknown()).optional(),
});

const createJobsSchema = z.object({
  bookId: z.string().min(1),
  chapterIds: z.array(z.string().min(1)).min(1),
  providerId: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  settings: z.record(z.unknown()).optional(),
});

const previewSchema = z.object({
  providerId: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  text: z.string().min(1).max(1000).optional(),
  settings: z.record(z.unknown()).optional(),
  speed: z.number().min(0.25).max(4.0).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

const VALID_JOB_STATUSES: AudioJobStatus[] = [
  'scheduled',
  'processing',
  'done',
  'error',
  'skipped',
];

function canonicalSettingsString(settings: unknown): string {
  return JSON.stringify(canonicalizeJson(settings ?? {}));
}

export const ttsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (request, reply) => {
    const publicPaths = ['/audio/', '/health', '/voices', '/providers', '/preview'];
    const routeUrl = request.routeOptions.url || '';
    const isPublic = publicPaths.some(
      (p) => routeUrl.includes(p) || request.url.includes(p)
    );

    if (isPublic) {
      return;
    }

    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/providers', async (_request, reply) => {
    try {
      const info = await ttsProviderRegistry.getProvidersInfo();
      return reply.send(info);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch TTS providers';
      return reply.code(500).send({ error: message });
    }
  });

  app.get<{ Querystring: { providerId?: string } }>('/voices', async (request, reply) => {
    try {
      const requestedId = request.query.providerId;
      if (requestedId && !ttsProviderRegistry.hasProvider(requestedId)) {
        return reply.code(404).send({ error: `Unknown TTS provider: ${requestedId}` });
      }
      const provider = ttsProviderRegistry.getProvider(requestedId);
      const voices = await provider.listVoices();
      return reply.send({ voices, providerId: provider.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch voices';
      return reply.code(500).send({ error: message });
    }
  });

  app.get('/health', async (_request, reply) => {
    try {
      const health = await ttsProviderRegistry.getHealth();
      return reply.send(health);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to check TTS health';
      return reply.code(500).send({ healthy: false, providers: [], error: message });
    }
  });

  app.post('/preview', async (request, reply) => {
    try {
      const body = previewSchema.parse(request.body ?? {});
      if (body.providerId && !ttsProviderRegistry.hasProvider(body.providerId)) {
        return reply.code(400).send({ error: `Unknown TTS provider: ${body.providerId}` });
      }

      const { provider, voiceId } = ttsProviderRegistry.resolveProviderAndVoice(
        body.providerId,
        body.voiceId
      );

      const mergedSettings: TTSSettings = {
        ...(body.speed !== undefined ? { speed: body.speed } : {}),
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.settings ?? {}),
      };

      const sampleText = body.text || DEFAULT_PREVIEW_TEXT;
      const cacheHash = createCacheHash(sampleText, provider.id, voiceId, mergedSettings);

      let cached = previewMemoryCache.get(cacheHash) ?? null;
      let cacheStatus: 'HIT' | 'MISS' = 'HIT';

      if (!cached) {
        cached = await readPreviewFromDisk(cacheHash);
        if (cached) {
          rememberPreviewInMemory(cacheHash, cached);
        }
      }

      if (!cached) {
        cacheStatus = 'MISS';
        let pending = previewInFlight.get(cacheHash);
        if (!pending) {
          pending = provider
            .synthesize({
              text: sampleText,
              voiceId,
              settings: mergedSettings,
            })
            .then(async (result) => {
              const entry: CachedPreviewEntry = {
                audioData: result.audioData,
                format: result.format,
                duration: result.duration,
                providerId: provider.id,
              };
              rememberPreviewInMemory(cacheHash, entry);
              await writePreviewToDisk(cacheHash, entry);
              return entry;
            })
            .finally(() => {
              previewInFlight.delete(cacheHash);
            });
          previewInFlight.set(cacheHash, pending);
        }
        cached = await pending;
      }

      const contentType = getAudioContentType(cached.format);

      return reply
        .header('Content-Type', contentType)
        .header('Content-Length', cached.audioData.length)
        .header('X-Audio-Duration', cached.duration.toString())
        .header('X-TTS-Provider', cached.providerId)
        .header('X-Preview-Cache', cacheStatus)
        .send(cached.audioData);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid input', details: error.errors });
      }
      const message = error instanceof Error ? error.message : 'Failed to generate preview';
      return reply.code(500).send({ error: message });
    }
  });

  app.get<{ Params: { bookId: string } }>('/books/:bookId/status', async (request, reply) => {
    try {
      const { bookId } = request.params;
      const userId = (request.user as any).userId as string;

      const userBook = await prisma.userBook.findUnique({
        where: { userId_bookId: { userId, bookId } },
      });

      if (!userBook) {
        return reply.code(403).send({ error: 'Access denied' });
      }

      const [chapters, cacheCounts, activeJobs] = await Promise.all([
        prisma.chapter.findMany({
          where: { bookId },
          orderBy: { index: 'asc' },
          select: {
            id: true,
            index: true,
            title: true,
            wordCount: true,
          },
        }),
        prisma.tTSCache.groupBy({
          by: ['chapterId'],
          where: { bookId, chapterId: { not: null } },
          _count: { id: true },
        }),
        prisma.audioGenerationJob.findMany({
          where: {
            userId,
            bookId,
            status: { in: ['scheduled', 'processing'] },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            chapterId: true,
            status: true,
          },
        }),
      ]);

      const countByChapter = new Map<string, number>();
      for (const row of cacheCounts) {
        if (row.chapterId) {
          countByChapter.set(row.chapterId, row._count.id);
        }
      }

      const activeJobByChapter = new Map<string, AudioJobStatus>();
      for (const job of activeJobs) {
        if (!activeJobByChapter.has(job.chapterId)) {
          activeJobByChapter.set(job.chapterId, job.status as AudioJobStatus);
        }
      }

      let chaptersWithAudio = 0;
      const chapterStatuses = chapters.map((chapter) => {
        const chunkCount = countByChapter.get(chapter.id) ?? 0;
        const hasAudio = chunkCount > 0;
        if (hasAudio) chaptersWithAudio += 1;

        return {
          chapterId: chapter.id,
          chapterNumber: chapter.index + 1,
          title: chapter.title,
          wordCount: chapter.wordCount,
          hasAudio,
          chunkCount,
          activeJobStatus: activeJobByChapter.get(chapter.id) ?? null,
        };
      });

      return reply.send({
        bookId,
        hasAudio: chaptersWithAudio > 0,
        totalChapters: chapters.length,
        chaptersWithAudio,
        chapters: chapterStatuses,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch book audio status';
      return reply.code(500).send({ error: message });
    }
  });

  app.post('/jobs', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const body = createJobsSchema.parse(request.body ?? {});

      const userBook = await prisma.userBook.findUnique({
        where: { userId_bookId: { userId, bookId: body.bookId } },
      });

      if (!userBook) {
        return reply.code(403).send({ error: 'Access denied' });
      }

      if (body.providerId && !ttsProviderRegistry.hasProvider(body.providerId)) {
        return reply.code(400).send({ error: `Unknown TTS provider: ${body.providerId}` });
      }

      // Resolve provider/voice/settings falling back to user's saved preferences
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { ttsProviderId: true, ttsVoiceId: true, ttsSettings: true },
      });

      const resolved = ttsProviderRegistry.resolveProviderAndVoice(
        body.providerId ?? user?.ttsProviderId ?? undefined,
        body.voiceId ?? user?.ttsVoiceId ?? undefined
      );

      const settings: TTSSettings =
        body.settings ?? ((user?.ttsSettings as unknown as TTSSettings | null) ?? {});
      const targetSettingsKey = canonicalSettingsString(settings);

      const uniqueChapterIds = Array.from(new Set(body.chapterIds));
      const chapters = await prisma.chapter.findMany({
        where: {
          bookId: body.bookId,
          id: { in: uniqueChapterIds },
        },
        orderBy: { index: 'asc' },
      });

      if (chapters.length === 0) {
        return reply.code(404).send({ error: 'No matching chapters found for this book' });
      }

      // Load existing active jobs for deduplication
      const existingActiveJobs = await prisma.audioGenerationJob.findMany({
        where: {
          userId,
          bookId: body.bookId,
          chapterId: { in: chapters.map((c) => c.id) },
          providerId: resolved.providerId,
          voiceId: resolved.voiceId,
          status: { in: ['scheduled', 'processing'] },
        },
        include: {
          book: { select: { id: true, title: true, author: true } },
          chapter: { select: { id: true, index: true, title: true } },
        },
      });

      const createdOrExistingJobs: unknown[] = [];
      const activeChunker = createChunkerForMaxChars(resolved.provider.capabilities.maxChunkChars);

      for (const chapter of chapters) {
        const chunks = activeChunker.chunk(chapter.textContent || '', chapter.startPosition);

        // Empty chapter -> mark skipped immediately
        if (chunks.length === 0) {
          const skippedJob = await prisma.audioGenerationJob.create({
            data: {
              userId,
              bookId: body.bookId,
              chapterId: chapter.id,
              providerId: resolved.providerId,
              voiceId: resolved.voiceId,
              settings: settings as any,
              status: 'skipped',
              totalChunks: 0,
              completedChunks: 0,
              completedAt: new Date(),
            },
            include: {
              book: { select: { id: true, title: true, author: true } },
              chapter: { select: { id: true, index: true, title: true } },
            },
          });
          createdOrExistingJobs.push(skippedJob);
          await publishUserEvent(userId, 'tts.job.updated', skippedJob);
          continue;
        }

        // Check if all chunks are already cached for this provider+voice+settings
        const hashes = chunks.map((chunk) =>
          createCacheHash(chunk.text, resolved.providerId, resolved.voiceId, settings)
        );
        const cachedRows = await prisma.tTSCache.findMany({
          where: { contentHash: { in: hashes } },
          select: { contentHash: true },
        });
        const cachedCount = cachedRows.length;

        if (cachedCount >= hashes.length) {
          const skippedJob = await prisma.audioGenerationJob.create({
            data: {
              userId,
              bookId: body.bookId,
              chapterId: chapter.id,
              providerId: resolved.providerId,
              voiceId: resolved.voiceId,
              settings: settings as any,
              status: 'skipped',
              totalChunks: chunks.length,
              completedChunks: chunks.length,
              completedAt: new Date(),
            },
            include: {
              book: { select: { id: true, title: true, author: true } },
              chapter: { select: { id: true, index: true, title: true } },
            },
          });
          createdOrExistingJobs.push(skippedJob);
          await publishUserEvent(userId, 'tts.job.updated', skippedJob);
          continue;
        }

        // Deduplicate active job for same user+chapter+provider+voice+settings
        const duplicate = existingActiveJobs.find(
          (j) =>
            j.chapterId === chapter.id &&
            canonicalSettingsString(j.settings) === targetSettingsKey
        );

        if (duplicate) {
          createdOrExistingJobs.push(duplicate);
          continue;
        }

        const job = await prisma.audioGenerationJob.create({
          data: {
            userId,
            bookId: body.bookId,
            chapterId: chapter.id,
            providerId: resolved.providerId,
            voiceId: resolved.voiceId,
            settings: settings as any,
            status: 'scheduled',
            totalChunks: chunks.length,
            completedChunks: cachedCount,
          },
          include: {
            book: { select: { id: true, title: true, author: true } },
            chapter: { select: { id: true, index: true, title: true } },
          },
        });

        try {
          await audioJobQueue.enqueue({ jobId: job.id });
          createdOrExistingJobs.push(job);
          await publishUserEvent(userId, 'tts.job.updated', job);
        } catch (queueError) {
          const failedJob = await prisma.audioGenerationJob.update({
            where: { id: job.id },
            data: {
              status: 'error',
              errorMessage: `Failed to enqueue job: ${queueError instanceof Error ? queueError.message : 'Queue unavailable'}`,
              completedAt: new Date(),
            },
            include: {
              book: { select: { id: true, title: true, author: true } },
              chapter: { select: { id: true, index: true, title: true } },
            },
          });
          createdOrExistingJobs.push(failedJob);
        }
      }

      return reply.code(202).send({ jobs: createdOrExistingJobs });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid input', details: error.errors });
      }
      const message = error instanceof Error ? error.message : 'Failed to create audio jobs';
      return reply.code(500).send({ error: message });
    }
  });

  app.get<{ Querystring: { bookId?: string; chapterId?: string; status?: string } }>(
    '/jobs',
    async (request, reply) => {
      try {
        const userId = (request.user as any).userId as string;
        const { bookId, chapterId, status } = request.query;

        if (status && !VALID_JOB_STATUSES.includes(status as AudioJobStatus)) {
          return reply.code(400).send({ error: `Invalid job status: ${status}` });
        }

        const jobs = await prisma.audioGenerationJob.findMany({
          where: {
            userId,
            ...(bookId ? { bookId } : {}),
            ...(chapterId ? { chapterId } : {}),
            ...(status ? { status } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: 200,
          include: {
            book: { select: { id: true, title: true, author: true } },
            chapter: { select: { id: true, index: true, title: true } },
          },
        });

        return reply.send({ jobs });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to fetch audio jobs';
        return reply.code(500).send({ error: message });
      }
    }
  );

  app.get<{ Params: { jobId: string } }>('/jobs/:jobId', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const { jobId } = request.params;

      const job = await prisma.audioGenerationJob.findFirst({
        where: { id: jobId, userId },
        include: {
          book: { select: { id: true, title: true, author: true } },
          chapter: { select: { id: true, index: true, title: true } },
        },
      });

      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }

      return reply.send({ job });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch audio job';
      return reply.code(500).send({ error: message });
    }
  });

  app.delete<{ Params: { jobId: string } }>('/jobs/:jobId', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const { jobId } = request.params;

      const job = await prisma.audioGenerationJob.findFirst({
        where: { id: jobId, userId },
      });

      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }

      if (job.status !== 'scheduled') {
        return reply.code(409).send({
          error: `Cannot cancel job in '${job.status}' state; only 'scheduled' jobs can be cancelled`,
        });
      }

      await prisma.audioGenerationJob.delete({
        where: { id: job.id },
      });

      await publishUserEvent(userId, 'tts.job.updated', {
        ...job,
        status: 'skipped',
        cancelled: true,
      });

      return reply.send({ cancelled: true, jobId: job.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to cancel audio job';
      return reply.code(500).send({ error: message });
    }
  });

  app.get('/cache/stats', async (_request, reply) => {
    try {
      const stats = await audioCacheService.getCacheStats();
      return reply.send(stats);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch cache stats';
      return reply.code(500).send({ error: message });
    }
  });

  app.post<{ Params: { bookId: string; chapterId: string } }>(
    '/generate/:bookId/:chapterId',
    async (request, reply) => {
      try {
        const { bookId, chapterId } = request.params;
        const userId = (request.user as any).userId as string;

        const body = generateChapterSchema.parse(request.body ?? {});

        const userBook = await prisma.userBook.findUnique({
          where: {
            userId_bookId: { userId, bookId },
          },
        });

        if (!userBook) {
          return reply.code(403).send({ error: 'Access denied' });
        }

        const chapter = await prisma.chapter.findUnique({
          where: { id: chapterId },
          include: { book: true },
        });

        if (!chapter || chapter.bookId !== bookId) {
          return reply.code(404).send({ error: 'Chapter not found' });
        }

        const resolved = ttsProviderRegistry.resolveProviderAndVoice(
          body.providerId,
          body.voiceId
        );
        const activeChunker = createChunkerForMaxChars(resolved.provider.capabilities.maxChunkChars);
        const chunks = activeChunker.chunk(chapter.textContent, chapter.startPosition);

        const audioChunks = await audioCacheService.generateChapterAudio(
          bookId,
          chapterId,
          chunks,
          resolved.voiceId,
          body.settings,
          resolved.providerId
        );

        return reply.send({
          chapterId,
          chapterTitle: chapter.title,
          providerId: resolved.providerId,
          chunks: audioChunks.map((chunk, index) => ({
            id: chunk.id,
            index,
            duration: chunk.audioDuration,
            size: chunk.audioSize,
            audioFormat: chunk.audioFormat,
            providerId: chunk.providerId,
          })),
          totalDuration: audioChunks.reduce((sum, chunk) => sum + chunk.audioDuration, 0),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.code(400).send({ error: 'Invalid input', details: error.errors });
        }

        const message = error instanceof Error ? error.message : 'Failed to generate audio';
        return reply.code(500).send({ error: message });
      }
    }
  );

  app.get<{ Params: { chunkId: string } }>('/audio/:chunkId', async (request, reply) => {
    try {
      const { chunkId } = request.params;

      const cached = await prisma.tTSCache.findUnique({
        where: { id: chunkId },
      });

      if (!cached) {
        return reply.code(404).send({ error: 'Audio not found' });
      }

      const audioBuffer = await audioCacheService.streamAudio(chunkId);
      const contentType = getAudioContentType(cached.audioFormat);

      const range = request.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : audioBuffer.length - 1;
        const chunkSize = end - start + 1;

        return reply
          .code(206)
          .header('Content-Range', `bytes ${start}-${end}/${audioBuffer.length}`)
          .header('Accept-Ranges', 'bytes')
          .header('Content-Length', chunkSize)
          .header('Content-Type', contentType)
          .header('Access-Control-Allow-Origin', '*')
          .header('Access-Control-Allow-Methods', 'GET, OPTIONS')
          .header('Access-Control-Allow-Headers', 'Range')
          .send(audioBuffer.slice(start, end + 1));
      }

      return reply
        .header('Content-Type', contentType)
        .header('Content-Length', audioBuffer.length)
        .header('X-Audio-Duration', cached.audioDuration.toString())
        .header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        .send(audioBuffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to stream audio';
      return reply.code(500).send({ error: message });
    }
  });

  app.post<{ Params: { bookId: string; chapterId: string; chunkIndex: string } }>(
    '/chapters/:bookId/:chapterId/chunk/:chunkIndex',
    async (request, reply) => {
      try {
        const { bookId, chapterId, chunkIndex } = request.params;
        const userId = (request.user as any).userId as string;
        const index = parseInt(chunkIndex, 10);

        if (isNaN(index) || index < 0) {
          return reply.code(400).send({ error: 'Invalid chunk index' });
        }

        const body = generateChapterSchema.parse(request.body ?? {});

        const userBook = await prisma.userBook.findUnique({
          where: { userId_bookId: { userId, bookId } },
        });

        if (!userBook) {
          return reply.code(403).send({ error: 'Access denied' });
        }

        const chapter = await prisma.chapter.findUnique({
          where: { id: chapterId },
        });

        if (!chapter || chapter.bookId !== bookId) {
          return reply.code(404).send({ error: 'Chapter not found' });
        }

        const resolved = ttsProviderRegistry.resolveProviderAndVoice(
          body.providerId,
          body.voiceId
        );

        const activeChunker = createChunkerForMaxChars(resolved.provider.capabilities.maxChunkChars);
        const chunks = activeChunker.chunk(chapter.textContent, chapter.startPosition);

        if (index >= chunks.length) {
          return reply.code(404).send({ error: 'Chunk index out of range' });
        }

        const audio = await audioCacheService.generateChunkOnDemand(
          bookId,
          chapterId,
          chunks[index],
          resolved.voiceId,
          body.settings,
          resolved.providerId
        );

        return reply.send({
          id: audio.id,
          index,
          duration: audio.audioDuration,
          size: audio.audioSize,
          audioFormat: audio.audioFormat,
          providerId: audio.providerId,
          wordTimestamps: audio.wordTimestamps,
          startPosition: chunks[index].startPosition,
          endPosition: chunks[index].endPosition,
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.code(400).send({ error: 'Invalid input', details: error.errors });
        }
        const message = error instanceof Error ? error.message : 'Failed to generate chunk';
        return reply.code(500).send({ error: message });
      }
    }
  );

  app.get<{ Params: { bookId: string; chapterId: string } }>(
    '/chapters/:bookId/:chapterId',
    async (request, reply) => {
      try {
        const { bookId, chapterId } = request.params;
        const userId = (request.user as any).userId as string;

        const userBook = await prisma.userBook.findUnique({
          where: {
            userId_bookId: { userId, bookId },
          },
        });

        if (!userBook) {
          return reply.code(403).send({ error: 'Access denied' });
        }

        const chunks = await prisma.tTSCache.findMany({
          where: {
            bookId,
            chapterId,
          },
          orderBy: {
            startPosition: 'asc',
          },
          select: {
            id: true,
            startPosition: true,
            endPosition: true,
            audioDuration: true,
            audioSize: true,
            audioFormat: true,
            providerId: true,
            voiceId: true,
            settings: true,
            textContent: true,
            wordTimestamps: true,
          },
        });

        return reply.send(chunks);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to fetch chunks';
        return reply.code(500).send({ error: message });
      }
    }
  );

  app.delete('/cache', async (_request, reply) => {
    try {
      await audioCacheService.clearCache();
      return reply.send({ success: true, message: 'Audio cache cleared' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to clear cache';
      return reply.code(500).send({ error: message });
    }
  });
};
