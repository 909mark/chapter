import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../core/database';
import { ttsProviderRegistry } from '../tts/providers/registry';

const readingSettingsSchema = z
  .object({
    fontSize: z.number().min(8).max(72).optional(),
    fontFamily: z.string().optional(),
    lineHeight: z.number().min(1).max(3).optional(),
    theme: z.enum(['light', 'dark', 'sepia']).optional(),
    maxWidth: z.number().min(300).max(2000).optional(),
  })
  .passthrough();

const updateSettingsSchema = z.object({
  ttsProviderId: z.string().min(1).optional(),
  ttsVoiceId: z.string().min(1).optional(),
  ttsSettings: z.record(z.unknown()).optional(),
  readingSettings: readingSettingsSchema.optional(),
});

const updateTtsConfigSchema = z.object({
  providerId: z.string().min(1).optional(),
  ttsProviderId: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  ttsVoiceId: z.string().min(1).optional(),
  settings: z.record(z.unknown()).optional(),
  ttsSettings: z.record(z.unknown()).optional(),
});

export const usersRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (request, reply) => {
    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/me/settings', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          ttsProviderId: true,
          ttsVoiceId: true,
          ttsSettings: true,
          readingSettings: true,
        },
      });

      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }

      const resolved = ttsProviderRegistry.resolveProviderAndVoice(
        user.ttsProviderId ?? undefined,
        user.ttsVoiceId ?? undefined
      );

      return reply.send({
        ttsProviderId: user.ttsProviderId ?? resolved.providerId,
        ttsVoiceId: user.ttsVoiceId ?? resolved.voiceId,
        ttsSettings: (user.ttsSettings as unknown as Record<string, unknown> | null) ?? {},
        readingSettings: (user.readingSettings as unknown as Record<string, unknown> | null) ?? {},
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch user settings';
      return reply.code(500).send({ error: message });
    }
  });

  app.put('/me/settings', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const body = updateSettingsSchema.parse(request.body ?? {});

      const data: Record<string, unknown> = {};
      if (body.ttsProviderId !== undefined) data.ttsProviderId = body.ttsProviderId;
      if (body.ttsVoiceId !== undefined) data.ttsVoiceId = body.ttsVoiceId;
      if (body.ttsSettings !== undefined) data.ttsSettings = body.ttsSettings;
      if (body.readingSettings !== undefined) data.readingSettings = body.readingSettings;

      const updated = await prisma.user.update({
        where: { id: userId },
        data: data as any,
        select: {
          ttsProviderId: true,
          ttsVoiceId: true,
          ttsSettings: true,
          readingSettings: true,
        },
      });

      return reply.send({
        ttsProviderId: updated.ttsProviderId,
        ttsVoiceId: updated.ttsVoiceId,
        ttsSettings: (updated.ttsSettings as unknown as Record<string, unknown> | null) ?? {},
        readingSettings: (updated.readingSettings as unknown as Record<string, unknown> | null) ?? {},
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid input', details: error.errors });
      }
      const message = error instanceof Error ? error.message : 'Failed to update settings';
      return reply.code(500).send({ error: message });
    }
  });

  app.put('/me/tts-config', async (request, reply) => {
    try {
      const userId = (request.user as any).userId as string;
      const body = updateTtsConfigSchema.parse(request.body ?? {});

      const providerId = body.providerId ?? body.ttsProviderId;
      const voiceId = body.voiceId ?? body.ttsVoiceId;
      const settings = body.settings ?? body.ttsSettings;

      const data: Record<string, unknown> = {};
      if (providerId !== undefined) data.ttsProviderId = providerId;
      if (voiceId !== undefined) data.ttsVoiceId = voiceId;
      if (settings !== undefined) data.ttsSettings = settings;

      const updated = await prisma.user.update({
        where: { id: userId },
        data: data as any,
        select: {
          ttsProviderId: true,
          ttsVoiceId: true,
          ttsSettings: true,
        },
      });

      return reply.send({
        providerId: updated.ttsProviderId,
        voiceId: updated.ttsVoiceId,
        settings: (updated.ttsSettings as unknown as Record<string, unknown> | null) ?? {},
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid input', details: error.errors });
      }
      const message = error instanceof Error ? error.message : 'Failed to update TTS config';
      return reply.code(500).send({ error: message });
    }
  });
};
