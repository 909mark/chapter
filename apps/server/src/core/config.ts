import { config as dotenvConfig } from 'dotenv';
import path from 'path';

dotenvConfig();

export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  nodeEnv: process.env.NODE_ENV || 'development',

  database: {
    url: process.env.DATABASE_URL || 'file:./data/chapter.db',
  },

  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    ttsJobQueueKey: process.env.TTS_JOB_QUEUE_KEY || 'chapter:tts:jobs',
    userEventsChannelPrefix: process.env.USER_EVENTS_CHANNEL_PREFIX || 'chapter:events:user:',
  },

  jwt: {
    secret: process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-this-in-production',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },

  storage: {
    booksPath: process.env.BOOK_STORAGE_PATH || path.join(process.cwd(), 'storage', 'books'),
    audioPath:
      process.env.AUDIO_STORAGE_DIR ||
      process.env.AUDIO_CACHE_PATH ||
      path.join(process.cwd(), 'storage', 'audio'),
    audioCacheMaxSize: parseInt(process.env.AUDIO_CACHE_MAX_SIZE || '10737418240', 10),
  },

  tts: {
    defaultProvider: process.env.TTS_DEFAULT_PROVIDER || '',
    defaultVoice: process.env.TTS_DEFAULT_VOICE || '',
    enableMock: process.env.TTS_ENABLE_MOCK !== 'false',
    httpProvider: {
      url: process.env.TTS_PROVIDER_URL || '',
      id: process.env.TTS_PROVIDER_ID || 'http',
      displayName: process.env.TTS_PROVIDER_NAME || 'External TTS',
      apiKey: process.env.TTS_PROVIDER_API_KEY || '',
      defaultVoice: process.env.TTS_PROVIDER_DEFAULT_VOICE || process.env.TTS_DEFAULT_VOICE || '',
      outputFormat: process.env.TTS_PROVIDER_OUTPUT_FORMAT || 'wav',
      maxChunkChars: parseInt(
        process.env.TTS_CHUNK_MAX_CHARS || process.env.TTS_PROVIDER_MAX_CHUNK_CHARS || '300',
        10
      ),
      timeoutMs: parseInt(process.env.TTS_REQUEST_TIMEOUT_MS || '600000', 10),
      supportsWordTimestamps: process.env.TTS_PROVIDER_WORD_TIMESTAMPS === 'true',
      configSchemaJson: process.env.TTS_PROVIDER_CONFIG_SCHEMA || '',
    },
    openai: {
      apiKey: process.env.OPENAI_API_KEY || '',
      baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_TTS_MODEL || 'tts-1',
      defaultVoice: process.env.OPENAI_TTS_VOICE || 'alloy',
    },
  },

  library: {
    maxWatchedFolders: parseInt(process.env.MAX_WATCHED_FOLDERS || '20', 10),
    scanTimeout: parseInt(process.env.SCAN_TIMEOUT || '300000', 10),
    maxScanDepth: parseInt(process.env.MAX_SCAN_DEPTH || '10', 10),
    defaultLibraryPath:
      process.env.DEFAULT_LIBRARY_PATH ||
      path.join(
        process.env.BOOK_STORAGE_PATH || path.join(process.cwd(), 'storage', 'books'),
        'library'
      ),
  },
};
