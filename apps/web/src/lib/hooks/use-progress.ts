import { useState, useEffect, useCallback, useRef } from 'react';
import { apiClient } from '../api-client';

export interface ReadingProgress {
  bookId: string;
  chapterIndex: number;
  chapterId?: string;
  paragraphIndex: number;
  charPosition: number;
  epubCfi?: string;
  percentage: number;
  scrollPosition: number;
  audioTimestamp: number;
  audioChunkId?: string;
  mode: 'reading' | 'audio';
  lastReadAt: string;
}

export interface ProgressUpdate {
  chapterIndex: number;
  chapterId?: string;
  paragraphIndex?: number;
  charPosition?: number;
  epubCfi?: string;
  scrollPosition?: number;
  audioTimestamp?: number;
  audioChunkId?: string;
  mode?: 'reading' | 'audio';
  percentage?: number;
}

const AUTOSAVE_INTERVAL = 5000; // Auto-save every 5 seconds
const NUMERIC_EPSILON = 0.5;

function hasMeaningfulChange(prev: ReadingProgress, update: ProgressUpdate): boolean {
  if (update.chapterIndex !== undefined && update.chapterIndex !== prev.chapterIndex) return true;
  if (update.chapterId !== undefined && update.chapterId !== prev.chapterId) return true;
  if (update.paragraphIndex !== undefined && update.paragraphIndex !== prev.paragraphIndex) return true;
  if (update.charPosition !== undefined && update.charPosition !== prev.charPosition) return true;
  if (update.epubCfi !== undefined && update.epubCfi !== prev.epubCfi) return true;
  if (update.audioChunkId !== undefined && update.audioChunkId !== prev.audioChunkId) return true;
  if (update.mode !== undefined && update.mode !== prev.mode) return true;
  if (
    update.audioTimestamp !== undefined &&
    Math.abs(update.audioTimestamp - (prev.audioTimestamp ?? 0)) >= NUMERIC_EPSILON
  ) {
    return true;
  }
  if (
    update.percentage !== undefined &&
    Math.abs(update.percentage - (prev.percentage ?? 0)) >= NUMERIC_EPSILON
  ) {
    return true;
  }
  if (
    update.scrollPosition !== undefined &&
    Math.abs(update.scrollPosition - (prev.scrollPosition ?? 0)) >= NUMERIC_EPSILON
  ) {
    return true;
  }
  return false;
}

export function useProgress(bookId: string | null) {
  const [progress, setProgress] = useState<ReadingProgress | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const bookIdRef = useRef<string | null>(bookId);
  bookIdRef.current = bookId;

  const pendingUpdateRef = useRef<ProgressUpdate | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaveRef = useRef<ProgressUpdate | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
    };
  }, []);

  // Fetch progress on mount / bookId change
  useEffect(() => {
    if (!bookId) return;

    // Clear any pending timer from a previous book
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    pendingUpdateRef.current = null;

    let cancelled = false;
    const fetchProgress = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const data = await apiClient.getProgress(bookId);
        if (!cancelled && isMountedRef.current) {
          setProgress(data);
        }
      } catch (err) {
        if (!cancelled && isMountedRef.current) {
          setError(err as Error);
        }
        console.error('Failed to fetch progress:', err);
      } finally {
        if (!cancelled && isMountedRef.current) {
          setIsLoading(false);
        }
      }
    };

    fetchProgress();

    return () => {
      cancelled = true;
    };
  }, [bookId]);

  const flushPendingSave = useCallback(async () => {
    const currentBookId = bookIdRef.current;
    const toSave = pendingUpdateRef.current;
    if (!currentBookId || !toSave) return;

    // Consume pending updates before awaiting so newer updates arriving
    // during the network call are preserved for the next cycle.
    pendingUpdateRef.current = null;

    try {
      const updated = await apiClient.updateProgress(currentBookId, toSave);
      if (isMountedRef.current && bookIdRef.current === currentBookId) {
        setProgress(updated);
        lastSaveRef.current = toSave;
      }
    } catch (err) {
      // Restore unsaved update if no newer value overwrote it
      pendingUpdateRef.current = {
        ...toSave,
        ...(pendingUpdateRef.current ?? {}),
      };
      console.error('Failed to auto-save progress:', err);
    }
  }, []);

  const scheduleAutosave = useCallback(() => {
    // Do NOT reset an already-running timer — ensures continuous playback
    // flushes every AUTOSAVE_INTERVAL instead of starving the save timer.
    if (saveTimeoutRef.current || !bookIdRef.current) return;

    saveTimeoutRef.current = setTimeout(async () => {
      saveTimeoutRef.current = null;
      await flushPendingSave();
      // If more updates arrived while saving (or the save failed), schedule next cycle
      if (isMountedRef.current && pendingUpdateRef.current && bookIdRef.current) {
        scheduleAutosave();
      }
    }, AUTOSAVE_INTERVAL);
  }, [flushPendingSave]);

  // Update progress (throttled autosave + minimal React state updates)
  const updateProgress = useCallback(
    (update: ProgressUpdate) => {
      pendingUpdateRef.current = {
        ...pendingUpdateRef.current,
        ...update,
      };

      scheduleAutosave();

      setProgress((prev) => {
        if (!prev) return null;
        if (!hasMeaningfulChange(prev, update)) {
          return prev;
        }
        return { ...prev, ...update } as ReadingProgress;
      });
    },
    [scheduleAutosave]
  );

  // Save immediately (for explicit saves, like when closing)
  const saveNow = useCallback(async () => {
    const currentBookId = bookIdRef.current;
    const toSave = pendingUpdateRef.current;
    if (!currentBookId || !toSave) return;

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    pendingUpdateRef.current = null;

    try {
      const updated = await apiClient.updateProgress(currentBookId, toSave);
      if (isMountedRef.current && bookIdRef.current === currentBookId) {
        setProgress(updated);
        lastSaveRef.current = toSave;
      }
    } catch (err) {
      pendingUpdateRef.current = {
        ...toSave,
        ...(pendingUpdateRef.current ?? {}),
      };
      console.error('Failed to save progress:', err);
      throw err;
    }
  }, []);

  return {
    progress,
    isLoading,
    error,
    updateProgress,
    saveNow,
  };
}
