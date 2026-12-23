import Redis from 'ioredis';
import type { SSEEventType } from '@chapter/types';

export interface TTSJobPayload {
  jobId: string;
}

/**
 * Job queue abstraction for async TTS generation.
 * Backed by Redis RPUSH/BLPOP (FIFO) locally; swappable to Amazon SQS on AWS.
 */
export interface JobQueue {
  pop(timeoutSeconds: number): Promise<TTSJobPayload | null>;
  push(payload: TTSJobPayload): Promise<void>;
  listPendingJobIds(): Promise<string[]>;
  close(): Promise<void>;
}

export interface UserEvent {
  type: SSEEventType;
  data: unknown;
}

/**
 * Realtime event publisher abstraction.
 * Backed by Redis Pub/Sub locally; swappable to SNS/EventBridge/Redis on AWS.
 */
export interface EventPublisher {
  publishUserEvent(userId: string, event: UserEvent): Promise<void>;
  close(): Promise<void>;
}

export function userEventsChannel(userId: string): string {
  return `chapter:events:user:${userId}`;
}

export class RedisJobQueue implements JobQueue {
  private readonly client: Redis;

  constructor(
    redisUrl: string,
    private readonly queueKey: string = 'chapter:tts:jobs'
  ) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      retryStrategy: (times) => Math.min(times * 200, 3000),
    });

    this.client.on('error', (err) => {
      console.error('[tts-worker] Redis queue error:', err.message);
    });
  }

  async pop(timeoutSeconds: number): Promise<TTSJobPayload | null> {
    const result = await this.client.blpop(this.queueKey, timeoutSeconds);
    if (!result) return null;
    const [, raw] = result;
    const parsed = JSON.parse(raw) as TTSJobPayload;
    if (!parsed || typeof parsed.jobId !== 'string') {
      throw new Error(`Invalid job payload in queue: ${raw}`);
    }
    return parsed;
  }

  async push(payload: TTSJobPayload): Promise<void> {
    await this.client.rpush(this.queueKey, JSON.stringify(payload));
  }

  async listPendingJobIds(): Promise<string[]> {
    const items = await this.client.lrange(this.queueKey, 0, -1);
    const ids: string[] = [];
    for (const raw of items) {
      try {
        const parsed = JSON.parse(raw) as Partial<TTSJobPayload>;
        if (parsed && typeof parsed.jobId === 'string') {
          ids.push(parsed.jobId);
        }
      } catch {
        // Ignore malformed queue entries during inspection
      }
    }
    return ids;
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}

export class RedisEventPublisher implements EventPublisher {
  private readonly client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => Math.min(times * 200, 3000),
    });

    this.client.on('error', (err) => {
      console.error('[tts-worker] Redis pubsub error:', err.message);
    });
  }

  async publishUserEvent(userId: string, event: UserEvent): Promise<void> {
    const channel = userEventsChannel(userId);
    await this.client.publish(channel, JSON.stringify(event));
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}
