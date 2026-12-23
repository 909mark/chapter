export interface TTSConfigField {
  key: string;
  label: string;
  type: 'number' | 'select' | 'boolean' | 'string';
  description?: string;
  default: unknown;
  min?: number;
  max?: number;
  step?: number;
  options?: { value: string; label: string }[];
}

export interface TTSProviderCapabilities {
  supportsWordTimestamps: boolean;
  supportsStreaming: boolean;
  outputFormats: string[];
  maxChunkChars: number;
  configSchema: TTSConfigField[];
}

export interface TTSVoice {
  id: string;
  name: string;
  language?: string;
  gender?: 'female' | 'male' | 'neutral';
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface TTSProviderInfo {
  id: string;
  displayName: string;
  healthy: boolean;
  capabilities: TTSProviderCapabilities;
  voices: TTSVoice[];
  defaultVoiceId: string;
}

export type TTSSettings = Record<string, unknown>;

export interface WordTimestamp {
  word: string;
  start: number; // Seconds
  end: number; // Seconds
}

export interface TTSChunk {
  id: string;
  text: string;
  startPosition: number; // Global character offset
  endPosition: number;
  audioPath: string;
  audioFormat?: string;
  providerId?: string;
  duration: number; // Seconds
  wordTimestamps?: WordTimestamp[];
}

export interface TTSGenerateRequest {
  text: string;
  providerId?: string;
  voiceId: string;
  settings?: TTSSettings;
}

export interface TTSGenerateResponse {
  audioData: Buffer;
  duration: number;
  format: string;
  sampleRate: number;
  wordTimestamps?: WordTimestamp[];
}

export type AudioJobStatus = 'scheduled' | 'processing' | 'done' | 'error' | 'skipped';

export interface AudioGenerationJob {
  id: string;
  userId: string;
  bookId: string;
  chapterId: string;
  providerId: string;
  voiceId: string;
  settings: TTSSettings;
  status: AudioJobStatus;
  totalChunks: number;
  completedChunks: number;
  errorMessage?: string | null;
  startedAt?: string | Date | null;
  completedAt?: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  book?: {
    id: string;
    title: string;
    author?: string | null;
  };
  chapter?: {
    id: string;
    index: number;
    title?: string | null;
  };
}

export interface BookAudioChapterStatus {
  chapterId: string;
  chapterNumber: number;
  title: string | null;
  wordCount: number;
  hasAudio: boolean;
  chunkCount: number;
  activeJobStatus: AudioJobStatus | null;
}

export interface BookAudioStatus {
  bookId: string;
  hasAudio: boolean;
  totalChapters: number;
  chaptersWithAudio: number;
  chapters: BookAudioChapterStatus[];
}

export interface NotificationItem {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown> | null;
  readAt?: string | Date | null;
  createdAt: string | Date;
}

export type SSEEventType = 'tts.job.updated' | 'notification.created';

export interface TTSProvidersResponse {
  providers: TTSProviderInfo[];
  defaultProviderId: string;
}

export interface TTSVoicesResponse {
  voices: TTSVoice[];
  providerId: string;
}

export interface TTSHealthResponse {
  healthy: boolean;
  providers: { id: string; displayName: string; healthy: boolean }[];
}

export interface NotificationsResponse {
  notifications: NotificationItem[];
  unreadCount: number;
}
