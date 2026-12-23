import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AudioGenerationJob, AudioJobStatus } from '@chapter/types';
import { apiClient } from '../api-client';

interface JobUpdatedPayload {
  jobId?: string;
  id?: string;
  bookId?: string;
  chapterId?: string;
  status?: AudioJobStatus;
  completedChunks?: number;
  totalChunks?: number;
  errorMessage?: string | null;
}

export function useEvents(enabled = true) {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const fallbackIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }

    const eventsUrl = apiClient.getEventsUrl();
    if (!eventsUrl) return;

    let isDisposed = false;
    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const startFallbackPolling = () => {
      if (fallbackIntervalRef.current) return;
      fallbackIntervalRef.current = setInterval(() => {
        queryClient.invalidateQueries({ queryKey: ['audio-jobs'] });
        queryClient.invalidateQueries({ queryKey: ['notifications'] });
      }, 15000);
    };

    const stopFallbackPolling = () => {
      if (fallbackIntervalRef.current) {
        clearInterval(fallbackIntervalRef.current);
        fallbackIntervalRef.current = null;
      }
    };

    const handleJobUpdated = (event: MessageEvent) => {
      try {
        const data: JobUpdatedPayload = JSON.parse(event.data);
        const targetId = data.jobId || data.id;
        if (targetId) {
          queryClient.setQueriesData<AudioGenerationJob[]>(
            { queryKey: ['audio-jobs'] },
            (existing) => {
              if (!Array.isArray(existing)) return existing;
              return existing.map((job) => {
                if (job.id !== targetId) return job;
                return {
                  ...job,
                  ...(data.status !== undefined ? { status: data.status } : {}),
                  ...(typeof data.completedChunks === 'number'
                    ? { completedChunks: data.completedChunks }
                    : {}),
                  ...(typeof data.totalChunks === 'number'
                    ? { totalChunks: data.totalChunks }
                    : {}),
                  ...(data.errorMessage !== undefined
                    ? { errorMessage: data.errorMessage }
                    : {}),
                };
              });
            }
          );
        }

        queryClient.invalidateQueries({ queryKey: ['audio-jobs'] });
        if (data.bookId) {
          queryClient.invalidateQueries({ queryKey: ['book-audio-status', data.bookId] });
        } else {
          queryClient.invalidateQueries({ queryKey: ['book-audio-status'] });
        }
        if (data.bookId && data.chapterId) {
          queryClient.invalidateQueries({
            queryKey: ['audio-chunks', data.bookId, data.chapterId],
          });
        }
      } catch {
        queryClient.invalidateQueries({ queryKey: ['audio-jobs'] });
        queryClient.invalidateQueries({ queryKey: ['book-audio-status'] });
      }
    };

    const handleNotificationCreated = () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    };

    const connect = () => {
      if (isDisposed) return;

      const url = apiClient.getEventsUrl();
      if (!url) return;

      eventSource = new EventSource(url);

      eventSource.onopen = () => {
        if (isDisposed) return;
        setConnected(true);
        stopFallbackPolling();
      };

      eventSource.addEventListener('tts.job.updated', handleJobUpdated as EventListener);
      eventSource.addEventListener('notification.created', handleNotificationCreated as EventListener);

      // Also support generic message envelopes ({ type, data })
      eventSource.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data);
          if (parsed?.type === 'tts.job.updated') {
            handleJobUpdated({ ...event, data: JSON.stringify(parsed.data ?? parsed) } as MessageEvent);
          } else if (parsed?.type === 'notification.created') {
            handleNotificationCreated();
          }
        } catch {
          // Ignore keepalive or non-JSON messages
        }
      };

      eventSource.onerror = () => {
        if (isDisposed) return;
        setConnected(false);
        startFallbackPolling();

        if (eventSource && eventSource.readyState === EventSource.CLOSED) {
          eventSource.close();
          eventSource = null;
          reconnectTimer = setTimeout(connect, 5000);
        }
      };
    };

    connect();

    return () => {
      isDisposed = true;
      stopFallbackPolling();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
      if (eventSource) {
        eventSource.close();
      }
    };
  }, [enabled, queryClient]);

  return { connected };
}
