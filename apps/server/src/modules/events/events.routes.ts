import { FastifyPluginAsync } from 'fastify';
import { config } from '../../core/config';
import { createRedisSubscriber } from '../../core/redis';

export const eventsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { token?: string } }>('/', async (request, reply) => {
    let userId: string | undefined;

    // Accept JWT from Authorization header OR ?token= query param (for EventSource)
    try {
      if (request.headers.authorization) {
        await request.jwtVerify();
        userId = (request.user as any)?.userId;
      } else if (request.query.token) {
        const decoded = app.jwt.verify<{ userId: string }>(request.query.token);
        userId = decoded.userId;
      }
    } catch {
      return reply.code(401).send({ error: 'Unauthorized' });
    }

    if (!userId) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }

    // Take over raw response for Server-Sent Events
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': request.headers.origin || '*',
      'Access-Control-Allow-Credentials': 'true',
    });

    const writeSafe = (chunk: string) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(chunk);
      }
    };

    writeSafe(': connected\n\n');
    writeSafe(`event: connected\ndata: ${JSON.stringify({ userId })}\n\n`);

    const channel = `${config.redis.userEventsChannelPrefix}${userId}`;
    const subscriber = createRedisSubscriber();

    subscriber.on('message', (_ch: string, message: string) => {
      try {
        const parsed = JSON.parse(message);
        if (parsed && typeof parsed.type === 'string') {
          writeSafe(`event: ${parsed.type}\ndata: ${JSON.stringify(parsed.data ?? parsed)}\n\n`);
          return;
        }
      } catch {
        // Forward raw message if not JSON
      }
      writeSafe(`data: ${message}\n\n`);
    });

    // Attempt Redis subscription without crashing if Redis is down
    try {
      await subscriber.connect();
      await subscriber.subscribe(channel);
    } catch (error) {
      console.warn(
        `⚠️  SSE Redis subscribe unavailable for user ${userId}, keeping heartbeat stream open:`,
        error instanceof Error ? error.message : String(error)
      );
    }

    const heartbeat = setInterval(() => {
      writeSafe(': heartbeat\n\n');
    }, 25000);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      subscriber
        .unsubscribe(channel)
        .catch(() => {})
        .finally(() => {
          subscriber.disconnect();
        });
      if (!res.writableEnded) {
        res.end();
      }
    };

    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);
  });
};
