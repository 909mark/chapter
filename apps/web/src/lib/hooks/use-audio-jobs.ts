import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AudioJobStatus } from '@chapter/types';
import { apiClient } from '../api-client';

export function useAudioJobs(filters?: { bookId?: string; status?: AudioJobStatus }) {
  return useQuery({
    queryKey: ['audio-jobs', filters?.bookId ?? null, filters?.status ?? null],
    queryFn: () => apiClient.getAudioJobs(filters),
    refetchInterval: (query) => {
      const jobs = query.state.data;
      if (!jobs) return false;
      const hasActive = jobs.some((j) => j.status === 'scheduled' || j.status === 'processing');
      // Active 2.5s polling while any job is scheduled/processing so progress never looks frozen
      return hasActive ? 2500 : false;
    },
  });
}

export function useCreateAudioJobs() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (params: {
      bookId: string;
      chapterIds: string[];
      providerId?: string;
      voiceId?: string;
      settings?: Record<string, unknown>;
    }) => apiClient.createAudioJobs(params),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['audio-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['book-audio-status', variables.bookId] });
    },
  });
}

export function useCancelAudioJob() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (jobId: string) => apiClient.cancelAudioJob(jobId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['audio-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['book-audio-status'] });
    },
  });
}
