import { Capacitor } from '@capacitor/core';
import {
  LocalNotifications,
  type ActionPerformed,
  type Channel,
  type LocalNotificationSchema,
} from '@capacitor/local-notifications';
import { ACCENTS, SOUND_CATALOG } from './constants';
import { buildNotificationBody, formatIntervalLabel, isWithinQuietHours, type PermState } from './notifications';
import { checkSessionLimitReached, computeNextFire } from './scheduler';
import type { AppSettings, SoundId, TimerSnapshot } from './types';

const ACTION_TYPE_ID = 'TIME_FEEL_ACTIONS';
const BASE_CHIME_ID = 1001;
const BATCH_SIZE = 48;
const TEST_NOTIFICATION_ID = 9001;
const MAX_QUIET_SCAN_STEPS = 120;

const CHIME_IDS = Array.from({ length: BATCH_SIZE }, (_, i) => ({ id: BASE_CHIME_ID + i }));

const BUILTIN_SOUND_IDS: Exclude<SoundId, 'custom'>[] = [
  'bowl',
  'chime',
  'bell',
  'woodblock',
  'double',
  'horizon',
  'tick',
];

export const NATIVE_CHANNEL_PREFIX = 'time_feel_';
export const NATIVE_SILENT_CHANNEL = 'time_feel_silent';
export const NATIVE_OS_DEFAULT_CHANNEL = 'time_feel_os_default';

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getNativeChannelForSettings(settings: Pick<AppSettings, 'muted' | 'deliveryMode' | 'soundId'>): {
  channelId: string;
  sound?: string;
} {
  if (settings.muted || settings.deliveryMode === 'banner_only') {
    return { channelId: NATIVE_SILENT_CHANNEL };
  }
  if (settings.deliveryMode === 'os_default') {
    return { channelId: NATIVE_OS_DEFAULT_CHANNEL };
  }
  const effectiveSound: Exclude<SoundId, 'custom'> =
    settings.soundId === 'custom' ? 'bowl' : settings.soundId;
  return {
    channelId: `${NATIVE_CHANNEL_PREFIX}${effectiveSound}`,
    sound: `${NATIVE_CHANNEL_PREFIX}${effectiveSound}.wav`,
  };
}

function getAccentHex(accentId: AppSettings['accent']): string {
  return (ACCENTS.find((a) => a.id === accentId) ?? ACCENTS[0]).hex;
}

function mapPermission(state: string | undefined): PermState {
  if (state === 'granted') return 'granted';
  if (state === 'denied') return 'denied';
  return 'default';
}

export async function getNativeNotificationPermission(): Promise<PermState> {
  if (!isNativeAndroid()) return 'unsupported';
  try {
    const res = await LocalNotifications.checkPermissions();
    return mapPermission(res.display);
  } catch {
    return 'default';
  }
}

export async function requestNativeNotificationPermission(): Promise<PermState> {
  if (!isNativeAndroid()) return 'unsupported';
  try {
    const res = await LocalNotifications.requestPermissions();
    return mapPermission(res.display);
  } catch {
    return 'default';
  }
}

export interface NativeNotificationExtra {
  type: 'chime' | 'test';
  count?: number;
  fireAt?: number;
  nextFireAt?: number | null;
  durationMs?: number;
  body?: string;
  title?: string;
  intervalLabel?: string;
  sessionComplete?: boolean;
}

export interface NativeHandlers {
  onReceived: (extra: NativeNotificationExtra) => void;
  onAction: (actionId: string) => void;
}

let initialized = false;

