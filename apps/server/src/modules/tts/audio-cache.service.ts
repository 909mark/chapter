import { prisma } from '../../core/database';
import { config } from '../../core/config';
import { audioStorage, type AudioStorage } from '../../core/audio-storage';
import { ttsProviderRegistry, type TTSProviderRegistry } from './providers/registry';
import { createCacheHash, TextChunk } from './chunker';
import type { TTSSettings, WordTimestamp } from '@chapter/types';

export interface GenerateAudioOptions {
  text: string;
  providerId?: string;
  voiceId: string;
  settings?: TTSSettings;
  bookId: string;
  chapterId?: string;
  startPosition: number;
  endPosition: number;
}

export interface CachedAudio {
  id: string;
  providerId: string;
  audioPath: string;
  audioFormat: string;
  audioDuration: number;
  audioSize: number;
  wordTimestamps?: WordTimestamp[];
}

export class AudioCacheService {
  private readonly maxCacheSize: number;
  private readonly storage: AudioStorage;
  private readonly registry: TTSProviderRegistry;

  constructor(
    storage: AudioStorage = audioStorage,
    registry: TTSProviderRegistry = ttsProviderRegistry
  ) {
    this.storage = storage;
    this.registry = registry;
    this.maxCacheSize = config.storage.audioCacheMaxSize;
  }

  async getOrGenerateAudio(options: GenerateAudioOptions): Promise<CachedAudio> {
    const resolved = this.registry.resolveProviderAndVoice(options.providerId, options.voiceId);
    const contentHash = createCacheHash(
      options.text,
      resolved.providerId,
      resolved.voiceId,
      options.settings
    );

    const cached = await this.getCachedAudio(contentHash);
    if (cached) {
      await this.updateAccessTime(cached.id);
      return cached;
    }

    return await this.generateAndCache(
      { ...options, providerId: resolved.providerId, voiceId: resolved.voiceId },
      contentHash
    );
  }

  private async getCachedAudio(contentHash: string): Promise<CachedAudio | null> {
    const cached = await prisma.tTSCache.findUnique({
      where: { contentHash },
    });

    if (!cached) {
      return null;
    }

    return {
      id: cached.id,
      providerId: cached.providerId,
      audioPath: cached.audioPath,
      audioFormat: cached.audioFormat,
      audioDuration: cached.audioDuration,
      audioSize: cached.audioSize,
      wordTimestamps: (cached.wordTimestamps as unknown as WordTimestamp[] | null) ?? undefined,
    };
  }

  private async generateAndCache(
    options: GenerateAudioOptions & { providerId: string },
    contentHash: string
  ): Promise<CachedAudio> {
    const provider = this.registry.getProvider(options.providerId);
    const ttsResult = await provider.synthesize({
      text: options.text,
      voiceId: options.voiceId,
      settings: options.settings,
    });

    const audioFileName = `${contentHash}.${ttsResult.format}`;
    const audioPath = await this.storage.save(audioFileName, ttsResult.audioData);
    const audioSize = ttsResult.audioData.length;

    const cached = await prisma.tTSCache.upsert({
      where: { contentHash },
      update: {
        providerId: options.providerId,
        voiceId: options.voiceId,
        settings: (options.settings ?? {}) as any,
        audioPath,
        audioFormat: ttsResult.format,
        audioSize,
        audioDuration: ttsResult.duration,
        wordTimestamps: (ttsResult.wordTimestamps ?? undefined) as any,
        accessCount: { increment: 1 },
        lastAccessed: new Date(),
      },
      create: {
        contentHash,
        bookId: options.bookId,
        chapterId: options.chapterId,
        startPosition: options.startPosition,
        endPosition: options.endPosition,
        textContent: options.text,
        providerId: options.providerId,
        voiceId: options.voiceId,
        settings: (options.settings ?? {}) as any,
        audioPath,
        audioFormat: ttsResult.format,
        audioSize,
        audioDuration: ttsResult.duration,
        wordTimestamps: (ttsResult.wordTimestamps ?? undefined) as any,
        accessCount: 1,
        lastAccessed: new Date(),
      },
    });

    await this.evictIfNeeded();

    return {
      id: cached.id,
      providerId: cached.providerId,
      audioPath: cached.audioPath,
      audioFormat: cached.audioFormat,
      audioDuration: cached.audioDuration,
      audioSize: cached.audioSize,
      wordTimestamps: ttsResult.wordTimestamps,
    };
  }

