import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type Theme = 'light' | 'dark' | 'sepia';
export type FontSize = 'small' | 'medium' | 'large';

export interface TTSSettingsState {
  providerId: string;
  voiceId: string;
  settings: Record<string, unknown>;
}

interface SettingsState {
  theme: Theme;
  fontSize: FontSize;
  tts: TTSSettingsState;
  setTheme: (theme: Theme) => void;
  setFontSize: (fontSize: FontSize) => void;
  setTTSSettings: (settings: Partial<TTSSettingsState>) => void;
  setTTSProviderSetting: (key: string, value: unknown) => void;
}

const DEFAULT_TTS_STATE: TTSSettingsState = {
  providerId: '',
  voiceId: '',
  settings: {},
};

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      theme: 'dark',
      fontSize: 'medium',
      tts: DEFAULT_TTS_STATE,
      setTheme: (theme) => set({ theme }),
      setFontSize: (fontSize) => set({ fontSize }),
      setTTSSettings: (partial) =>
        set((state) => ({
          tts: {
            ...state.tts,
            ...partial,
            settings:
              partial.settings !== undefined
                ? { ...partial.settings }
                : state.tts.settings,
          },
        })),
      setTTSProviderSetting: (key, value) =>
        set((state) => ({
          tts: {
            ...state.tts,
            settings: {
              ...state.tts.settings,
              [key]: value,
            },
          },
        })),
    }),
    {
      name: 'chapter-settings',
      version: 2,
      migrate: (persistedState: unknown, version: number) => {
        const state = (persistedState || {}) as Partial<SettingsState>;
        if (version < 2) {
          // Reset legacy provider-specific TTS settings so they re-initialize from active provider
          return {
            theme: state.theme || 'dark',
            fontSize: state.fontSize || 'medium',
            tts: DEFAULT_TTS_STATE,
          };
        }
        return {
          theme: state.theme || 'dark',
          fontSize: state.fontSize || 'medium',
          tts:
            state.tts && typeof state.tts === 'object' && 'settings' in state.tts
              ? {
                  providerId: typeof state.tts.providerId === 'string' ? state.tts.providerId : '',
                  voiceId: typeof state.tts.voiceId === 'string' ? state.tts.voiceId : '',
                  settings:
                    state.tts.settings && typeof state.tts.settings === 'object'
                      ? state.tts.settings
                      : {},
                }
              : DEFAULT_TTS_STATE,
        };
      },
    }
  )
);

// Apply theme to document
export function applyTheme(theme: Theme) {
  const root = document.documentElement;

  // Remove existing theme classes
  root.classList.remove('light', 'dark', 'sepia');

  // Add new theme class
  root.classList.add(theme);

  // Update color-scheme for native elements
  if (theme === 'light' || theme === 'sepia') {
    root.style.colorScheme = 'light';
  } else {
    root.style.colorScheme = 'dark';
  }
}

// Apply font size to document
export function applyFontSize(fontSize: FontSize) {
  const root = document.documentElement;

  // Remove existing font size classes
  root.classList.remove('font-size-small', 'font-size-medium', 'font-size-large');

  // Add new font size class
  root.classList.add(`font-size-${fontSize}`);
}
