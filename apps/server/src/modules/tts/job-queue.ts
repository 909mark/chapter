import { config } from '../../core/config';
import { redis } from '../../core/redis';

export interface AudioJobPayload {
  jobId: string;
}

/**
 * Queue abstraction for async TTS generation jobs.
 * Default implementation uses Redis lists (RPUSH/BRPOP); designed for a drop-in swap to AWS SQS.
 */
export interface AudioJobQueue {
  enqueue(payload: AudioJobPayload): Promise<void>;
  enqueueBatch(payloads: AudioJobPayload[]): Promise<void>;
}

export class RedisAudioJobQueue implements AudioJobQueue {
  private readonly queueKey: string;

  constructor(queueKey: string = config.redis.ttsJobQueueKey) {
    this.queueKey = queueKey;
  }

  private async ensureConnected(): Promise<void> {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    if (redis.status !== 'ready') {
      throw new Error('Redis is not connected');
    }
  }

  async enqueue(payload: AudioJobPayload): Promise<void> {
    await this.ensureConnected();
    await redis.rpush(this.queueKey, JSON.stringify({ jobId: payload.jobId }));
  }

  async enqueueBatch(payloads: AudioJobPayload[]): Promise<void> {
    if (payloads.length === 0) return;
    await this.ensureConnected();
    const serialized = payloads.map((p) => JSON.stringify({ jobId: p.jobId }));
    await redis.rpush(this.queueKey, ...serialized);
  }
}

export const audioJobQueue: AudioJobQueue = new RedisAudioJobQueue();