  private async updateAccessTime(cacheId: string): Promise<void> {
    await prisma.tTSCache.update({
      where: { id: cacheId },
      data: {
        accessCount: { increment: 1 },
        lastAccessed: new Date(),
      },
    });
  }

  async getCacheSize(): Promise<number> {
    const result = await prisma.tTSCache.aggregate({
      _sum: {
        audioSize: true,
      },
    });

    return result._sum.audioSize || 0;
  }

  private async evictIfNeeded(): Promise<void> {
    const currentSize = await this.getCacheSize();

    if (currentSize <= this.maxCacheSize) {
      return;
    }

    const sizeToFree = currentSize - this.maxCacheSize;

    const entriesToEvict = await prisma.tTSCache.findMany({
      orderBy: {
        lastAccessed: 'asc',
      },
      take: 100,
    });

    let freedSize = 0;

    for (const entry of entriesToEvict) {
      if (freedSize >= sizeToFree) {
        break;
      }

      try {
        await this.storage.delete(entry.audioPath);
        await prisma.tTSCache.delete({
          where: { id: entry.id },
        });

        freedSize += entry.audioSize;
      } catch (error) {
        console.error('Failed to evict cache entry:', error);
      }
    }

    console.log(`Evicted ${freedSize} bytes from TTS cache`);
  }

  async streamAudio(cacheId: string): Promise<Buffer> {
    const cached = await prisma.tTSCache.findUnique({
      where: { id: cacheId },
    });

    if (!cached) {
      throw new Error('Audio not found in cache');
    }

    await this.updateAccessTime(cacheId);

    return await this.storage.read(cached.audioPath);
  }

  async generateChapterAudio(
    bookId: string,
    chapterId: string,
    chunks: TextChunk[],
    voiceId: string,
    settings?: TTSSettings,
    providerId?: string
  ): Promise<CachedAudio[]> {
    const results: CachedAudio[] = [];

    if (chunks.length === 0) {
      return results;
    }

    const INITIAL_CHUNKS = Math.min(3, chunks.length);

    for (let i = 0; i < INITIAL_CHUNKS; i++) {
      try {
        const audio = await this.getOrGenerateAudio({
          text: chunks[i].text,
          providerId,
          voiceId,
          settings,
          bookId,
          chapterId,
          startPosition: chunks[i].startPosition,
          endPosition: chunks[i].endPosition,
        });
        results.push(audio);
      } catch (error) {
        console.error(`Generation failed for chunk ${i}:`, error);
      }
    }

    if (chunks.length > INITIAL_CHUNKS) {
      setImmediate(async () => {
        for (let i = INITIAL_CHUNKS; i < chunks.length; i++) {
          try {
            await this.getOrGenerateAudio({
              text: chunks[i].text,
              providerId,
              voiceId,
              settings,
              bookId,
              chapterId,
              startPosition: chunks[i].startPosition,
              endPosition: chunks[i].endPosition,
            });
          } catch (error) {
            console.error(`Background generation failed for chunk ${i}:`, error);
          }
        }
      });
    }

    return results;
  }

  async generateChunkOnDemand(
    bookId: string,
    chapterId: string,
    chunk: TextChunk,
    voiceId: string,
    settings?: TTSSettings,
    providerId?: string
  ): Promise<CachedAudio> {
    return this.getOrGenerateAudio({
      text: chunk.text,
      providerId,
      voiceId,
      settings,
      bookId,
      chapterId,
      startPosition: chunk.startPosition,
      endPosition: chunk.endPosition,
    });
  }

  async getCacheStats() {
    const totalEntries = await prisma.tTSCache.count();
    const totalSize = await this.getCacheSize();

    const recentEntries = await prisma.tTSCache.count({
      where: {
        createdAt: {
          gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
        },
      },
    });

    return {
      totalEntries,
      totalSize,
      totalSizeMB: Math.round(totalSize / 1024 / 1024),
      maxSize: this.maxCacheSize,
      maxSizeMB: Math.round(this.maxCacheSize / 1024 / 1024),
      utilizationPercent: Math.round((totalSize / this.maxCacheSize) * 100),
      recentEntries,
    };
  }

  async clearCache(): Promise<void> {
    const entries = await prisma.tTSCache.findMany();

    for (const entry of entries) {
      try {
        await this.storage.delete(entry.audioPath);
      } catch (error) {
        console.error('Failed to delete audio file:', error);
      }
    }

    await prisma.tTSCache.deleteMany();
  }
}

export const audioCacheService = new AudioCacheService();
