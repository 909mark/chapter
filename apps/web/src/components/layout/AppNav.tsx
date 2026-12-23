'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BookOpen, AudioLines, Bell, Settings } from 'lucide-react';
import { useAuth } from '@/lib/hooks/use-auth';
import { useNotifications } from '@/lib/hooks/use-notifications';
import { useAudioJobs } from '@/lib/hooks/use-audio-jobs';
import { useEvents } from '@/lib/hooks/use-events';

interface AppNavProps {
  rightActions?: React.ReactNode;
  subBar?: React.ReactNode;
  fixed?: boolean;
  visible?: boolean;
}

const NAV_ITEMS = [
  { href: '/library', label: 'Library', icon: BookOpen },
  { href: '/audio-progress', label: 'Audio Progress', icon: AudioLines },
  { href: '/notifications', label: 'Notifications', icon: Bell },
  { href: '/settings', label: 'Settings', icon: Settings },
] as const;

export function AppNav({
  rightActions,
  subBar,
  fixed = false,
  visible = true,
}: AppNavProps) {
  const pathname = usePathname();
  const { isAuthenticated, logout } = useAuth();

  // Keep realtime SSE updates active across all top-level app pages
  useEvents(isAuthenticated);

  const { unreadCount } = useNotifications(isAuthenticated);
  const { data: jobs } = useAudioJobs();
  const activeJobCount = (jobs ?? []).filter(
    (j) => j.status === 'scheduled' || j.status === 'processing'
  ).length;

  const positionClass = fixed
    ? `fixed top-0 left-0 right-0 z-20 transition-all duration-300 ease-out ${
        visible ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0'
      }`
    : 'sticky top-0 z-20';

  return (
    <header
      className={`${positionClass} bg-gradient-to-b from-black/75 via-black/55 to-black/30 backdrop-blur-xl border-b border-white/10`}
    >
      <div className="max-w-[1400px] mx-auto px-[1.5rem] md:px-[3rem] py-3">
        <div className="flex items-center justify-between gap-4">
          {/* Navigation Tabs */}
          <nav
            aria-label="Main navigation"
            className="flex items-center gap-1 sm:gap-1.5 overflow-x-auto no-scrollbar"
          >
            {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
              const isActive = pathname === href || pathname?.startsWith(`${href}/`);
              const isNotifications = href === '/notifications';
              const isAudioProgress = href === '/audio-progress';

              return (
                <Link
                  key={href}
                  href={href}
                  className={`relative flex items-center gap-2 h-10 px-3 sm:px-4 rounded-full text-sm font-medium transition-all duration-200 whitespace-nowrap ${
                    isActive
                      ? 'bg-white/15 text-white border border-white/15 shadow-sm'
                      : 'text-white/60 hover:text-white/90 hover:bg-white/5 border border-transparent'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="hidden sm:inline">{label}</span>

                  {isAudioProgress && activeJobCount > 0 && (
                    <span
                      className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-amber-500/90 text-[11px] font-semibold text-black tabular-nums"
                      title={`${activeJobCount} active audio generation job(s)`}
                    >
                      {activeJobCount > 99 ? '99+' : activeJobCount}
                    </span>
                  )}

                  {isNotifications && unreadCount > 0 && (
                    <span
                      className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-red-500 text-[11px] font-semibold text-white tabular-nums"
                      aria-label={`${unreadCount} unread notifications`}
                    >
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                  )}
                </Link>
              );
            })}
          </nav>

          {/* Right actions + Sign out */}
          <div className="flex items-center gap-2.5 shrink-0">
            {rightActions}
            <button
              onClick={logout}
              className="h-10 px-4 sm:px-5 rounded-full bg-white/5 hover:bg-white/10 text-white/90 text-sm font-medium transition-all duration-200 hover:scale-105 active:scale-95 hidden sm:flex items-center"
            >
              Sign out
            </button>
          </div>
        </div>

        {subBar && <div className="mt-3">{subBar}</div>}
      </div>
    </header>
  );
}
