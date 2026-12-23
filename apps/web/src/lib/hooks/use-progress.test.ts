import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useProgress } from './use-progress';
import { apiClient } from '../api-client';

describe('useProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(apiClient, 'getProgress').mockResolvedValue({
      bookId: 'book-1',
      chapterIndex: 0,
      paragraphIndex: 0,
      charPosition: 0,
      percentage: 0,
      scrollPosition: 0,
      audioTimestamp: 0,
      audioChunkId: 'chunk-0',
      mode: 'audio',
      lastReadAt: new Date().toISOString(),
    });
    vi.spyOn(apiClient, 'updateProgress').mockImplementation(async (bookId, data) => ({
      bookId,
      chapterIndex: data.chapterIndex ?? 0,
      paragraphIndex: data.paragraphIndex ?? 0,
      charPosition: data.charPosition ?? 0,
      percentage: data.percentage ?? 0,
      scrollPosition: data.scrollPosition ?? 0,
      audioTimestamp: data.audioTimestamp ?? 0,
      audioChunkId: data.audioChunkId,
      mode: data.mode ?? 'audio',
      lastReadAt: new Date().toISOString(),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not starve the 5s autosave timer during continuous playback updates', async () => {
    const { result } = renderHook(() => useProgress('book-1'));

    // Resolve initial getProgress
    await act(async () => {
      await Promise.resolve();
    });

    // Emit continuous playback updates every 100ms for 5.2 seconds
    for (let i = 1; i <= 52; i++) {
      act(() => {
        result.current.updateProgress({
          chapterIndex: 0,
          audioTimestamp: i * 0.1,
          audioChunkId: 'chunk-0',
          mode: 'audio',
        });
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });
    }

    // Autosave MUST have fired at the 5-second mark instead of being starved!
    expect(apiClient.updateProgress).toHaveBeenCalledTimes(1);
    expect(apiClient.updateProgress).toHaveBeenCalledWith(
      'book-1',
      expect.objectContaining({
        chapterIndex: 0,
        audioChunkId: 'chunk-0',
        mode: 'audio',
      })
    );
  });
});
