import { MINDFUL_PROMPTS, VIBRATION_PATTERNS } from './constants';
import type { AppSettings, VibrationMode } from './types';

export type PermState = NotificationPermission | 'unsupported';

export function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function getNotificationPermission(): PermState {
  if (!isNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<PermState> {
  if (!isNotificationSupported()) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function isIOSNonStandalone(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  return isIOS && !standalone;
}

export function formatClockTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${secs}s`;
}

export function formatIntervalLabel(settings: Pick<AppSettings, 'intervalValue' | 'intervalUnit'>): string {
  const v = settings.intervalValue;
  if (settings.intervalUnit === 'seconds') return `${v}s`;
  return `${v}m`;
}

export function buildNotificationBody(
  settings: AppSettings,
  count: number,
  elapsedMs: number,
  now: Date
): string {
  const time = formatClockTime(now);
  if (settings.messageMode === 'time_only') {
    return `It's ${time} · ${formatIntervalLabel(settings)} interval`;
  }
  if (settings.messageMode === 'mindful') {
    const prompt = MINDFUL_PROMPTS[(count - 1) % MINDFUL_PROMPTS.length] ?? MINDFUL_PROMPTS[0];
    return `${time} — ${prompt}`;
  }

  const template = settings.customMessage.trim() || '{time} · Interval chime';
  return template
    .replace(/\{time\}/g, time)
    .replace(/\{count\}/g, String(count))
    .replace(/\{elapsed\}/g, formatElapsed(elapsedMs))
    .replace(/\{interval\}/g, formatIntervalLabel(settings));
}

export function triggerVibration(mode: VibrationMode): void {
  if (mode === 'off') return;
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(VIBRATION_PATTERNS[mode]);
    } catch {
      // Ignored on unsupported devices
    }
  }
}

export interface DispatchOptions {
  title: string;
  body: string;
  silent: boolean;
  vibration: VibrationMode;
  requireInteraction: boolean;
  tag?: string;
}

export async function dispatchSystemNotification(opts: DispatchOptions): Promise<boolean> {
  if (!isNotificationSupported() || Notification.permission !== 'granted') {
    return false;
  }

  const baseOptions: NotificationOptions = {
    body: opts.body,
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: opts.tag ?? 'time-feel-chime',
    silent: opts.silent,
    requireInteraction: opts.requireInteraction,
  };

  const extendedOptions: NotificationOptions & {
    renotify?: boolean;
    vibrate?: number[];
    actions?: Array<{ action: string; title: string }>;
  } = {
    ...baseOptions,
    actions: [
      { action: 'snooze', title: '+1m Snooze' },
      { action: 'pause', title: 'Pause' },
    ],
  };

  // Chrome rejects notifications that set both `silent: true` and `vibrate`,
  // and combining `renotify: true` with `silent: true` can misbehave on Android.
  if (!opts.silent) {
    extendedOptions.renotify = true;
    if (opts.vibration !== 'off') {
      extendedOptions.vibrate = VIBRATION_PATTERNS[opts.vibration];
    }
  }

  // Prefer Service Worker notifications (required on Android Chrome, supports actions & background)
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.active) {
        if (!opts.tag || opts.tag.startsWith('time-feel-chime')) {
          try {
            const existing = await reg.getNotifications();
            for (const n of existing) {
              if (typeof n.tag === 'string' && n.tag.startsWith('time-feel-chime')) {
                n.close();
              }
            }
          } catch {
            // ignore
          }
        }
        try {
          await reg.showNotification(opts.title, extendedOptions);
          return true;
        } catch {
          // Some browsers reject actions/vibrate; retry with minimal options
          await reg.showNotification(opts.title, baseOptions);
          return true;
        }
      }
    } catch {
      // Fall through to window.Notification
    }
  }

  try {
    const n = new Notification(opts.title, baseOptions);
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

export function isWithinQuietHours(settings: AppSettings, now: Date): boolean {
  if (!settings.quietHoursEnabled) return false;
  const parse = (hhmm: string): number | null => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  };
  const start = parse(settings.quietStart);
  const end = parse(settings.quietEnd);
  if (start === null || end === null || start === end) return false;

  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  // Overnight range, e.g., 22:00 -> 08:00
  return cur >= start || cur < end;
}
