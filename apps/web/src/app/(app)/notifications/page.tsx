'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/hooks/use-auth';
import {
  useNotifications,
  useMarkNotificationRead,
  useMarkAllNotificationsRead,
} from '@/lib/hooks/use-notifications';
import { AppNav } from '@/components/layout/AppNav';
import {
  Bell,
  CheckCheck,
  Check,
  CheckCircle2,
  AlertCircle,
  BookOpen,
  Loader2,
} from 'lucide-react';

function formatRelativeTime(dateInput: string | Date) {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const diffMs = Date.now() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function NotificationsPage() {
  const router = useRouter();
  const { isAuthenticated, isLoading: authLoading } = useAuth();

  const { notifications, unreadCount, isLoading, error } = useNotifications(isAuthenticated);
  const markRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.push('/login');
    }
  }, [isAuthenticated, authLoading, router]);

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

      <main className="max-w-3xl mx-auto px-4 sm:px-6 py-6">
        <div className="bg-black/45 backdrop-blur-xl rounded-2xl p-6 border border-white/10">
          <div className="flex items-center justify-between gap-4 mb-6">
            <div>
              <h1 className="text-xl font-semibold text-white">Notifications</h1>
              <p className="text-sm text-white/55 mt-0.5">
                {unreadCount > 0
                  ? `${unreadCount} unread notification${unreadCount === 1 ? '' : 's'}`
                  : 'All caught up'}
              </p>
            </div>

            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
                className="h-9 px-4 rounded-full border border-white/15 bg-white/5 hover:bg-white/10 text-white/85 text-xs font-medium transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <CheckCheck className="w-4 h-4" />
                Mark all read
              </button>
            )}
          </div>

          {isLoading ? (
            <div className="flex items-center justify-center py-16 text-white/60 gap-2">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-sm">Loading notifications...</span>
            </div>
          ) : error ? (
            <div className="text-center py-14 text-red-300">
              <AlertCircle className="w-8 h-8 mx-auto mb-2 opacity-80" />
              <p className="text-sm">
                {error instanceof Error ? error.message : 'Failed to load notifications'}
              </p>
            </div>
          ) : notifications.length === 0 ? (
            <div className="text-center py-16 border border-dashed border-white/10 rounded-xl">
              <Bell className="w-10 h-10 text-white/30 mx-auto mb-3" />
              <p className="text-white/80 font-medium">No notifications yet</p>
              <p className="text-xs text-white/45 mt-1">
                You&apos;ll be notified here when chapter audio generation completes or fails.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {notifications.map((item) => {
                const isUnread = !item.readAt;
                const isError = item.type === 'tts_job_error';
                const meta = (item.metadata || {}) as {
                  bookId?: string;
                  chapterId?: string;
                };
                const readerHref = meta.bookId
                  ? `/reader/${meta.bookId}${
                      meta.chapterId
                        ? `?chapterId=${encodeURIComponent(meta.chapterId)}`
                        : ''
                    }`
                  : null;

                return (
                  <div
                    key={item.id}
                    className={`rounded-xl p-4 border transition-colors ${
                      isUnread
                        ? 'bg-white/[0.08] border-amber-500/30'
                        : 'bg-white/[0.03] border-white/10'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
                          isError
                            ? 'bg-red-500/15 text-red-400'
                            : 'bg-emerald-500/15 text-emerald-400'
                        }`}
                      >
                        {isError ? (
                          <AlertCircle className="w-4 h-4" />
                        ) : (
                          <CheckCircle2 className="w-4 h-4" />
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          {isUnread && (
                            <span
                              className="w-2 h-2 rounded-full bg-amber-400 shrink-0"
                              aria-label="Unread"
                            />
                          )}
                          <h2 className="text-sm font-semibold text-white truncate">
                            {item.title}
                          </h2>
                          <span className="text-xs text-white/40 ml-auto shrink-0">
                            {formatRelativeTime(item.createdAt)}
                          </span>
                        </div>

                        <p className="text-sm text-white/70 mt-1 leading-relaxed">
                          {item.body}
                        </p>

                        <div className="flex items-center gap-3 mt-3">
                          {readerHref && (
                            <Link
                              href={readerHref}
                              onClick={() => {
                                if (isUnread) {
                                  markRead.mutate(item.id);
                                }
                              }}
                              className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 hover:text-amber-300 transition-colors"
                            >
                              <BookOpen className="w-3.5 h-3.5" />
                              Open in Reader
                            </Link>
                          )}

                          {isUnread && (
                            <button
                              type="button"
                              onClick={() => markRead.mutate(item.id)}
                              disabled={markRead.isPending}
                              className="inline-flex items-center gap-1 text-xs font-medium text-white/55 hover:text-white/90 transition-colors disabled:opacity-50"
                            >
                              <Check className="w-3.5 h-3.5" />
                              Mark as read
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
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
