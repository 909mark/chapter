import dotenv from 'dotenv';

dotenv.config();

export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  database: {
    url: process.env.DATABASE_URL || 'file:../server/data/chapter.db',
  },
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },
  storage: {
    audioDir:
      process.env.AUDIO_STORAGE_DIR ||
      process.env.AUDIO_CACHE_PATH ||
      './data/audio',
  },
  queue: {
    jobQueueKey: process.env.TTS_JOB_QUEUE_KEY || 'chapter:tts:jobs',
    brpopTimeoutSeconds: parseInt(process.env.TTS_BRPOP_TIMEOUT || '5', 10),
  },
  tts: {
    defaultProvider: process.env.TTS_DEFAULT_PROVIDER || 'mock',
    providerUrl: process.env.TTS_PROVIDER_URL || '',
    providerName: process.env.TTS_PROVIDER_NAME || 'HTTP TTS',
    providerApiKey: process.env.TTS_PROVIDER_API_KEY || '',
    defaultVoice: process.env.TTS_DEFAULT_VOICE || '',
    requestTimeoutMs: parseInt(process.env.TTS_REQUEST_TIMEOUT_MS || '600000', 10),
    httpMaxChunkChars: parseInt(
      process.env.TTS_CHUNK_MAX_CHARS || process.env.TTS_PROVIDER_MAX_CHUNK_CHARS || '300',
      10
    ),
    openaiApiKey: process.env.OPENAI_API_KEY || '',
  },
};
