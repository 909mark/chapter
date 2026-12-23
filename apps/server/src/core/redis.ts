import Redis from 'ioredis';
import { config } from './config';

let redisReady = false;
let lastErrorLoggedAt = 0;

function createRedisOptions() {
  return {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    retryStrategy(times: number) {
      return Math.min(times * 250, 5000);
    },
  };
}

export const redis = new Redis(config.redis.url, createRedisOptions());

redis.on('ready', () => {
  redisReady = true;
  console.log('✅ Redis connected');
});

redis.on('close', () => {
  redisReady = false;
});

redis.on('end', () => {
  redisReady = false;
});

redis.on('error', (error) => {
  redisReady = false;
  const now = Date.now();
  if (now - lastErrorLoggedAt > 15000) {
    lastErrorLoggedAt = now;
    console.warn('⚠️  Redis unavailable (continuing in degraded mode):', error.message);
  }
});

export async function connectRedis(): Promise<boolean> {
  if (redisReady) return true;
  try {
    await redis.connect();
    return true;
  } catch (error) {
    console.warn(
      '⚠️  Redis connection failed, server will continue without background job queue/SSE:',
      error instanceof Error ? error.message : String(error)
    );
    return false;
  }
}

export function isRedisAvailable(): boolean {
  return redisReady && redis.status === 'ready';
}

export function createRedisSubscriber(): Redis {
  const subscriber = new Redis(config.redis.url, createRedisOptions());
  subscriber.on('error', (error) => {
    const now = Date.now();
    if (now - lastErrorLoggedAt > 15000) {
      lastErrorLoggedAt = now;
      console.warn('⚠️  Redis subscriber error:', error.message);
    }
  });
  return subscriber;
}

export async function publishUserEvent(
  userId: string,
  type: string,
  data: unknown
): Promise<boolean> {
  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    if (redis.status !== 'ready') {
      return false;
    }
    const channel = `${config.redis.userEventsChannelPrefix}${userId}`;
    await redis.publish(channel, JSON.stringify({ type, data }));
    return true;
  } catch (error) {
    console.warn(
      '⚠️  Failed to publish user event:',
      error instanceof Error ? error.message : String(error)
    );
    return false;
  }
}

export async function disconnectRedis(): Promise<void> {
  try {
    if (redis.status !== 'end' && redis.status !== 'wait') {
      await redis.quit();
    } else {
      redis.disconnect();
    }
  } catch {
    redis.disconnect();
  }
}
