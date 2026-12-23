import { describe, it, expect } from 'vitest';
import { MockTTSProvider } from './mock.provider';

describe('MockTTSProvider', () => {
  const provider = new MockTTSProvider();

  it('reports healthy', async () => {
    expect(await provider.healthCheck()).toBe(true);
  });

  it('generates valid RIFF/WAVE audio with word timestamps', async () => {
    const result = await provider.synthesize({
      text: 'Hello world from the decoupled worker.',
      voiceId: 'mock-neutral',
      settings: { speed: 1.0 },
    });

    expect(result.format).toBe('wav');
    expect(result.sampleRate).toBe(24000);
    expect(result.duration).toBeGreaterThan(0.5);
    expect(result.audioData.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(result.audioData.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(result.wordTimestamps).toHaveLength(6);
    expect(result.wordTimestamps?.[0].start).toBe(0);
    expect(result.wordTimestamps?.[5].end).toBeCloseTo(result.duration, 2);
  });

  it('scales duration inversely with speed', async () => {
    const text = 'One two three four five six seven eight nine ten.';
    const normal = await provider.synthesize({ text, voiceId: 'mock-neutral', settings: { speed: 1.0 } });
    const fast = await provider.synthesize({ text, voiceId: 'mock-neutral', settings: { speed: 2.0 } });

    expect(fast.duration).toBeCloseTo(normal.duration / 2, 2);
  });
});
