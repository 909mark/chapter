import { SynthesizeRequest, SynthesizeResult, TTSProvider, WordTimestamp } from './types';

/**
 * Built-in lightweight mock TTS provider for local Docker testing and CI.
 * Generates valid 16-bit PCM WAV audio with duration proportional to text
 * length (~150 WPM adjusted by speed) and synthetic word timestamps.
 */
export class MockTTSProvider implements TTSProvider {
  readonly id = 'mock';
  readonly displayName = 'Mock TTS (Local)';
  readonly defaultVoiceId = 'mock-neutral';

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const rawSpeed = Number(request.settings?.speed ?? 1.0);
    const speed = Number.isFinite(rawSpeed) ? Math.min(2.0, Math.max(0.5, rawSpeed)) : 1.0;

    const words = request.text
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0);

    // ~150 words per minute (2.5 words/sec), minimum 0.5s
    const baseDuration = Math.max(0.5, words.length / 2.5);
    const duration = Number((baseDuration / speed).toFixed(3));

    const sampleRate = 24000;
    const audioData = generateWavBuffer(duration, sampleRate);

    const wordTimestamps: WordTimestamp[] = [];
    if (words.length > 0) {
      const totalChars = words.reduce((sum, w) => sum + Math.max(1, w.length), 0);
      let cursor = 0;
      for (const word of words) {
        const weight = Math.max(1, word.length) / totalChars;
        const wordDur = duration * weight;
        wordTimestamps.push({
          word,
          start: Number(cursor.toFixed(3)),
          end: Number((cursor + wordDur).toFixed(3)),
        });
        cursor += wordDur;
      }
    }

    return {
      audioData,
      format: 'wav',
      sampleRate,
      duration,
      wordTimestamps,
    };
  }
}

/**
 * Generate a valid 16-bit mono PCM WAV buffer with a very soft low-amplitude tone.
 */
export function generateWavBuffer(durationSeconds: number, sampleRate: number = 24000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const dataSize = numSamples * numChannels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  // fmt chunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28); // byteRate
  buffer.writeUInt16LE(numChannels * bytesPerSample, 32); // blockAlign
  buffer.writeUInt16LE(bitsPerSample, 34);

  // data chunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // Soft 220 Hz sine wave at very low amplitude (~2%) so audio players see non-zero PCM
  const frequency = 220;
  const amplitude = 600;
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude
    );
    buffer.writeInt16LE(sample, 44 + i * 2);
  }

  return buffer;
}
