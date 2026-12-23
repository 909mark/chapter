import { useEffect, useMemo } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import type { TTSProviderInfo } from '@chapter/types';
import { apiClient } from '../api-client';
import { useSettingsStore } from '../stores/settings-store';

export function buildDefaultProviderSettings(
  provider: TTSProviderInfo | undefined,
  existing: Record<string, unknown> = {}
): Record<string, unknown> {
  const schema = provider?.capabilities?.configSchema ?? [];
  const next: Record<string, unknown> = {};
  for (const field of schema) {
    if (existing[field.key] !== undefined) {
      next[field.key] = existing[field.key];
    } else if (field.default !== undefined) {
      next[field.key] = field.default;
    }
  }
  return next;
}

export function useTTS() {
  const { tts, setTTSSettings } = useSettingsStore();

  const {
    data: providersData,
    isLoading: providersLoading,
    error: providersError,
    refetch: refetchProviders,
  } = useQuery({
    queryKey: ['tts-providers'],
    queryFn: () => apiClient.getTTSProviders(),
    refetchInterval: 30000,
    retry: 1,
  });

  const providers = useMemo(() => providersData?.providers ?? [], [providersData]);
  const defaultProviderId = providersData?.defaultProviderId || providers[0]?.id || '';

  const activeProvider = useMemo(() => {
    if (providers.length === 0) return undefined;
    return (
      providers.find((p) => p.id === tts.providerId) ||
      providers.find((p) => p.id === defaultProviderId) ||
      providers[0]
    );
  }, [providers, tts.providerId, defaultProviderId]);

  // Gracefully hydrate/normalize stored TTS settings when providers load
  useEffect(() => {
    if (!activeProvider) return;

    const providerChanged = tts.providerId !== activeProvider.id;
    const voiceExists = activeProvider.voices.some((v) => v.id === tts.voiceId);
    const resolvedVoiceId = voiceExists
      ? tts.voiceId
      : activeProvider.defaultVoiceId || activeProvider.voices[0]?.id || '';

    const normalizedSettings = buildDefaultProviderSettings(
      activeProvider,
      providerChanged ? {} : tts.settings
    );

    const settingsDiffer =
      JSON.stringify(normalizedSettings) !== JSON.stringify(tts.settings || {});

    if (providerChanged || resolvedVoiceId !== tts.voiceId || settingsDiffer) {
      setTTSSettings({
        providerId: activeProvider.id,
        voiceId: resolvedVoiceId,
        settings: normalizedSettings,
      });
    }
  }, [activeProvider, tts.providerId, tts.voiceId, tts.settings, setTTSSettings]);

  const voices = activeProvider?.voices ?? [];
  const isHealthy = Boolean(activeProvider?.healthy);

  return {
    providers,
    defaultProviderId,
    activeProvider,
    voices,
    voicesLoading: providersLoading,
    isLoading: providersLoading,
    isHealthy,
    error: providersError,
    refetch: refetchProviders,
  };
}

export function useBookAudioStatus(bookId: string) {
  return useQuery({
    queryKey: ['book-audio-status', bookId],
    queryFn: () => apiClient.getBookAudioStatus(bookId),
    enabled: Boolean(bookId),
    retry: 1,
  });
}

export function useAudioChunks(bookId: string, chapterId: string) {
  return useQuery({
    queryKey: ['audio-chunks', bookId, chapterId],
    queryFn: () => apiClient.getAudioChunks(bookId, chapterId),
    enabled: Boolean(bookId && chapterId),
    retry: 1,
  });
}

export function useGenerateChunk() {
  const mutation = useMutation({
    mutationFn: ({
      bookId,
      chapterId,
      chunkIndex,
      providerId,
      voiceId,
      settings,
    }: {
      bookId: string;
      chapterId: string;
      chunkIndex: number;
      providerId?: string;
      voiceId: string;
      settings?: Record<string, unknown>;
    }) =>
      apiClient.generateChunk(bookId, chapterId, chunkIndex, {
        providerId,
        voiceId,
        settings,
      }),
  });

  return {
    generateChunk: mutation.mutateAsync,
    isGenerating: mutation.isPending,
    error: mutation.error,
  };
}