export async function ensureNativeChannels(): Promise<void> {
  if (!isNativeAndroid()) return;

  const channels: Channel[] = BUILTIN_SOUND_IDS.map((soundId) => {
    const meta = SOUND_CATALOG.find((s) => s.id === soundId);
    return {
      id: `${NATIVE_CHANNEL_PREFIX}${soundId}`,
      name: meta?.label ?? soundId,
      description: meta?.tagline ?? 'Time Feel interval chime',
      importance: 4, // IMPORTANCE_HIGH — heads-up banner + sound even when locked
      visibility: 1, // VISIBILITY_PUBLIC
      sound: `${NATIVE_CHANNEL_PREFIX}${soundId}.wav`,
      vibration: true,
      lights: true,
      lightColor: '#6366F1',
    };
  });

  channels.push({
    id: NATIVE_OS_DEFAULT_CHANNEL,
    name: 'Default Phone Sound',
    description: 'Uses your phone default notification sound',
    importance: 4,
    visibility: 1,
    vibration: true,
    lights: true,
    lightColor: '#6366F1',
  });

  channels.push({
    id: NATIVE_SILENT_CHANNEL,
    name: 'Silent Banner',
    description: 'Visual banner only with no sound or vibration',
    importance: 2, // IMPORTANCE_LOW — silent on Android 8+
    visibility: 1,
    vibration: false,
  });

  for (const ch of channels) {
    try {
      await LocalNotifications.createChannel(ch);
    } catch {
      // Ignore individual channel errors so remaining channels still register
    }
  }
}

export async function initNativeNotifications(handlers: NativeHandlers): Promise<void> {
  if (!isNativeAndroid() || initialized) return;
  initialized = true;

  await ensureNativeChannels();

  try {
    await LocalNotifications.registerActionTypes({
      types: [
        {
          id: ACTION_TYPE_ID,
          actions: [
            { id: 'snooze', title: '+1m Snooze' },
            { id: 'pause', title: 'Pause' },
          ],
        },
      ],
    });
  } catch {
    // Action types optional if OS rejects
  }

  await LocalNotifications.addListener(
    'localNotificationReceived',
    (notification: LocalNotificationSchema) => {
      const extra = notification.extra as NativeNotificationExtra | undefined;
      if (extra) {
        handlers.onReceived(extra);
      }
    }
  );

  await LocalNotifications.addListener(
    'localNotificationActionPerformed',
    (event: ActionPerformed) => {
      handlers.onAction(event.actionId);
    }
  );
}

export async function cancelNativeChimes(): Promise<void> {
  if (!isNativeAndroid()) return;
  try {
    await LocalNotifications.cancel({ notifications: CHIME_IDS });
  } catch {
    // Ignore if none pending
  }
}

