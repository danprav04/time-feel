import { TimerScheduler } from './timer-do';
import type {
  PushActionRequest,
  PushSubscriptionJSONPayload,
  PushSyncRequest,
  PushTestRequest,
  SyncSettingsPayload,
} from './types';
import { sha256Hex } from './webpush';

export { TimerScheduler };

const MAX_BODY_BYTES = 16_384;

function isValidPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length < 16 || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') return false;
    // Block loopback/IP literal endpoints to prevent SSRF via push sender
    const host = url.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.startsWith('[') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isValidSubscription(sub: unknown): sub is PushSubscriptionJSONPayload {
  if (!sub || typeof sub !== 'object') return false;
  const s = sub as Partial<PushSubscriptionJSONPayload>;
  return (
    isValidPushEndpoint(s.endpoint) &&
    !!s.keys &&
    typeof s.keys.p256dh === 'string' &&
    s.keys.p256dh.length >= 80 &&
    s.keys.p256dh.length <= 128 &&
    typeof s.keys.auth === 'string' &&
    s.keys.auth.length >= 20 &&
    s.keys.auth.length <= 32
  );
}

function sanitizeSettings(raw: unknown): SyncSettingsPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<SyncSettingsPayload>;
  const unit = s.intervalUnit === 'seconds' ? 'seconds' : 'minutes';
  const rawVal = Number(s.intervalValue);
  const intervalValue = Number.isFinite(rawVal) && rawVal > 0 ? Math.min(720, Math.max(0.25, rawVal)) : 5;
  const jitterPercent = [0, 10, 25].includes(Number(s.jitterPercent)) ? Number(s.jitterPercent) : 0;
  const deliveryMode =
    s.deliveryMode === 'os_default' ||
    s.deliveryMode === 'sound_only' ||
    s.deliveryMode === 'banner_only'
      ? s.deliveryMode
      : 'custom_silent';
  const messageMode =
    s.messageMode === 'custom' || s.messageMode === 'time_only' ? s.messageMode : 'mindful';
  const vibration =
    s.vibration === 'off' || s.vibration === 'double' || s.vibration === 'pulse'
      ? s.vibration
      : 'gentle';
  const sessionLimit =
    s.sessionLimit === 'count_5' ||
    s.sessionLimit === 'count_10' ||
    s.sessionLimit === 'count_20' ||
    s.sessionLimit === 'min_30' ||
    s.sessionLimit === 'min_60' ||
    s.sessionLimit === 'min_120'
      ? s.sessionLimit
      : 'none';

  return {
    intervalValue,
    intervalUnit: unit,
    jitterPercent,
    alignToClock: Boolean(s.alignToClock),
    muted: Boolean(s.muted),
    deliveryMode,
    notificationTitle: typeof s.notificationTitle === 'string' ? s.notificationTitle.slice(0, 60) : 'Time Check',
    messageMode,
    customMessage: typeof s.customMessage === 'string' ? s.customMessage.slice(0, 140) : '',
    vibration,
    requireInteraction: Boolean(s.requireInteraction),
    sessionLimit,
    quietHoursEnabled: Boolean(s.quietHoursEnabled),
    quietStart: typeof s.quietStart === 'string' ? s.quietStart.slice(0, 5) : '22:00',
    quietEnd: typeof s.quietEnd === 'string' ? s.quietEnd.slice(0, 5) : '08:00',
    timezone: typeof s.timezone === 'string' ? s.timezone.slice(0, 64) : 'UTC',
    timezoneOffsetMinutes: Number.isFinite(Number(s.timezoneOffsetMinutes))
      ? Math.max(-840, Math.min(840, Number(s.timezoneOffsetMinutes)))
      : 0,
  };
}

async function readJsonLimited(request: Request): Promise<unknown> {
  const lenHeader = request.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > MAX_BODY_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(new TextDecoder().decode(buf));
}

