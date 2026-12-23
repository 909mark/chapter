import { TTSProvider } from './types';
import { MockTTSProvider } from './mock.provider';
import { HttpTTSProvider } from './http.provider';
import { OpenAITTSProvider } from './openai.provider';

export interface ProviderRegistryConfig {
  defaultProvider: string;
  providerUrl?: string;
  providerName?: string;
  providerApiKey?: string;
  defaultVoice?: string;
  requestTimeoutMs?: number;
  httpMaxChunkChars?: number;
  openaiApiKey?: string;
}

export class TTSProviderRegistry {
  private readonly providers = new Map<string, TTSProvider>();
  private readonly defaultProviderId: string;

  constructor(cfg: ProviderRegistryConfig) {
    // Always register mock provider so local testing works out of the box
    this.register(new MockTTSProvider());

    if (cfg.providerUrl) {
      this.register(
        new HttpTTSProvider({
          baseUrl: cfg.providerUrl,
          displayName: cfg.providerName || 'HTTP TTS',
          defaultVoiceId: cfg.defaultVoice || 'default',
          apiKey: cfg.providerApiKey || undefined,
          timeoutMs: cfg.requestTimeoutMs,
          maxChunkChars: cfg.httpMaxChunkChars,
        })
      );
    }

    if (cfg.openaiApiKey) {
      this.register(new OpenAITTSProvider({ apiKey: cfg.openaiApiKey }));
    }

    this.defaultProviderId = this.providers.has(cfg.defaultProvider)
      ? cfg.defaultProvider
      : 'mock';
  }

  register(provider: TTSProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(providerId?: string): TTSProvider | undefined {
    if (!providerId) {
      return this.providers.get(this.defaultProviderId);
    }
    return this.providers.get(providerId);
  }

  getDefaultProviderId(): string {
    return this.defaultProviderId;
  }

  list(): TTSProvider[] {
    return Array.from(this.providers.values());
  }
}
