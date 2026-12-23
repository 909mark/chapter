import { SynthesizeRequest, SynthesizeResult, TTSProvider } from './types';
import { estimateAudioDuration } from './http.provider';

/**
 * OpenAI TTS provider adapter calling /v1/audio/speech directly via fetch.
 */
export class OpenAITTSProvider implements TTSProvider {
  readonly id = 'openai';
  readonly displayName = 'OpenAI TTS';
  readonly defaultVoiceId = 'alloy';
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: { apiKey: string; baseUrl?: string }) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || 'https://api.openai.com').replace(/\/+$/, '');
  }

  async healthCheck(): Promise<boolean> {
    return this.apiKey.length > 0;
  }

  async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const settings = request.settings || {};
    const model = typeof settings.model === 'string' && settings.model ? settings.model : 'tts-1';
    const rawSpeed = Number(settings.speed ?? 1.0);
    const speed = Number.isFinite(rawSpeed) ? Math.min(4.0, Math.max(0.25, rawSpeed)) : 1.0;

    const response = await fetch(`${this.baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: request.text,
        voice: request.voiceId || this.defaultVoiceId,
        speed,
        response_format: 'mp3',
      }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `OpenAI TTS returned ${response.status}: ${errorText || response.statusText}`
      );
    }

    const audioData = Buffer.from(await response.arrayBuffer());
    const duration = estimateAudioDuration(audioData, 'mp3', 24000);

    return {
      audioData,
      format: 'mp3',
      sampleRate: 24000,
      duration,
    };
  }
}
