import type {
  TTSHealthResponse,
  TTSProviderInfo,
  TTSProvidersResponse,
} from '@chapter/types';
import { config } from '../../../core/config';
import type { TTSProvider } from './types';
import { HttpTTSProvider, parseConfigSchemaEnv } from './http.provider';
import { OpenAITTSProvider } from './openai.provider';
import { MockTTSProvider } from './mock.provider';

export class TTSProviderRegistry {
  private readonly providers = new Map<string, TTSProvider>();
  private configuredDefaultId: string;

  constructor(initialProviders?: TTSProvider[], defaultProviderId?: string) {
    this.configuredDefaultId = defaultProviderId ?? config.tts.defaultProvider;

    if (initialProviders) {
      for (const provider of initialProviders) {
        this.register(provider);
      }
      return;
    }

    // Register configured HTTP provider if URL is set
    if (config.tts.httpProvider.url) {
      this.register(
        new HttpTTSProvider({
          id: config.tts.httpProvider.id,
          displayName: config.tts.httpProvider.displayName,
          baseUrl: config.tts.httpProvider.url,
          apiKey: config.tts.httpProvider.apiKey || undefined,
          defaultVoiceId: config.tts.httpProvider.defaultVoice || undefined,
          outputFormat: config.tts.httpProvider.outputFormat,
          maxChunkChars: config.tts.httpProvider.maxChunkChars,
          timeoutMs: config.tts.httpProvider.timeoutMs,
          supportsWordTimestamps: config.tts.httpProvider.supportsWordTimestamps,
          configSchema: parseConfigSchemaEnv(config.tts.httpProvider.configSchemaJson),
        })
      );
    }

    // Register OpenAI provider if API key is set
    if (config.tts.openai.apiKey) {
      this.register(
        new OpenAITTSProvider({
          apiKey: config.tts.openai.apiKey,
          baseUrl: config.tts.openai.baseUrl,
          defaultModel: config.tts.openai.defaultModel,
          defaultVoiceId: config.tts.openai.defaultVoice,
        })
      );
    }

    // Always register built-in mock provider when enabled or when no external provider exists
    if (config.tts.enableMock || this.providers.size === 0) {
      this.register(new MockTTSProvider());
    }
  }

  register(provider: TTSProvider): void {
    this.providers.set(provider.id, provider);
  }

  getDefaultProviderId(): string {
    if (this.configuredDefaultId && this.providers.has(this.configuredDefaultId)) {
      return this.configuredDefaultId;
    }
    // Prefer first non-mock provider if configured, otherwise mock
    for (const id of this.providers.keys()) {
      if (id !== 'mock') return id;
    }
    const first = this.providers.keys().next();
    return first.done ? 'mock' : first.value;
  }

  getProvider(providerId?: string): TTSProvider {
    const id = providerId || this.getDefaultProviderId();
    const provider = this.providers.get(id);
    if (!provider) {
      throw new Error(`Unknown TTS provider: ${id}`);
    }
    return provider;
  }

  hasProvider(providerId: string): boolean {
    return this.providers.has(providerId);
  }

  listProviders(): TTSProvider[] {
    return Array.from(this.providers.values());
  }

  resolveProviderAndVoice(
    providerId?: string,
    voiceId?: string
  ): { provider: TTSProvider; providerId: string; voiceId: string } {
    const resolvedId =
      providerId && this.providers.has(providerId) ? providerId : this.getDefaultProviderId();
    const provider = this.getProvider(resolvedId);
    const resolvedVoice =
      voiceId && voiceId.trim()
        ? voiceId.trim()
        : config.tts.defaultVoice && resolvedId === this.getDefaultProviderId()
          ? config.tts.defaultVoice
          : provider.defaultVoiceId;
    return {
      provider,
      providerId: provider.id,
      voiceId: resolvedVoice,
    };
  }

  async getProvidersInfo(): Promise<TTSProvidersResponse> {
    const entries = await Promise.all(
      this.listProviders().map(async (provider): Promise<TTSProviderInfo> => {
        const [healthy, voices] = await Promise.all([
          provider.healthCheck().catch(() => false),
          provider.listVoices().catch(() => []),
        ]);
        const defaultVoiceId =
          voices.some((v) => v.id === provider.defaultVoiceId) || voices.length === 0
            ? provider.defaultVoiceId
            : voices[0].id;

        return {
          id: provider.id,
          displayName: provider.displayName,
          healthy,
          capabilities: provider.capabilities,
          voices,
          defaultVoiceId,
        };
      })
    );

    return {
      providers: entries,
      defaultProviderId: this.getDefaultProviderId(),
    };
  }

  async getHealth(): Promise<TTSHealthResponse> {
    const providerStatuses = await Promise.all(
      this.listProviders().map(async (provider) => ({
        id: provider.id,
        displayName: provider.displayName,
        healthy: await provider.healthCheck().catch(() => false),
      }))
    );

    return {
      healthy: providerStatuses.some((p) => p.healthy),
      providers: providerStatuses,
    };
  }
}

export const ttsProviderRegistry = new TTSProviderRegistry();