export async function syncNativeSchedule(
  timer: TimerSnapshot,
  settings: AppSettings
): Promise<{ ok: boolean; exactWarning?: boolean }> {
  if (!isNativeAndroid()) return { ok: false };

  await cancelNativeChimes();

  if (!timer.running || timer.nextFireAt === null || settings.deliveryMode === 'sound_only') {
    return { ok: true };
  }

  const perm = await getNativeNotificationPermission();
  if (perm !== 'granted') {
    return { ok: false };
  }

  const now = Date.now();
  const startedAt = timer.startedAt ?? now;
  const { channelId, sound } = getNativeChannelForSettings(settings);
  const title = (settings.notificationTitle || 'Time Check').trim();
  const iconColor = getAccentHex(settings.accent);
  const intervalLabel = formatIntervalLabel(settings);

  interface PlannedChime {
    fireAt: number;
    durationMs: number;
    count: number;
    body: string;
    sessionComplete: boolean;
  }

  const planned: PlannedChime[] = [];
  let cursorFireAt = Math.max(now + 1000, timer.nextFireAt);
  let cursorDurationMs = Math.max(1000, timer.currentDurationMs);
  let cursorCount = timer.chimeCount;

  for (let step = 0; step < MAX_QUIET_SCAN_STEPS && planned.length < BATCH_SIZE; step += 1) {
    const fireDate = new Date(cursorFireAt);
    const nextCount = cursorCount + 1;
    const sessionComplete = checkSessionLimitReached(settings, nextCount, startedAt, cursorFireAt);

    if (!isWithinQuietHours(settings, fireDate)) {
      const elapsedMs = cursorFireAt - startedAt;
      const baseBody = buildNotificationBody(settings, nextCount, elapsedMs, fireDate);
      planned.push({
        fireAt: cursorFireAt,
        durationMs: cursorDurationMs,
        count: nextCount,
        body: sessionComplete ? `${baseBody} (Session complete)` : baseBody,
        sessionComplete,
      });
    }

    cursorCount = nextCount;
    if (sessionComplete) break;

    const next = computeNextFire(settings, cursorFireAt);
    cursorFireAt = next.nextFireAt;
    cursorDurationMs = next.durationMs;
  }

  if (planned.length === 0) {
    return { ok: true };
  }

  const notifications: LocalNotificationSchema[] = planned.map((item, idx) => {
    const nextPlanned = planned[idx + 1];
    const extra: NativeNotificationExtra = {
      type: 'chime',
      count: item.count,
      fireAt: item.fireAt,
      nextFireAt: item.sessionComplete ? null : (nextPlanned?.fireAt ?? null),
      durationMs: item.sessionComplete ? 0 : (nextPlanned?.durationMs ?? item.durationMs),
      body: item.body,
      title,
      intervalLabel,
      sessionComplete: item.sessionComplete,
    };
    return {
      id: BASE_CHIME_ID + idx,
      title,
      body: item.body,
      channelId,
      sound,
      smallIcon: 'ic_stat_time_feel',
      iconColor,
      actionTypeId: ACTION_TYPE_ID,
      autoCancel: !settings.requireInteraction,
      foreground: true,
      isExactNotification: true,
      schedule: {
        at: new Date(item.fireAt),
        allowWhileIdle: true,
      },
      extra,
    };
  });

  try {
    const result = await LocalNotifications.schedule({ notifications });
    return { ok: true, exactWarning: Boolean(result.warning) };
  } catch {
    return { ok: false };
  }
}

export async function sendNativeTestNotification(
  settings: AppSettings,
  title: string,
  body: string
): Promise<boolean> {
  if (!isNativeAndroid()) return false;
  const perm = await getNativeNotificationPermission();
  if (perm !== 'granted') return false;

  const { channelId, sound } = getNativeChannelForSettings(settings);
  try {
    await LocalNotifications.cancel({ notifications: [{ id: TEST_NOTIFICATION_ID }] }).catch(() => undefined);
    await LocalNotifications.schedule({
      notifications: [
        {
          id: TEST_NOTIFICATION_ID,
          title,
          body,
          channelId,
          sound,
          smallIcon: 'ic_stat_time_feel',
          iconColor: getAccentHex(settings.accent),
          actionTypeId: ACTION_TYPE_ID,
          autoCancel: true,
          foreground: true,
          isExactNotification: true,
          schedule: {
            at: new Date(Date.now() + 250),
            allowWhileIdle: true,
          },
          extra: {
            type: 'test',
            title,
            body,
          } satisfies NativeNotificationExtra,
        },
      ],
    });
    return true;
  } catch {
    return false;
  }
}

export async function getEarliestPendingNativeChime(): Promise<NativeNotificationExtra | null> {
  if (!isNativeAndroid()) return null;
  try {
    const pending = await LocalNotifications.getPending();
    const now = Date.now();
    const upcoming = pending.notifications
      .filter((n) => n.id >= BASE_CHIME_ID && n.id < BASE_CHIME_ID + BATCH_SIZE)
      .map((n) => n.extra as NativeNotificationExtra | undefined)
      .filter((e): e is NativeNotificationExtra => Boolean(e && typeof e.fireAt === 'number' && e.fireAt > now - 1000))
      .sort((a, b) => (a.fireAt ?? 0) - (b.fireAt ?? 0));
    return upcoming[0] ?? null;
  } catch {
    return null;
  }
}
