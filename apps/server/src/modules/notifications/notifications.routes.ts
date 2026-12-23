import { FastifyPluginAsync } from 'fastify';
import { prisma } from '../../core/database';

export const notificationsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (request, reply) => {
    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get<{ Querystring: { limit?: string; unreadOnly?: string } }>('/', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const limit = Math.min(200, Math.max(1, parseInt(request.query.limit || '50', 10) || 50));
      const unreadOnly = request.query.unreadOnly === 'true';

      const [notifications, unreadCount] = await Promise.all([
        prisma.notification.findMany({
          where: {
            userId,
            ...(unreadOnly ? { readAt: null } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        }),
        prisma.notification.count({
          where: {
            userId,
            readAt: null,
          },
        }),
      ]);

      return reply.send({ notifications, unreadCount });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch notifications';
      return reply.code(500).send({ error: message });
    }
  });

  app.patch<{ Params: { id: string } }>('/:id/read', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const { id } = request.params;

      const existing = await prisma.notification.findFirst({
        where: { id, userId },
      });

      if (!existing) {
        return reply.code(404).send({ error: 'Notification not found' });
      }

      const notification = await prisma.notification.update({
        where: { id },
        data: { readAt: existing.readAt ?? new Date() },
      });

      return reply.send({ notification });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to mark notification read';
      return reply.code(500).send({ error: message });
    }
  });

  app.post('/read-all', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;

      const result = await prisma.notification.updateMany({
        where: { userId, readAt: null },
        data: { readAt: new Date() },
      });

      return reply.send({ updatedCount: result.count });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to mark all notifications read';
      return reply.code(500).send({ error: message });
    }
  });
};
