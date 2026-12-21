import type { AppSettings } from './types';

export function getBaseIntervalMs(
  settings: Pick<AppSettings, 'intervalValue' | 'intervalUnit'>
): number {
  const unitMs = settings.intervalUnit === 'seconds' ? 1000 : 60_000;
  return Math.max(1000, Math.round(settings.intervalValue * unitMs));
}

export function computeNextFire(
  settings: Pick<AppSettings, 'intervalValue' | 'intervalUnit' | 'alignToClock' | 'jitterPercent'>,
  fromMs: number
): { nextFireAt: number; durationMs: number } {
  const baseMs = getBaseIntervalMs(settings);

  if (settings.alignToClock) {
    // Align to wall-clock boundaries (e.g. :00, :15, :30, :45 for 15m)
    const nowDate = new Date(fromMs);
    const localMidnight = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate()
    ).getTime();
    const elapsedToday = fromMs - localMidnight;
    const nextSlotIndex = Math.floor(elapsedToday / baseMs) + 1;
    let target = localMidnight + nextSlotIndex * baseMs;

    // Avoid firing almost instantaneously if pressed right on the boundary
    if (target - fromMs < 1000) {
      target += baseMs;
    }

    return { nextFireAt: target, durationMs: target - fromMs };
  }

  let durationMs = baseMs;
  if (settings.jitterPercent > 0) {
    const ratio = settings.jitterPercent / 100;
    const delta = (Math.random() * 2 - 1) * ratio;
    durationMs = Math.max(1000, Math.round(baseMs * (1 + delta)));
  }

  return { nextFireAt: fromMs + durationMs, durationMs };
}

export function checkSessionLimitReached(
  settings: AppSettings,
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

export function formatCountdown(remainingMs: number, showSeconds: boolean): string {
  const clamped = Math.max(0, remainingMs);
  const totalSec = Math.ceil(clamped / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (!showSeconds && hrs === 0 && totalSec >= 60) {
    return `${Math.ceil(totalSec / 60)}m`;
  }
  if (!showSeconds && hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
