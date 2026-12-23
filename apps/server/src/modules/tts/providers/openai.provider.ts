import type { TTSProviderCapabilities, TTSVoice } from '@chapter/types';
import type { TTSProvider, TTSSynthesizeRequest, TTSSynthesizeResult } from './types';

const OPENAI_VOICES: TTSVoice[] = [
  { id: 'alloy', name: 'Alloy', language: 'en', gender: 'neutral', description: 'Balanced and versatile' },
  { id: 'echo', name: 'Echo', language: 'en', gender: 'male', description: 'Warm and resonant' },
  { id: 'fable', name: 'Fable', language: 'en', gender: 'neutral', description: 'Expressive storytelling' },
  { id: 'onyx', name: 'Onyx', language: 'en', gender: 'male', description: 'Deep and authoritative' },
  { id: 'nova', name: 'Nova', language: 'en', gender: 'female', description: 'Clear and energetic' },
  { id: 'shimmer', name: 'Shimmer', language: 'en', gender: 'female', description: 'Soft and pleasant' },
];

export interface OpenAITTSProviderOptions {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  defaultVoiceId?: string;
}

export class OpenAITTSProvider implements TTSProvider {
  readonly id = 'openai';
  readonly displayName = 'OpenAI TTS';
  readonly defaultVoiceId: string;
  readonly capabilities: TTSProviderCapabilities;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;

  constructor(options: OpenAITTSProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.defaultModel = options.defaultModel || 'tts-1';
    this.defaultVoiceId = options.defaultVoiceId || 'alloy';
    this.capabilities = {
      supportsWordTimestamps: false,
      supportsStreaming: true,
      outputFormats: ['mp3'],
      maxChunkChars: 4096,
      configSchema: [
        {
          key: 'speed',
          label: 'Speed',
          type: 'number',
          description: 'Speaking speed (0.25x to 4.0x)',
          default: 1.0,
          min: 0.25,
          max: 4.0,
          step: 0.05,
        },
        {
          key: 'model',
          label: 'Model',
          type: 'select',
          description: 'OpenAI speech synthesis model',
          default: this.defaultModel,
          options: [
            { value: 'tts-1', label: 'TTS-1 (Standard)' },
            { value: 'tts-1-hd', label: 'TTS-1 HD (High Definition)' },
          ],
        },
      ],
    };
  }

  async healthCheck(): Promise<boolean> {
    return Boolean(this.apiKey);
  }

  async listVoices(): Promise<TTSVoice[]> {
    return OPENAI_VOICES;
  }

  async synthesize(request: TTSSynthesizeRequest): Promise<TTSSynthesizeResult> {
    const rawSpeed = Number(request.settings?.speed ?? 1.0);
    const speed = Number.isFinite(rawSpeed) ? Math.min(4.0, Math.max(0.25, rawSpeed)) : 1.0;
    const model =
      typeof request.settings?.model === 'string' && request.settings.model.trim()
        ? request.settings.model.trim()
        : this.defaultModel;
    const voice = request.voiceId || this.defaultVoiceId;

    const response = await fetch(`${this.baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: request.text,
        voice,
        speed,
        response_format: 'mp3',
      }),
      signal: AbortSignal.timeout(60000),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`OpenAI TTS error ${response.status}: ${errorText || response.statusText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const audioData = Buffer.from(arrayBuffer);

    // OpenAI MP3 output is ~128 kbps (~16000 bytes/s); fall back to word count if tiny
    const estimatedBySize = audioData.length / 16000;
    const words = request.text.trim().split(/\s+/).filter(Boolean).length;
    const estimatedByWords = Math.max(0.35, words / (2.5 * speed));
    const duration = Number(
      (estimatedBySize > 0.2 ? estimatedBySize : estimatedByWords).toFixed(3)
    );

    return {
      audioData,
      format: 'mp3',
      sampleRate: 24000,
      duration,
    };
  }
}
