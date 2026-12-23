import { PrismaClient } from '@prisma/client';
import { config } from './config';
import { LocalAudioStorage } from './storage';
import { RedisEventPublisher, RedisJobQueue } from './queue';
import { TTSProviderRegistry } from './providers/registry';
import { TTSJobProcessor, WorkerDatabase } from './processor';
import { recoverPendingJobs, RecoveryDatabase } from './recovery';

async function initDatabase(): Promise<PrismaClient> {
  const prisma = new PrismaClient();
  await prisma.$connect();
  // Enable WAL mode and busy timeout for safe concurrent access alongside apps/server
  await prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
  await prisma.$queryRawUnsafe('PRAGMA busy_timeout = 5000;');
  return prisma;
}

async function main() {
  console.log('[tts-worker] Starting decoupled TTS worker...');
  console.log(`[tts-worker] Queue: ${config.queue.jobQueueKey}`);
  console.log(`[tts-worker] Audio storage: ${config.storage.audioDir}`);

  const prisma = await initDatabase();
  const storage = new LocalAudioStorage(config.storage.audioDir);
  const queue = new RedisJobQueue(config.redis.url, config.queue.jobQueueKey);
  const publisher = new RedisEventPublisher(config.redis.url);

  const providers = new TTSProviderRegistry({
    defaultProvider: config.tts.defaultProvider,
    providerUrl: config.tts.providerUrl || undefined,
    providerName: config.tts.providerName || undefined,
    providerApiKey: config.tts.providerApiKey || undefined,
    defaultVoice: config.tts.defaultVoice || undefined,
    requestTimeoutMs: config.tts.requestTimeoutMs,
    httpMaxChunkChars: config.tts.httpMaxChunkChars,
    openaiApiKey: config.tts.openaiApiKey || undefined,
  });

  console.log(
    `[tts-worker] Registered providers: ${providers
      .list()
      .map((p) => p.id)
      .join(', ')} (default: ${providers.getDefaultProviderId()})`
  );

  const processor = new TTSJobProcessor({
    db: prisma as unknown as WorkerDatabase,
    storage,
    providers,
    publisher,
  });

  try {
    const recovery = await recoverPendingJobs({
      db: prisma as unknown as RecoveryDatabase,
      queue,
      publisher,
    });
    if (
      recovery.resetProcessingCount > 0 ||
      recovery.enqueuedScheduledCount > 0 ||
      recovery.alreadyQueuedCount > 0
    ) {
      console.log(
        `[tts-worker] Startup recovery: reset ${recovery.resetProcessingCount} orphaned processing job(s), ` +
          `enqueued ${recovery.enqueuedScheduledCount} scheduled job(s) (${recovery.alreadyQueuedCount} already queued)`
      );
    }
  } catch (err: unknown) {
    console.error(
      '[tts-worker] Startup recovery failed (continuing to poll queue):',
      err instanceof Error ? err.message : String(err)
    );
  }

  let shuttingDown = false;

  const requestShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[tts-worker] Received ${signal}, finishing current job and shutting down...`);
  };

  process.on('SIGTERM', () => requestShutdown('SIGTERM'));
  process.on('SIGINT', () => requestShutdown('SIGINT'));

  // Wait for default TTS provider to finish warming up (e.g., model load on boot)
  // before popping queued jobs so cold-start 503s don't fail pending jobs.
  const defaultProvider = providers.get(providers.getDefaultProviderId());
  if (defaultProvider) {
    const deadline = Date.now() + 180_000;
    let loggedWaiting = false;
    while (!shuttingDown && Date.now() < deadline) {
      try {
        if (await defaultProvider.healthCheck()) {
          if (loggedWaiting) {
            console.log(`[tts-worker] Default provider "${defaultProvider.id}" is now ready.`);
          }
          break;
        }
      } catch {
        // Ignore transient connection errors while provider boots
      }
      if (!loggedWaiting) {
        console.log(
          `[tts-worker] Waiting for default provider "${defaultProvider.id}" to become ready...`
        );
        loggedWaiting = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  while (!shuttingDown) {
    try {
      const payload = await queue.pop(config.queue.brpopTimeoutSeconds);
      if (!payload) {
        continue;
      }

      console.log(`[tts-worker] Processing job ${payload.jobId}`);
      const result = await processor.processJob(payload.jobId);
      console.log(`[tts-worker] Job ${payload.jobId} finished: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}`);
    } catch (err: unknown) {
      if (shuttingDown) break;
      console.error(
        '[tts-worker] Loop error:',
        err instanceof Error ? err.message : String(err)
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  console.log('[tts-worker] Closing connections...');
  await Promise.allSettled([queue.close(), publisher.close(), prisma.$disconnect()]);
  console.log('[tts-worker] Shutdown complete.');
}

main().catch((err) => {
  console.error('[tts-worker] Fatal startup error:', err);
  process.exit(1);
});
