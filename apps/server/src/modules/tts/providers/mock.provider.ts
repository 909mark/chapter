import type {
  TTSProviderCapabilities,
  TTSVoice,
  WordTimestamp,
} from '@chapter/types';
import type { TTSProvider, TTSSynthesizeRequest, TTSSynthesizeResult } from './types';

const MOCK_VOICES: TTSVoice[] = [
  {
    id: 'mock-neutral',
    name: 'Neutral Narrator',
    language: 'en',
    gender: 'neutral',
    description: 'Built-in synthetic test voice',
  },
  {
    id: 'mock-warm',
    name: 'Warm Narrator',
    language: 'en',
    gender: 'female',
    description: 'Built-in synthetic test voice (warm tone)',
  },
  {
    id: 'mock-deep',
    name: 'Deep Narrator',
    language: 'en',
    gender: 'male',
    description: 'Built-in synthetic test voice (deep tone)',
  },
];

const VOICE_FREQUENCIES: Record<string, number> = {
  'mock-neutral': 220,
  'mock-warm': 261.63,
  'mock-deep': 164.81,
};

function createWavBuffer(durationSeconds: number, frequencyHz: number, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const dataSize = numSamples * numChannels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');

  // fmt chunk
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buffer.writeUInt16LE(numChannels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);

  // data chunk
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  // Subtle low-volume sine wave with fade-in/out to avoid audio clicks
  const amplitude = 2400; // ~7% of max 16-bit signed int
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.03), Math.floor(numSamples / 4));

  for (let i = 0; i < numSamples; i++) {
    let envelope = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        envelope = i / fadeSamples;
      } else if (i > numSamples - fadeSamples) {
        envelope = (numSamples - i) / fadeSamples;
      }
    }
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude * envelope
    );
    buffer.writeInt16LE(sample, 44 + i * 2);
  }

  return buffer;
}

function buildProportionalWordTimestamps(text: string, duration: number): WordTimestamp[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return [];

  const totalChars = words.reduce((sum, w) => sum + Math.max(1, w.length), 0);
  const timestamps: WordTimestamp[] = [];
  let cursor = 0;

  for (const word of words) {
    const share = (Math.max(1, word.length) / totalChars) * duration;
    const start = Number(cursor.toFixed(3));
    cursor += share;
    const end = Number(Math.min(duration, cursor).toFixed(3));
    timestamps.push({ word, start, end });
  }

  return timestamps;
}

export class MockTTSProvider implements TTSProvider {
  readonly id = 'mock';
  readonly displayName = 'Built-in Mock TTS';
  readonly defaultVoiceId = 'mock-neutral';
  readonly capabilities: TTSProviderCapabilities = {
    supportsWordTimestamps: true,
    supportsStreaming: false,
    outputFormats: ['wav'],
    maxChunkChars: 2000,
    configSchema: [
      {
        key: 'speed',
        label: 'Speed',
        type: 'number',
        description: 'Speaking speed multiplier (0.5x to 2.0x)',
        default: 1.0,
        min: 0.5,
        max: 2.0,
        step: 0.1,
      },
    ],
  };

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async listVoices(): Promise<TTSVoice[]> {
    return MOCK_VOICES;
  }

  async synthesize(request: TTSSynthesizeRequest): Promise<TTSSynthesizeResult> {
    const rawSpeed = Number(request.settings?.speed ?? 1.0);
    const speed = Number.isFinite(rawSpeed) ? Math.min(2.0, Math.max(0.5, rawSpeed)) : 1.0;

    const words = request.text.trim().split(/\s+/).filter((w) => w.length > 0);
    const wordCount = Math.max(1, words.length);
    // ~150 words per minute (2.5 words/second) adjusted by speed
    const rawDuration = wordCount / (2.5 * speed);
    const duration = Number(Math.min(60, Math.max(0.35, rawDuration)).toFixed(3));

    const sampleRate = 8000;
    const freq = VOICE_FREQUENCIES[request.voiceId] ?? VOICE_FREQUENCIES['mock-neutral'];
    const audioData = createWavBuffer(duration, freq, sampleRate);
    const wordTimestamps = buildProportionalWordTimestamps(request.text, duration);

    return {
      audioData,
      format: 'wav',
      sampleRate,
      duration,
      wordTimestamps,
    };
  }
}
