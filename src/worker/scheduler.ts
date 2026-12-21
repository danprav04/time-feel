import { MINDFUL_PROMPTS } from '../constants';
import type { SyncSettingsPayload } from './types';

export const MIN_PUSH_INTERVAL_MS = 15_000;

export function getBaseIntervalMs(settings: Pick<SyncSettingsPayload, 'intervalValue' | 'intervalUnit'>): number {
  const unitMs = settings.intervalUnit === 'seconds' ? 1000 : 60_000;
  return Math.max(MIN_PUSH_INTERVAL_MS, Math.round(settings.intervalValue * unitMs));
}

export function formatIntervalLabel(settings: Pick<SyncSettingsPayload, 'intervalValue' | 'intervalUnit'>): string {
  return settings.intervalUnit === 'seconds'
    ? `${settings.intervalValue}s`
    : `${settings.intervalValue}m`;
}

export function getLocalHourMinute(date: Date, timeZone: string, offsetMinutes: number): {
  hour: number;
  minute: number;
  formatted: string;
} {
  try {
    if (timeZone) {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(date);
      const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
      const minPart = parts.find((p) => p.type === 'minute')?.value ?? '00';
      const hour = Number(hourPart) % 24;
      const minute = Number(minPart);
      return {
        hour,
        minute,
        formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      };
    }
  } catch {
    // Invalid timezone string — fall back to numeric offset
  }
  const shifted = new Date(date.getTime() - offsetMinutes * 60_000);
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return {
    hour,
    minute,
    formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function isWithinQuietHours(settings: SyncSettingsPayload, now: Date): boolean {
  if (!settings.quietHoursEnabled) return false;
  const parse = (hhmm: string): number | null => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  };
  const start = parse(settings.quietStart);
  const end = parse(settings.quietEnd);
  if (start === null || end === null || start === end) return false;

  const { hour, minute } = getLocalHourMinute(now, settings.timezone, settings.timezoneOffsetMinutes);
  const cur = hour * 60 + minute;
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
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

export function buildPushBody(
  settings: SyncSettingsPayload,
  count: number,
  elapsedMs: number,
  now: Date
): string {
  const { formatted } = getLocalHourMinute(now, settings.timezone, settings.timezoneOffsetMinutes);
  if (settings.messageMode === 'time_only') {
    return `It's ${formatted} · ${formatIntervalLabel(settings)} interval`;
  }
  if (settings.messageMode === 'mindful') {
    const prompt = MINDFUL_PROMPTS[(count - 1) % MINDFUL_PROMPTS.length] ?? MINDFUL_PROMPTS[0];
    return `${formatted} — ${prompt}`;
  }
  const template = settings.customMessage.trim() || '{time} · Interval chime';
  return template
    .replace(/\{time\}/g, formatted)
    .replace(/\{count\}/g, String(count))
    .replace(/\{elapsed\}/g, formatElapsed(elapsedMs))
    .replace(/\{interval\}/g, formatIntervalLabel(settings));
}

export function computeNextFire(
  settings: SyncSettingsPayload,
  fromMs: number
): { nextFireAt: number; durationMs: number } {
  const baseMs = getBaseIntervalMs(settings);

  if (settings.alignToClock) {
    // Align to local wall-clock slots using user's timezone offset at `fromMs`
    const nowDate = new Date(fromMs);
    const localOffsetMs = getEffectiveOffsetMs(nowDate, settings.timezone, settings.timezoneOffsetMinutes);
    const localMs = fromMs + localOffsetMs;
    const msIntoDay = ((localMs % 86_400_000) + 86_400_000) % 86_400_000;
    const nextSlotInDay = (Math.floor(msIntoDay / baseMs) + 1) * baseMs;
    let delta = nextSlotInDay - msIntoDay;
    if (delta < 1000) delta += baseMs;
    return { nextFireAt: fromMs + delta, durationMs: delta };
  }

  let durationMs = baseMs;
  if (settings.jitterPercent > 0) {
    const ratio = settings.jitterPercent / 100;
    const randomBytes = new Uint32Array(1);
    crypto.getRandomValues(randomBytes);
    const unit = randomBytes[0] / 0xffffffff;
    const delta = (unit * 2 - 1) * ratio;
    durationMs = Math.max(MIN_PUSH_INTERVAL_MS, Math.round(baseMs * (1 + delta)));
  }

  return { nextFireAt: fromMs + durationMs, durationMs };
}

function getEffectiveOffsetMs(date: Date, timeZone: string, fallbackOffsetMinutes: number): number {
  try {
    if (timeZone) {
      const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
      const tzDate = new Date(date.toLocaleString('en-US', { timeZone }));
      return tzDate.getTime() - utcDate.getTime();
    }
  } catch {
    // ignore
  }
  return -fallbackOffsetMinutes * 60_000;
}

export function checkSessionLimitReached(
  settings: SyncSettingsPayload,
  chimeCount: number,
  startedAt: number | null,
  now: number
): boolean {
  switch (settings.sessionLimit) {
    case 'none':
      return false;
    case 'count_5':
      return chimeCount >= 5;
    case 'count_10':
      return chimeCount >= 10;
    case 'count_20':
      return chimeCount >= 20;
    case 'min_30':
      return startedAt !== null && now - startedAt >= 30 * 60_000;
    case 'min_60':
      return startedAt !== null && now - startedAt >= 60 * 60_000;
    case 'min_120':
      return startedAt !== null && now - startedAt >= 120 * 60_000;
  }
}