function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store',
    },
  });
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const { pathname } = url;

  if (pathname === '/api/health' && request.method === 'GET') {
    return jsonResponse({
      ok: true,
      pushConfigured: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
    });
  }

  if (pathname === '/api/push/config' && request.method === 'GET') {
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) {
      return jsonResponse({ enabled: false, error: 'Web Push keys not configured' }, 503);
    }
    return jsonResponse({
      enabled: true,
      publicKey: env.VAPID_PUBLIC_KEY,
      minIntervalSeconds: 15,
    });
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) {
    return jsonResponse({ error: 'Web Push not configured on server' }, 503);
  }

  let body: unknown;
  try {
    body = await readJsonLimited(request);
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      return jsonResponse({ error: 'Request payload too large' }, 413);
    }
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  if (pathname === '/api/push/sync') {
    const raw = body as Partial<PushSyncRequest>;
    if (!isValidSubscription(raw.subscription)) {
      return jsonResponse({ error: 'Invalid push subscription' }, 400);
    }
    const settings = sanitizeSettings(raw.settings);
    if (!settings) {
      return jsonResponse({ error: 'Invalid settings' }, 400);
    }

    const doKey = await sha256Hex(raw.subscription.endpoint);
    const stub = env.TIMER_DO.getByName(doKey);
    const result = await stub.sync({
      subscription: raw.subscription,
      running: Boolean(raw.running),
      startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : null,
      nextFireAt: typeof raw.nextFireAt === 'number' && Number.isFinite(raw.nextFireAt) ? raw.nextFireAt : null,
      currentDurationMs:
        typeof raw.currentDurationMs === 'number' && Number.isFinite(raw.currentDurationMs)
          ? raw.currentDurationMs
          : 0,
      chimeCount: typeof raw.chimeCount === 'number' && Number.isFinite(raw.chimeCount) ? raw.chimeCount : 0,
      settings,
    });

    if (!result.ok) {
      return jsonResponse({ error: result.error ?? 'Sync failed' }, result.status);
    }
    return jsonResponse({ ok: true, nextFireAt: result.nextFireAt });
  }

  if (pathname === '/api/push/action') {
    const raw = body as Partial<PushActionRequest>;
    if (
      !isValidPushEndpoint(raw.endpoint) ||
      typeof raw.auth !== 'string' ||
      raw.auth.length < 20 ||
      (raw.action !== 'pause' && raw.action !== 'snooze' && raw.action !== 'unsubscribe')
    ) {
      return jsonResponse({ error: 'Invalid action request' }, 400);
    }

    const doKey = await sha256Hex(raw.endpoint);
    const stub = env.TIMER_DO.getByName(doKey);
    const result = await stub.action(raw.auth, raw.action);
    if (!result.ok) {
      return jsonResponse({ error: result.error ?? 'Action failed' }, result.status);
    }
    return jsonResponse({ ok: true, nextFireAt: result.nextFireAt });
  }

  if (pathname === '/api/push/test') {
    const raw = body as Partial<PushTestRequest>;
    if (!isValidSubscription(raw.subscription)) {
      return jsonResponse({ error: 'Invalid push subscription' }, 400);
    }
    const settings = sanitizeSettings(raw.settings);
    if (!settings) {
      return jsonResponse({ error: 'Invalid settings' }, 400);
    }

    const doKey = await sha256Hex(raw.subscription.endpoint);
    const stub = env.TIMER_DO.getByName(doKey);
    const result = await stub.sendTest(
      raw.subscription,
      settings,
      typeof raw.chimeCount === 'number' ? raw.chimeCount : 1
    );
    if (!result.ok) {
      return jsonResponse({ ok: false, gone: result.gone, status: result.status, error: result.error }, 502);
    }
    return jsonResponse({ ok: true, status: result.status });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'api_error',
            path: url.pathname,
            error: err instanceof Error ? err.message : String(err),
          })
        );
        return jsonResponse({ error: 'Internal server error' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
