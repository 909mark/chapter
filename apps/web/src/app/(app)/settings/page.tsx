'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { Select } from '@base-ui/react/select';
import { Slider } from '@base-ui/react/slider';
import type { TTSConfigField, TTSVoice } from '@chapter/types';
import { useAuth } from '@/lib/hooks/use-auth';
import { useTTS, buildDefaultProviderSettings } from '@/lib/hooks/use-tts';
import { useSettingsStore, type Theme, type FontSize } from '@/lib/stores/settings-store';
import { apiClient } from '@/lib/api-client';
import { LibraryFolders } from '@/components/library/library-folders';
import { AppNav } from '@/components/layout/AppNav';
import {
  Volume2,
  ChevronDown,
  Check,
  Sun,
  Moon,
  BookOpen,
  Trash2,
  Database,
  Loader2,
} from 'lucide-react';

function formatVoiceLabel(voice: TTSVoice): string {
  const details: string[] = [];
  if (voice.language) details.push(voice.language);
  if (voice.gender) details.push(voice.gender);
  return details.length > 0 ? `${voice.name} (${details.join(', ')})` : voice.name;
}

export default function SettingsPage() {
  const router = useRouter();
  const { isAuthenticated, isLoading: authLoading, user } = useAuth();
  const { providers, activeProvider, voices, voicesLoading, isHealthy } = useTTS();
  const {
    theme,
    fontSize,
    tts,
    setTheme,
    setFontSize,
    setTTSSettings,
    setTTSProviderSetting,
  } = useSettingsStore();

  const [voicePreviewState, setVoicePreviewState] = useState<'idle' | 'generating' | 'playing'>(
    'idle'
  );
  const [testError, setTestError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [cacheStats, setCacheStats] = useState<{
    totalSizeMB: number;
    totalEntries: number;
  } | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [metadataStats, setMetadataStats] = useState<{
    totalBooks: number;
    bloatedBooks: number;
    estimatedBloatMB: number;
  } | null>(null);
  const [cleaningMetadata, setCleaningMetadata] = useState(false);
  const [metadataCleaned, setMetadataCleaned] = useState(false);

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.push('/login');
    }
  }, [isAuthenticated, authLoading, router]);

  // Persist TTS config to backend when changed
  const syncTTSConfig = useCallback(
    (next: { providerId: string; voiceId: string; settings: Record<string, unknown> }) => {
      if (!isAuthenticated || !next.providerId) return;
      apiClient.updateTTSConfig(next).catch(() => {
        // Non-blocking sync; local settings store remains authoritative offline
      });
    },
    [isAuthenticated]
  );

  // Load cache stats & metadata stats
  useEffect(() => {
    const loadCacheStats = async () => {
      try {
        const stats = await apiClient.getAudioCacheStats();
        setCacheStats({ totalSizeMB: stats.totalSizeMB, totalEntries: stats.totalEntries });
      } catch {
        // Silently fail - cache stats are optional
      }
    };
    const loadMetadataStats = async () => {
      try {
        const stats = await apiClient.getMetadataStats();
        setMetadataStats(stats);
      } catch {
        // Silently fail - stats are optional
      }
    };
    if (isAuthenticated) {
      loadCacheStats();
      loadMetadataStats();
    }
  }, [isAuthenticated]);

  const clearCache = async () => {
    setClearingCache(true);
    try {
      await apiClient.clearAudioCache();
      setCacheStats({ totalSizeMB: 0, totalEntries: 0 });
    } catch (error) {
      console.error('Failed to clear cache:', error);
    } finally {
      setClearingCache(false);
    }
  };

  const cleanMetadata = async () => {
    setCleaningMetadata(true);
    try {
      await apiClient.cleanMetadata();
      setMetadataStats((prev) => (prev ? { ...prev, bloatedBooks: 0, estimatedBloatMB: 0 } : prev));
      setMetadataCleaned(true);
    } catch (error) {
      console.error('Failed to clean metadata:', error);
    } finally {
      setCleaningMetadata(false);
    }
  };

  const handleProviderChange = (providerId: string) => {
    const nextProvider = providers.find((p) => p.id === providerId);
    if (!nextProvider) return;
    const nextVoiceId = nextProvider.defaultVoiceId || nextProvider.voices[0]?.id || '';
    const nextSettings = buildDefaultProviderSettings(nextProvider, {});
    const updated = {
      providerId: nextProvider.id,
      voiceId: nextVoiceId,
      settings: nextSettings,
    };
    setTTSSettings(updated);
    syncTTSConfig(updated);
  };

  const handleVoiceChange = (voiceId: string) => {
    setTTSSettings({ voiceId });
    syncTTSConfig({
      providerId: activeProvider?.id || tts.providerId,
      voiceId,
      settings: tts.settings,
    });
  };

  const handleConfigFieldChange = (key: string, value: unknown) => {
    setTTSProviderSetting(key, value);
    syncTTSConfig({
      providerId: activeProvider?.id || tts.providerId,
      voiceId: tts.voiceId,
      settings: { ...tts.settings, [key]: value },
    });
  };

  const testVoice = async () => {
    if (!activeProvider || !isHealthy) {
      setTestError('TTS provider is currently offline.');
      return;
    }

    setVoicePreviewState('generating');
    setTestError(null);

    try {
      const audioBlob = await apiClient.previewVoice({
        providerId: activeProvider.id,
        voiceId: tts.voiceId || activeProvider.defaultVoiceId,
        settings: tts.settings,
        text: 'Hello, this is a preview of my voice.',
      });
      const audioUrl = URL.createObjectURL(audioBlob);

      // Clean up previous audio
      if (audioRef.current) {
        audioRef.current.pause();
        URL.revokeObjectURL(audioRef.current.src);
      }

      const audio = new Audio(audioUrl);
      audioRef.current = audio;

      audio.onended = () => {
        setVoicePreviewState('idle');
        URL.revokeObjectURL(audioUrl);
      };

      audio.onerror = () => {
        setVoicePreviewState('idle');
        setTestError('Failed to play audio preview');
        URL.revokeObjectURL(audioUrl);
      };

      setVoicePreviewState('playing');
      await audio.play();
    } catch (error) {
      setVoicePreviewState('idle');
      const message = error instanceof Error ? error.message : 'Failed to test voice';
      setTestError(message);
    }
  };

  // Clean up audio on unmount
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        URL.revokeObjectURL(audioRef.current.src);
      }
    };
  }, []);

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#1a1410]">
        <p className="text-white/60">Loading...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return null;
  }

  const fontSizeOptions = [
    { label: 'Small', value: 'small' },
    { label: 'Medium', value: 'medium' },
    { label: 'Large', value: 'large' },
  ];

  const configSchema: TTSConfigField[] = activeProvider?.capabilities?.configSchema ?? [];

  const renderConfigField = (field: TTSConfigField) => {
    const rawValue = tts.settings?.[field.key] ?? field.default;

    if (field.type === 'number') {
      const min = field.min ?? 0;
      const max = field.max ?? 1;
      const step = field.step ?? 0.1;
      const numericValue = typeof rawValue === 'number' ? rawValue : Number(rawValue ?? min);

      return (
        <div key={field.key}>
          <div className="flex items-center justify-between mb-3">
            <div>
              <label className="text-sm font-medium text-white/90">{field.label}</label>
              {field.description && (
                <p className="text-xs text-white/45 mt-0.5">{field.description}</p>
              )}
            </div>
            <span className="text-sm font-medium text-white tabular-nums">
              {Number.isFinite(numericValue) ? numericValue.toFixed(step < 1 ? 1 : 0) : ''}
            </span>
          </div>
          <Slider.Root
            value={Number.isFinite(numericValue) ? numericValue : min}
            onValueChange={(value) => {
              const num = Array.isArray(value) ? value[0] : value;
              if (typeof num === 'number' && !isNaN(num)) {
                handleConfigFieldChange(field.key, num);
              }
            }}
            min={min}
            max={max}
            step={step}
            className="flex flex-col gap-2"
          >
            <Slider.Control className="relative flex items-center h-5">
              <Slider.Track className="h-2 w-full bg-white/20 rounded-full">
                <Slider.Indicator className="h-full bg-white/70 rounded-full" />
                <Slider.Thumb className="w-5 h-5 bg-white rounded-full shadow-md focus:outline-none focus:ring-2 focus:ring-white/50 cursor-grab active:cursor-grabbing" />
              </Slider.Track>
            </Slider.Control>
          </Slider.Root>
          <div className="flex justify-between text-xs text-white/50 mt-2">
            <span>{min}</span>
            <span>{max}</span>
          </div>
        </div>
      );
    }

    if (field.type === 'select') {
      const options = field.options ?? [];
      const stringValue = String(rawValue ?? options[0]?.value ?? '');

      return (
        <div key={field.key}>
          <label className="text-sm font-medium mb-1 block text-white/90">{field.label}</label>
          {field.description && (
            <p className="text-xs text-white/45 mb-2">{field.description}</p>
          )}
          <Select.Root
            value={stringValue}
            onValueChange={(value) => value && handleConfigFieldChange(field.key, value)}
          >
            <Select.Trigger className="flex items-center justify-between w-full h-11 px-4 rounded-xl border border-white/20 bg-white/5 text-white/90 hover:bg-white/10 transition-colors">
              <Select.Value placeholder={`Select ${field.label.toLowerCase()}`} />
              <Select.Icon>
                <ChevronDown className="w-4 h-4 text-white/50" />
              </Select.Icon>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner sideOffset={4} className="z-50">
                <Select.Popup className="max-h-64 overflow-auto rounded-xl border border-white/10 bg-black/95 backdrop-blur-xl p-1 shadow-2xl">
                  {options.map((opt) => (
                    <Select.Item
                      key={opt.value}
                      value={opt.value}
                      className="flex items-center justify-between px-3 py-2.5 rounded-lg cursor-pointer outline-none text-white/90 data-[highlighted]:bg-white/10 transition-colors"
                    >
                      <Select.ItemText>{opt.label}</Select.ItemText>
                      <Select.ItemIndicator>
                        <Check className="w-4 h-4 text-white" />
                      </Select.ItemIndicator>
                    </Select.Item>
                  ))}
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </div>
      );
    }

    if (field.type === 'boolean') {
      const boolValue = Boolean(rawValue);

      return (
        <div key={field.key} className="flex items-center justify-between gap-4">
          <div>
            <label className="text-sm font-medium text-white/90">{field.label}</label>
            {field.description && (
              <p className="text-xs text-white/45 mt-0.5">{field.description}</p>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={boolValue}
            onClick={() => handleConfigFieldChange(field.key, !boolValue)}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ${
              boolValue ? 'bg-amber-500' : 'bg-white/20'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ${
                boolValue ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      );
    }

    // Default: string input
    const stringValue = String(rawValue ?? '');
    return (
      <div key={field.key}>
        <label className="text-sm font-medium mb-1 block text-white/90">{field.label}</label>
        {field.description && (
          <p className="text-xs text-white/45 mb-2">{field.description}</p>
        )}
        <input
          type="text"
          value={stringValue}
          onChange={(e) => handleConfigFieldChange(field.key, e.target.value)}
          className="w-full h-11 px-4 rounded-xl border border-white/20 bg-white/5 text-white/90 placeholder:text-white/40 text-sm focus:outline-none focus:border-white/40 transition-colors"
        />
      </div>
    );
  };

  return (
    <div
      className="min-h-screen"
      style={{
        backgroundColor: '#1a1410',
        backgroundImage: 'url(/wood.png)',
        backgroundRepeat: 'repeat',
      }}
    >
      <AppNav />

      {/* Content */}
      <main className="max-w-2xl mx-auto px-4 py-6">
        <div className="bg-black/40 backdrop-blur-xl rounded-2xl p-6 border border-white/10">
          {/* Account Section */}
          <section className="mb-8">
            <h2 className="text-lg font-semibold mb-4 text-white/90">Account</h2>
            <div className="bg-white/5 rounded-xl p-4 border border-white/10">
              <div className="space-y-2">
                <div>
                  <p className="text-sm text-white/50">Email</p>
                  <p className="font-medium text-white/90">{user?.email}</p>
                </div>
                {user?.name && (
                  <div>
                    <p className="text-sm text-white/50">Name</p>
                    <p className="font-medium text-white/90">{user.name}</p>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Library Section */}
          <section className="mb-8">
            <LibraryFolders />
          </section>

          {/* TTS Section */}
          <section className="mb-8">
            <h2 className="text-lg font-semibold mb-4 text-white/90">Text-to-Speech</h2>

            {/* Active Provider Health Badge */}
            <div className="mb-4">
              <div className="flex items-center gap-2 text-sm">
                <div
                  className={`w-2 h-2 rounded-full ${isHealthy ? 'bg-green-500' : 'bg-red-500'}`}
                />
                <span className="text-white/60">
                  {activeProvider ? `${activeProvider.displayName}` : 'TTS Provider'}:{' '}
                  {isHealthy ? 'Online' : 'Offline'}
                </span>
              </div>
            </div>

            <div className="space-y-6">
              {/* Provider Selection (shown when > 1 provider) */}
              {providers.length > 1 && (
                <div>
                  <label className="text-sm font-medium mb-2 block text-white/90">
                    TTS Provider
                  </label>
                  <Select.Root
                    value={activeProvider?.id || ''}
                    onValueChange={(value) => value && handleProviderChange(value)}
                  >
                    <Select.Trigger className="flex items-center justify-between w-full h-11 px-4 rounded-xl border border-white/20 bg-white/5 text-white/90 hover:bg-white/10 transition-colors">
                      <Select.Value placeholder="Select a provider" />
                      <Select.Icon>
                        <ChevronDown className="w-4 h-4 text-white/50" />
                      </Select.Icon>
                    </Select.Trigger>
                    <Select.Portal>
                      <Select.Positioner sideOffset={4} className="z-50">
                        <Select.Popup className="max-h-64 overflow-auto rounded-xl border border-white/10 bg-black/95 backdrop-blur-xl p-1 shadow-2xl">
                          {providers.map((provider) => (
                            <Select.Item
                              key={provider.id}
                              value={provider.id}
                              className="flex items-center justify-between px-3 py-2.5 rounded-lg cursor-pointer outline-none text-white/90 data-[highlighted]:bg-white/10 transition-colors"
                            >
                              <Select.ItemText>
                                {provider.displayName} ({provider.healthy ? 'Online' : 'Offline'})
                              </Select.ItemText>
                              <Select.ItemIndicator>
                                <Check className="w-4 h-4 text-white" />
                              </Select.ItemIndicator>
                            </Select.Item>
                          ))}
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Portal>
                  </Select.Root>
                </div>
              )}

              {/* Voice Selection */}
              <div>
                <label className="text-sm font-medium mb-2 block text-white/90">Voice</label>
                {voicesLoading ? (
                  <p className="text-sm text-white/50">Loading voices...</p>
                ) : voices.length === 0 ? (
                  <p className="text-sm text-white/50">No voices available for this provider.</p>
                ) : (
                  <Select.Root
                    value={tts.voiceId}
                    onValueChange={(value) => value && handleVoiceChange(value)}
                  >
                    <Select.Trigger className="flex items-center justify-between w-full h-11 px-4 rounded-xl border border-white/20 bg-white/5 text-white/90 hover:bg-white/10 transition-colors">
                      <Select.Value placeholder="Select a voice" />
                      <Select.Icon>
                        <ChevronDown className="w-4 h-4 text-white/50" />
                      </Select.Icon>
                    </Select.Trigger>
                    <Select.Portal>
                      <Select.Positioner sideOffset={4} className="z-50">
                        <Select.Popup className="max-h-64 overflow-auto rounded-xl border border-white/10 bg-black/95 backdrop-blur-xl p-1 shadow-2xl">
                          {voices.map((voice) => (
                            <Select.Item
                              key={voice.id}
                              value={voice.id}
                              className="flex items-center justify-between px-3 py-2.5 rounded-lg cursor-pointer outline-none text-white/90 data-[highlighted]:bg-white/10 transition-colors"
                            >
                              <Select.ItemText>{formatVoiceLabel(voice)}</Select.ItemText>
                              <Select.ItemIndicator>
                                <Check className="w-4 h-4 text-white" />
                              </Select.ItemIndicator>
                            </Select.Item>
                          ))}
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Portal>
                  </Select.Root>
                )}
              </div>

              {/* Dynamic Provider Capability Config Controls */}
              {configSchema.length > 0 && (
                <div className="space-y-6">{configSchema.map(renderConfigField)}</div>
              )}

              {/* Test Voice */}
              <div className="space-y-2">
                <button
                  onClick={testVoice}
                  disabled={voicePreviewState !== 'idle' || !isHealthy || voices.length === 0}
                  className="w-full h-11 px-6 rounded-xl border border-white/20 bg-white/5 text-white/90 hover:bg-white/10 transition-colors font-medium flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {voicePreviewState === 'generating' ? (
                    <>
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                      Generating sample...
                    </>
                  ) : voicePreviewState === 'playing' ? (
                    <>
                      <Volume2 className="w-4 h-4 mr-2 animate-pulse" />
                      Playing sample...
                    </>
                  ) : (
                    <>
                      <Volume2 className="w-4 h-4 mr-2" />
                      Test Voice
                    </>
                  )}
                </button>
                {testError && <p className="text-sm text-red-400 text-center">{testError}</p>}
              </div>

              {/* Saved Audio */}
              <div className="pt-4 border-t border-white/10">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <p className="text-sm font-medium text-white/90">Saved Audio</p>
                    <p className="text-xs text-white/50">
                      {cacheStats ? `${cacheStats.totalSizeMB} MB used` : 'Loading...'}
                    </p>
                  </div>
                  <button
                    onClick={clearCache}
                    disabled={clearingCache || !cacheStats || cacheStats.totalEntries === 0}
                    className="h-9 px-4 rounded-lg border border-white/20 bg-white/5 text-white/70 hover:bg-red-500/20 hover:border-red-500/30 hover:text-red-400 transition-colors text-sm font-medium flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-white/5 disabled:hover:border-white/20 disabled:hover:text-white/70"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {clearingCache ? 'Clearing...' : 'Clear'}
                  </button>
                </div>
              </div>

              <hr className="border-white/10" />
            </div>
          </section>

          {/* Reading Section */}
          <section className="mb-8">
            <h2 className="text-lg font-semibold mb-4 text-white/90">Reading</h2>
            <div className="space-y-6">
              <div>
                <label className="text-sm font-medium mb-2 block text-white/90">Font Size</label>
                <Select.Root
                  value={fontSize}
                  onValueChange={(value) => value && setFontSize(value as FontSize)}
                >
                  <Select.Trigger className="flex items-center justify-between w-full h-11 px-4 rounded-xl border border-white/20 bg-white/5 text-white/90 hover:bg-white/10 transition-colors">
                    <Select.Value placeholder="Select font size" />
                    <Select.Icon>
                      <ChevronDown className="w-4 h-4 text-white/50" />
                    </Select.Icon>
                  </Select.Trigger>
                  <Select.Portal>
                    <Select.Positioner sideOffset={4} className="z-50">
                      <Select.Popup className="rounded-xl border border-white/10 bg-black/95 backdrop-blur-xl p-1 shadow-2xl">
                        {fontSizeOptions.map((option) => (
                          <Select.Item
                            key={option.value}
                            value={option.value}
                            className="flex items-center justify-between px-3 py-2.5 rounded-lg cursor-pointer outline-none text-white/90 data-[highlighted]:bg-white/10 transition-colors"
                          >
                            <Select.ItemText>{option.label}</Select.ItemText>
                            <Select.ItemIndicator>
                              <Check className="w-4 h-4 text-white" />
                            </Select.ItemIndicator>
                          </Select.Item>
                        ))}
                      </Select.Popup>
                    </Select.Positioner>
                  </Select.Portal>
                </Select.Root>
              </div>

              <div>
                <label className="text-sm font-medium mb-2 block text-white/90">Theme</label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    onClick={() => setTheme('light')}
                    className={`h-11 px-4 rounded-xl border transition-colors font-medium flex items-center justify-center gap-2 ${
                      theme === 'light'
                        ? 'border-white bg-white/20 text-white'
                        : 'border-white/20 text-white/60 hover:bg-white/10 hover:text-white/90'
                    }`}
                  >
                    <Sun className="w-4 h-4" />
                    Light
                  </button>
                  <button
                    onClick={() => setTheme('dark')}
                    className={`h-11 px-4 rounded-xl border transition-colors font-medium flex items-center justify-center gap-2 ${
                      theme === 'dark'
                        ? 'border-white bg-white/20 text-white'
                        : 'border-white/20 text-white/60 hover:bg-white/10 hover:text-white/90'
                    }`}
                  >
                    <Moon className="w-4 h-4" />
                    Dark
                  </button>
                  <button
                    onClick={() => setTheme('sepia')}
                    className={`h-11 px-4 rounded-xl border transition-colors font-medium flex items-center justify-center gap-2 ${
                      theme === 'sepia'
                        ? 'border-white bg-white/20 text-white'
                        : 'border-white/20 text-white/60 hover:bg-white/10 hover:text-white/90'
                    }`}
                  >
                    <BookOpen className="w-4 h-4" />
                    Sepia
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* Maintenance Section */}
          {metadataStats && metadataStats.bloatedBooks > 0 && (
            <section className="mb-8">
              <h2 className="text-lg font-semibold mb-4 text-white/90">Maintenance</h2>
              <div className="bg-white/5 rounded-xl p-4 border border-white/10">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <Database className="w-4 h-4 text-white/70" />
                      <p className="text-sm font-medium text-white/90">Database Cleanup</p>
                    </div>
                    <p className="text-xs text-white/50">
                      {metadataCleaned
                        ? 'Metadata cleaned successfully'
                        : `${metadataStats.bloatedBooks} of ${metadataStats.totalBooks} books have embedded cover images in metadata (~${metadataStats.estimatedBloatMB} MB). These are already saved as files and can be safely removed from the database.`}
                    </p>
                  </div>
                  {!metadataCleaned && (
                    <button
                      onClick={cleanMetadata}
                      disabled={cleaningMetadata}
                      className="ml-4 shrink-0 h-9 px-4 rounded-lg border border-white/20 bg-white/5 text-white/70 hover:bg-white/10 hover:text-white/90 transition-colors text-sm font-medium flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {cleaningMetadata ? 'Cleaning...' : 'Clean Up'}
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Info Section */}
          <section>
            <h2 className="text-lg font-semibold mb-4 text-white/90">About</h2>
            <div className="text-sm text-white/50 space-y-2">
              <p>
                <strong className="text-white/70">Chapter</strong> - Offline-first reading &
                audiobook app
              </p>
              <p>Version: 0.1.0</p>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
