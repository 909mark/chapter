import type {
  TTSProviderCapabilities,
  TTSSettings,
  TTSVoice,
  WordTimestamp,
} from '@chapter/types';

export interface TTSSynthesizeRequest {
  text: string;
  voiceId: string;
  settings?: TTSSettings;
}

export interface TTSSynthesizeResult {
  audioData: Buffer;
  format: string;
  sampleRate: number;
  duration: number;
  wordTimestamps?: WordTimestamp[];
}

export interface TTSProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: TTSProviderCapabilities;
  readonly defaultVoiceId: string;

  healthCheck(): Promise<boolean>;
  listVoices(): Promise<TTSVoice[]>;
  synthesize(request: TTSSynthesizeRequest): Promise<TTSSynthesizeResult>;
}

export function getAudioContentType(format: string): string {
  switch (format.toLowerCase()) {
    case 'mp3':
    case 'mpeg':
      return 'audio/mpeg';
    case 'wav':
    case 'wave':
      return 'audio/wav';
    case 'ogg':
    case 'opus':
      return 'audio/ogg';
    case 'flac':
      return 'audio/flac';
    case 'aac':
      return 'audio/aac';
    case 'webm':
      return 'audio/webm';
    default:
      return `audio/${format.toLowerCase()}`;
  }
}

export function estimateWavDuration(buffer: Buffer, fallbackSampleRate = 24000): number {
  // Parse standard 44-byte RIFF/WAVE header if present
  if (buffer.length >= 44 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') {
    const byteRate = buffer.readUInt32LE(28);
    if (byteRate > 0) {
      const dataBytes = Math.max(0, buffer.length - 44);
      return dataBytes / byteRate;
    }
  }
  const bytesPerSecond = fallbackSampleRate * 2;
  return Math.max(0.1, Math.max(0, buffer.length - 44) / bytesPerSecond);
}
