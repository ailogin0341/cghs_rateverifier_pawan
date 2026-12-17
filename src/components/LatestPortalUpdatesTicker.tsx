import React, { useEffect, useState } from 'react';
import { Megaphone } from 'lucide-react';
import type { PublicPortalUpdateItem } from '../types/cghs';
import { safeParseJsonResponse } from '../utils/safeJson';

const UPDATES_EVENT_NAME = 'cisf:portal-updates-changed';
const UPDATES_CHANNEL_NAME = 'cisf-portal-updates';

export function notifyPortalUpdatesChanged(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event(UPDATES_EVENT_NAME));
  } catch {
    // ignore DOM event errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(UPDATES_CHANNEL_NAME);
      ch.postMessage({ updatedAt: Date.now() });
      ch.close();
    } catch {
      // ignore BroadcastChannel errors
    }
  }
}

interface LatestPortalUpdatesTickerProps {
  /** Optional preview items for Admin Portal Updates preview mode only */
  previewUpdates?: PublicPortalUpdateItem[];
}

export function LatestPortalUpdatesTicker({ previewUpdates }: LatestPortalUpdatesTickerProps) {
  const isPreview = Array.isArray(previewUpdates);
  const [updates, setUpdates] = useState<PublicPortalUpdateItem[]>(previewUpdates || []);
  const [isPaused, setIsPaused] = useState(false);

  useEffect(() => {
    if (isPreview) {
      setUpdates(previewUpdates || []);
      return;
    }

    let active = true;

    const loadUpdates = async () => {
      try {
        const resp = await fetch('/api/public/portal-updates', { cache: 'no-store' });
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          updates?: PublicPortalUpdateItem[];
        }>(resp);
        if (!active) return;

        if (resp.ok && isJson && data?.ok && Array.isArray(data.updates)) {
          setUpdates(data.updates.slice(0, 5));
        } else {
          setUpdates([]);
        }
      } catch {
        if (active) setUpdates([]);
      }
    };

    void loadUpdates();

    const onRefresh = () => {
      void loadUpdates();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadUpdates();
      }
    };

    window.addEventListener('focus', onRefresh);
    window.addEventListener(UPDATES_EVENT_NAME, onRefresh);
    document.addEventListener('visibilitychange', onVisibility);

    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadUpdates();
      }
    }, 30000);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(UPDATES_CHANNEL_NAME);
        channel.onmessage = () => {
          void loadUpdates();
        };
      } catch {
        channel = null;
      }
    }

    return () => {
      active = false;
      window.removeEventListener('focus', onRefresh);
      window.removeEventListener(UPDATES_EVENT_NAME, onRefresh);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(pollId);
      if (channel) channel.close();
    };
  }, [isPreview, previewUpdates]);

  const hasPublishedUpdates = updates.length > 0;

  const displayItems: Array<{
    id: string;
    title: string;
    publishedDateLabel?: string;
    isNew: boolean;
  }> = hasPublishedUpdates
    ? updates
    : [
        {
          id: 'portal-welcome-fallback',
          title:
            'Welcome to CISF Medical Claim Portal — Track your medical claims online and stay informed.',
          isNew: false,
        },
      ];

  // Repeat inside each half so short lists seamlessly span desktop viewports with zero blank gaps
  const segmentRepeatCount = Math.max(1, Math.ceil(6 / displayItems.length));
  const segmentItems: typeof displayItems = [];
  for (let i = 0; i < segmentRepeatCount; i++) {
    segmentItems.push(...displayItems);
  }

  const speedClass =
    segmentItems.length > 14
      ? 'cisf-writer-marquee-track-lg'
      : segmentItems.length > 7
        ? 'cisf-writer-marquee-track-md'
        : '';

  const renderSegment = (prefix: string, ariaHidden?: boolean) => (
    <div className="flex items-center shrink-0" aria-hidden={ariaHidden || undefined}>
      {segmentItems.map((item, idx) => (
        <span
          key={`${prefix}-${item.id}-${idx}`}
          className="inline-flex items-center whitespace-nowrap shrink-0 text-xs sm:text-[13px]"
        >
          <span className="inline-flex items-center gap-2">
            {item.isNew && !/^new\b/i.test(item.title) && (
              <span className="cisf-new-badge-blink inline-flex items-center px-1.5 py-0.5 rounded bg-[#FFD21F] text-[#082653] text-[9px] sm:text-[10px] font-extrabold tracking-wider uppercase leading-none shrink-0">
                NEW
              </span>
            )}
            <span className="font-semibold text-white">{item.title}</span>
            {item.publishedDateLabel && (
              <span className="text-[11px] font-medium text-blue-200/90 tabular-nums">
                ({item.publishedDateLabel})
              </span>
            )}
          </span>
          <span className="text-[#FFD21F] mx-4 sm:mx-6 select-none font-extrabold" aria-hidden="true">
            •
          </span>
        </span>
      ))}
    </div>
  );

  return (
    <section
      aria-label="Latest Portal Updates"
      className="w-full max-w-full"
    >
      <div className="h-[34px] sm:h-[36px] w-full max-w-full rounded-xl border border-[#FFD21F]/65 bg-gradient-to-r from-[#061A3A] via-[#0B2D63] to-[#061A3A] shadow-xs overflow-hidden flex items-center">
        {/* Fixed Left Label */}
        <div className="shrink-0 z-10 h-full px-3 sm:px-4 bg-[#05142E] border-r-2 border-[#FFD21F] flex items-center gap-2">
          <Megaphone className="w-3.5 h-3.5 text-[#FFD21F] shrink-0" />
          <span className="font-display text-[10.5px] sm:text-xs font-extrabold tracking-wider text-[#FFD21F] uppercase whitespace-nowrap">
            LATEST UPDATES
          </span>
        </div>

        {/* Continuous Right-to-Left Infinite Scrolling Viewport */}
        <div
          className="cisf-writer-marquee-viewport flex-1 min-w-0 h-full overflow-hidden flex items-center relative select-none"
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
          onTouchStart={() => setIsPaused(true)}
          onTouchEnd={() => setIsPaused(false)}
          onTouchCancel={() => setIsPaused(false)}
        >
          <div
            className="pointer-events-none absolute inset-y-0 left-0 w-4 sm:w-6 bg-gradient-to-r from-[#061A3A] to-transparent z-10"
            aria-hidden="true"
          />
          <div
            className="pointer-events-none absolute inset-y-0 right-0 w-4 sm:w-6 bg-gradient-to-l from-[#061A3A] to-transparent z-10"
            aria-hidden="true"
          />
          <div
            className={`cisf-writer-marquee-track ${speedClass} ${isPaused ? 'is-paused' : ''}`}
          >
            {renderSegment('primary')}
            {renderSegment('duplicate', true)}
          </div>
        </div>
      </div>
    </section>
  );
}
