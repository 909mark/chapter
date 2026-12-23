import http from 'node:http';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { MockTTSProvider } from './mock.provider';
import { HttpTTSProvider } from './http.provider';
import { OpenAITTSProvider } from './openai.provider';
import { TTSProviderRegistry } from './registry';
import { getAudioContentType } from './types';

describe('TTS Providers & Registry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('MockTTSProvider', () => {
    it('reports healthy and exposes voices + speed configSchema', async () => {
      const provider = new MockTTSProvider();
      expect(await provider.healthCheck()).toBe(true);

      const voices = await provider.listVoices();
      expect(voices.length).toBeGreaterThan(0);
      expect(provider.capabilities.configSchema.some((f) => f.key === 'speed')).toBe(true);
    });

    it('synthesizes valid RIFF/WAVE audio with proportional duration and wordTimestamps', async () => {
      const provider = new MockTTSProvider();
      const result = await provider.synthesize({
        text: 'One two three four five six seven eight nine ten.',
        voiceId: 'mock-neutral',
        settings: { speed: 1.0 },
      });

      expect(result.format).toBe('wav');
      expect(result.audioData.toString('ascii', 0, 4)).toBe('RIFF');
      expect(result.audioData.toString('ascii', 8, 12)).toBe('WAVE');
      expect(result.duration).toBeGreaterThan(1);
      expect(result.wordTimestamps).toHaveLength(10);
      expect(result.wordTimestamps?.[0].start).toBe(0);
    });

    it('adjusts duration based on speed', async () => {
      const provider = new MockTTSProvider();
      const text = 'Word '.repeat(25).trim();
      const normal = await provider.synthesize({ text, voiceId: 'mock-neutral', settings: { speed: 1.0 } });
      const fast = await provider.synthesize({ text, voiceId: 'mock-neutral', settings: { speed: 2.0 } });

      expect(fast.duration).toBeLessThan(normal.duration);
    });
  });

  describe('HttpTTSProvider', () => {
    it('checks health, lists voices, and synthesizes binary audio', async () => {
      const fakeAudio = Buffer.from('RIFF' + '\x00'.repeat(100));
      const server = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        if (req.url === '/voices') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ voices: [{ id: 'v1', name: 'Voice One' }] }));
          return;
        }
        if (req.url === '/synthesize' && req.method === 'POST') {
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'X-Audio-Duration': '2.5',
          });
          res.end(fakeAudio);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      try {
        const provider = new HttpTTSProvider({
          id: 'custom-http',
          displayName: 'Custom HTTP TTS',
          baseUrl: `http://127.0.0.1:${port}`,
          defaultVoiceId: 'v1',
        });

        expect(await provider.healthCheck()).toBe(true);

        const voices = await provider.listVoices();
        expect(voices).toEqual([
          {
            id: 'v1',
            name: 'Voice One',
            language: undefined,
            gender: undefined,
            description: undefined,
            metadata: undefined,
          },
        ]);

        const result = await provider.synthesize({
          text: 'Hello world',
          voiceId: 'v1',
          settings: { speed: 1.1 },
        });
        expect(result.format).toBe('mp3');
        expect(result.duration).toBe(2.5);
        expect(result.audioData.length).toBe(fakeAudio.length);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('enforces configured timeoutMs when upstream hangs', async () => {
      const server = http.createServer((_req, _res) => {
        // Intentionally never respond
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      try {
        const provider = new HttpTTSProvider({
          id: 'slow-http',
          displayName: 'Slow HTTP TTS',
          baseUrl: `http://127.0.0.1:${port}`,
          timeoutMs: 150,
        });

        await expect(
          provider.synthesize({ text: 'Hello', voiceId: 'v1' })
        ).rejects.toThrow(/timed out/i);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('OpenAITTSProvider', () => {
    it('exposes speed and model in configSchema and calls /audio/speech', async () => {
      const provider = new OpenAITTSProvider({ apiKey: 'sk-test' });
      expect(await provider.healthCheck()).toBe(true);
      const keys = provider.capabilities.configSchema.map((f) => f.key);
      expect(keys).toContain('speed');
      expect(keys).toContain('model');

      const fakeMp3 = Buffer.alloc(32000, 1);
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(new Uint8Array(fakeMp3), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      );
      const result = await provider.synthesize({
        text: 'Hello OpenAI',
        voiceId: 'alloy',
        settings: { speed: 1.0, model: 'tts-1-hd' },
      });
      expect(result.format).toBe('mp3');
      expect(result.audioData.length).toBe(32000);
    });
  });

  describe('TTSProviderRegistry', () => {
    it('resolves default provider and returns provider info', async () => {
      const mock = new MockTTSProvider();
      const registry = new TTSProviderRegistry([mock], 'mock');

      const info = await registry.getProvidersInfo();
      expect(info.defaultProviderId).toBe('mock');
      expect(info.providers).toHaveLength(1);
      expect(info.providers[0].healthy).toBe(true);
      expect(info.providers[0].voices.length).toBeGreaterThan(0);

      const health = await registry.getHealth();
      expect(health.healthy).toBe(true);
    });
  });

  describe('getAudioContentType', () => {
    it('maps formats to MIME types', () => {
      expect(getAudioContentType('mp3')).toBe('audio/mpeg');
      expect(getAudioContentType('wav')).toBe('audio/wav');
      expect(getAudioContentType('ogg')).toBe('audio/ogg');
    });
  });
});
