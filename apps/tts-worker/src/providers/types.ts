import type { TTSSettings, WordTimestamp } from '@chapter/types';

export type { TTSSettings, WordTimestamp };

export interface SynthesizeRequest {
  text: string;
  voiceId: string;
  settings?: TTSSettings;
}

export interface SynthesizeResult {
  audioData: Buffer;
  format: string;
  sampleRate: number;
  duration: number;
  wordTimestamps?: WordTimestamp[];
}

export interface TTSProvider {
  readonly id: string;
  readonly displayName: string;
  readonly defaultVoiceId: string;
  readonly maxChunkChars?: number;
  healthCheck(): Promise<boolean>;
  synthesize(request: SynthesizeRequest): Promise<SynthesizeResult>;
}
