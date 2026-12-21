import type { AppSettings, TimerSnapshot } from './types';

export interface PushConfigResponse {
  enabled: boolean;
  publicKey?: string;
  minIntervalSeconds?: number;
}

export interface SerializedPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

let cachedPublicKey: string | null = null;

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function toSyncSettings(settings: AppSettings) {
  let timezone = 'UTC';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    timezone = 'UTC';
  }
  return {
    intervalValue: settings.intervalValue,
    intervalUnit: settings.intervalUnit,
    jitterPercent: settings.jitterPercent,
    alignToClock: settings.alignToClock,
    muted: settings.muted,
    deliveryMode: settings.deliveryMode,
    notificationTitle: settings.notificationTitle,
    messageMode: settings.messageMode,
    customMessage: settings.customMessage,
    vibration: settings.vibration,
    requireInteraction: settings.requireInteraction,
    sessionLimit: settings.sessionLimit,
    quietHoursEnabled: settings.quietHoursEnabled,
    quietStart: settings.quietStart,
    quietEnd: settings.quietEnd,
    timezone,
    timezoneOffsetMinutes: new Date().getTimezoneOffset(),
  };
}

function serializeSubscription(sub: PushSubscription): SerializedPushSubscription | null {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return null;
  return {
    endpoint: json.endpoint,
    keys: {
      p256dh: json.keys.p256dh,
      auth: json.keys.auth,
    },
  };
}

export async function getVapidPublicKey(): Promise<string | null> {
  if (cachedPublicKey) return cachedPublicKey;
  try {
    const res = await fetch('./api/push/config', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = (await res.json()) as PushConfigResponse;
    if (data.enabled && data.publicKey) {
      cachedPublicKey = data.publicKey;
      return data.publicKey;
    }
    return null;
  } catch {
    return null;
  }
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function ensurePushSubscription(): Promise<SerializedPushSubscription | null> {
  if (!isPushSupported() || Notification.permission !== 'granted') return null;

  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    return serializeSubscription(sub);
  }

  const publicKey = await getVapidPublicKey();
  if (!publicKey) return null;

  try {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    return serializeSubscription(sub);
  } catch {
    return null;
  }
}

export async function syncPushTimer(
  timer: TimerSnapshot,
  settings: AppSettings
): Promise<{ ok: boolean; nextFireAt?: number | null; error?: string }> {
  const sub = await ensurePushSubscription();
  if (!sub) return { ok: false, error: 'Push subscription unavailable' };

  try {
    const res = await fetch('./api/push/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: sub,
        running: timer.running,
        startedAt: timer.startedAt,
        nextFireAt: timer.nextFireAt,
        currentDurationMs: timer.currentDurationMs,
        chimeCount: timer.chimeCount,
        settings: toSyncSettings(settings),
      }),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { ok: boolean; nextFireAt?: number | null };
    return { ok: true, nextFireAt: data.nextFireAt };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

export async function sendServerTestPush(
  settings: AppSettings,
  chimeCount: number
): Promise<{ ok: boolean; error?: string }> {
  const sub = await ensurePushSubscription();
  if (!sub) return { ok: false, error: 'Push subscription unavailable' };

  try {
    const res = await fetch('./api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: sub,
        settings: toSyncSettings(settings),
        chimeCount,
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; gone?: boolean };
      if (data.gone) {
        const existing = await getExistingPushSubscription();
        await existing?.unsubscribe().catch(() => undefined);
      }
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

export async function disableBackgroundPush(): Promise<void> {
  const existing = await getExistingPushSubscription();
  if (!existing) return;
  const serialized = serializeSubscription(existing);
  if (serialized) {
    try {
      await fetch('./api/push/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: serialized.endpoint,
          auth: serialized.keys.auth,
          action: 'unsubscribe',
        }),
      });
    } catch {
      // Proceed with local unsubscribe even if offline
    }
  }
  await existing.unsubscribe().catch(() => undefined);
}
