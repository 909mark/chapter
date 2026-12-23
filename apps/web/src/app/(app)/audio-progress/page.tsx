'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { AudioJobStatus } from '@chapter/types';
import { useAuth } from '@/lib/hooks/use-auth';
import { useAudioJobs, useCancelAudioJob } from '@/lib/hooks/use-audio-jobs';
import { AppNav } from '@/components/layout/AppNav';
import {
  AudioLines,
  Clock,
  Loader2,
  CheckCircle2,
  AlertCircle,
  SkipForward,
  XCircle,
  BookOpen,
} from 'lucide-react';

type StatusFilter = 'all' | AudioJobStatus;

const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'processing', label: 'Processing' },
  { value: 'done', label: 'Done' },
  { value: 'error', label: 'Error' },
  { value: 'skipped', label: 'Skipped' },
];

const STATUS_BADGE_STYLES: Record<
  AudioJobStatus,
  { bg: string; text: string; border: string; label: string }
> = {
  scheduled: {
    bg: 'bg-sky-500/15',
    text: 'text-sky-300',
    border: 'border-sky-500/30',
    label: 'Scheduled',
  },
  processing: {
    bg: 'bg-amber-500/15',
    text: 'text-amber-300',
    border: 'border-amber-500/30',
    label: 'Processing',
  },
  done: {
    bg: 'bg-emerald-500/15',
    text: 'text-emerald-300',
    border: 'border-emerald-500/30',
    label: 'Done',
  },
  error: {
    bg: 'bg-red-500/15',
    text: 'text-red-300',
    border: 'border-red-500/30',
    label: 'Error',
  },
  skipped: {
    bg: 'bg-zinc-500/15',
    text: 'text-zinc-300',
    border: 'border-zinc-500/30',
    label: 'Skipped',
  },
};

function StatusIcon({ status }: { status: AudioJobStatus }) {
  switch (status) {
    case 'scheduled':
      return <Clock className="w-3.5 h-3.5" />;
    case 'processing':
      return <Loader2 className="w-3.5 h-3.5 animate-spin" />;
    case 'done':
      return <CheckCircle2 className="w-3.5 h-3.5" />;
    case 'error':
      return <AlertCircle className="w-3.5 h-3.5" />;
    case 'skipped':
      return <SkipForward className="w-3.5 h-3.5" />;
  }
}

export default function AudioProgressPage() {
  const router = useRouter();
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const { data: jobs = [], isLoading, error } = useAudioJobs();
  const cancelJob = useCancelAudioJob();

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.push('/login');
    }
  }, [isAuthenticated, authLoading, router]);

  const counts = useMemo(() => {
    const map: Record<StatusFilter, number> = {
      all: jobs.length,
      scheduled: 0,
      processing: 0,
      done: 0,
      error: 0,
      skipped: 0,
    };
    for (const job of jobs) {
      if (job.status in map) {
        map[job.status]++;
      }
    }
    return map;
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    if (statusFilter === 'all') return jobs;
    return jobs.filter((job) => job.status === statusFilter);
  }, [jobs, statusFilter]);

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

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-6">
        <div className="bg-black/45 backdrop-blur-xl rounded-2xl p-6 border border-white/10">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div>
              <h1 className="text-xl font-semibold text-white">Audio Progress</h1>
              <p className="text-sm text-white/55 mt-0.5">
                Track background chapter-by-chapter audio generation jobs
              </p>
            </div>
          </div>

          {/* Status Filter Pills */}
          <div className="flex flex-wrap items-center gap-2 mb-6">
            {STATUS_FILTERS.map((filter) => {
              const isSelected = statusFilter === filter.value;
              return (
                <button
                  key={filter.value}
                  onClick={() => setStatusFilter(filter.value)}
                  className={`h-9 px-3.5 rounded-full text-xs font-medium transition-all flex items-center gap-1.5 border ${
                    isSelected
                      ? 'bg-white/15 text-white border-white/25'
                      : 'bg-white/5 text-white/60 border-white/10 hover:bg-white/10 hover:text-white/90'
                  }`}
                >
                  <span>{filter.label}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[11px] tabular-nums ${
                      isSelected ? 'bg-white/20 text-white' : 'bg-white/10 text-white/50'
                    }`}
                  >
                    {counts[filter.value]}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Content */}
          {isLoading ? (
            <div className="flex items-center justify-center py-16 text-white/60 gap-2">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading audio jobs...</span>
            </div>
          ) : error ? (
            <div className="text-center py-14 text-red-300">
              <AlertCircle className="w-8 h-8 mx-auto mb-2 opacity-80" />
              <p className="text-sm">
                {error instanceof Error ? error.message : 'Failed to load audio jobs'}
              </p>
            </div>
          ) : filteredJobs.length === 0 ? (
            <div className="text-center py-16 border border-dashed border-white/10 rounded-xl">
              <AudioLines className="w-10 h-10 text-white/30 mx-auto mb-3" />
              <p className="text-white/80 font-medium">
                {statusFilter === 'all'
                  ? 'No audio generation jobs yet'
                  : `No ${statusFilter} jobs`}
              </p>
              <p className="text-xs text-white/45 mt-1 max-w-sm mx-auto">
                Open a book from your library to queue chapter audio generation in the
                background.
              </p>
              <Link
                href="/library"
                className="inline-flex items-center gap-2 mt-4 h-9 px-4 rounded-full bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
              >
                <BookOpen className="w-3.5 h-3.5" />
                Go to Library
              </Link>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredJobs.map((job) => {
                const badge = STATUS_BADGE_STYLES[job.status] || STATUS_BADGE_STYLES.scheduled;
                const progressPercent =
                  job.totalChunks > 0
                    ? Math.min(100, Math.round((job.completedChunks / job.totalChunks) * 100))
                    : job.status === 'done'
                    ? 100
                    : 0;

                return (
                  <div
                    key={job.id}
                    className="rounded-xl bg-white/[0.04] border border-white/10 p-4 transition-colors hover:bg-white/[0.06]"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <Link
                          href={`/reader/${job.bookId}?chapterId=${encodeURIComponent(
                            job.chapterId
                          )}`}
                          title={job.book?.title || 'Book'}
                          className="block text-sm font-semibold text-white hover:text-amber-300 transition-colors truncate leading-snug"
                        >
                          {job.book?.title || 'Book'}
                        </Link>
                        <p
                          className="text-xs sm:text-sm text-white/70 truncate mt-0.5"
                          title={
                            job.chapter?.title ||
                            (job.chapter !== undefined
                              ? `Chapter ${job.chapter.index + 1}`
                              : `Chapter ${job.chapterId}`)
                          }
                        >
                          {job.chapter?.title ||
                            (job.chapter !== undefined
                              ? `Chapter ${job.chapter.index + 1}`
                              : `Chapter ${job.chapterId}`)}
                        </p>

                        <div className="flex items-center gap-x-3 gap-y-1 mt-2 text-xs text-white/45 flex-wrap">
                          <span>
                            Provider: <span className="text-white/65">{job.providerId}</span>
                          </span>
                          <span>
                            Voice: <span className="text-white/65">{job.voiceId}</span>
                          </span>
                          {job.createdAt && (
                            <span>
                              {new Date(job.createdAt).toLocaleString(undefined, {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${badge.bg} ${badge.text} ${badge.border}`}
                        >
                          <StatusIcon status={job.status} />
                          {badge.label}
                        </span>

                        {job.status === 'scheduled' && (
                          <button
                            type="button"
                            onClick={() => cancelJob.mutate(job.id)}
                            disabled={cancelJob.isPending}
                            className="h-7 px-2.5 rounded-lg border border-white/15 bg-white/5 hover:bg-red-500/20 hover:border-red-500/30 hover:text-red-300 text-white/65 text-xs font-medium transition-colors inline-flex items-center gap-1 disabled:opacity-50"
                            title="Cancel scheduled job"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Progress bar */}
                    {(job.totalChunks > 0 || job.status === 'processing') && (
                      <div className="mt-3">
                        <div className="flex items-center justify-between text-xs text-white/50 mb-1.5">
                          <span>
                            {job.completedChunks} / {job.totalChunks || '?'} chunks
                          </span>
                          <span className="tabular-nums">{progressPercent}%</span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${
                              job.status === 'error'
                                ? 'bg-red-400'
                                : job.status === 'done'
                                ? 'bg-emerald-400'
                                : 'bg-amber-400'
                            }`}
                            style={{ width: `${progressPercent}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Error details */}
                    {job.status === 'error' && job.errorMessage && (
                      <div className="mt-3 text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                        {job.errorMessage}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
