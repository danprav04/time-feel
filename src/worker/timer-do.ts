import { DurableObject } from 'cloudflare:workers';
import {
  buildPushBody,
  checkSessionLimitReached,
  computeNextFire,
  formatIntervalLabel,
  getBaseIntervalMs,
  isWithinQuietHours,
} from './scheduler';
import type {
  PushChimePayload,
  PushSubscriptionJSONPayload,
  PushSyncRequest,
  SyncSettingsPayload,
} from './types';
import { sendWebPush, timingSafeEqualString } from './webpush';

type StoredStateRow = {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  running: number;
  started_at: number | null;
  next_fire_at: number | null;
  current_duration_ms: number;
  chime_count: number;
  settings_json: string;
  consecutive_failures: number;
  updated_at: number;
};

export class TimerScheduler extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS timer_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          endpoint TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          running INTEGER NOT NULL DEFAULT 0,
          started_at INTEGER,
          next_fire_at INTEGER,
          current_duration_ms INTEGER NOT NULL,
          chime_count INTEGER NOT NULL DEFAULT 0,
          settings_json TEXT NOT NULL,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        )
      `);
    });
  }

  private getRow(): StoredStateRow | null {
    const rows = this.ctx.storage.sql
      .exec<StoredStateRow>('SELECT * FROM timer_state WHERE id = 1')
      .toArray();
    return rows[0] ?? null;
  }

  private async verifyAuth(row: StoredStateRow, auth: string): Promise<boolean> {
    return timingSafeEqualString(row.auth, auth);
  }

  async sync(req: PushSyncRequest): Promise<{ ok: boolean; status: number; nextFireAt: number | null; error?: string }> {
    const existing = this.getRow();

    // If subscription already exists, require matching auth secret so third parties cannot overwrite it
    if (existing && existing.endpoint === req.subscription.endpoint) {
      const valid = await timingSafeEqualString(existing.auth, req.subscription.keys.auth);
      if (!valid) {
        return { ok: false, status: 403, nextFireAt: null, error: 'Unauthorized subscription update' };
      }
    }

    const now = Date.now();
    const baseMs = getBaseIntervalMs(req.settings);
    let nextFireAt: number | null = null;
    let durationMs = Math.max(15_000, req.currentDurationMs || baseMs);

    if (req.running) {
      if (typeof req.nextFireAt === 'number' && req.nextFireAt > now + 500) {
        nextFireAt = req.nextFireAt;
      } else {
        const computed = computeNextFire(req.settings, now);
        nextFireAt = computed.nextFireAt;
        durationMs = computed.durationMs;
      }
    }

    const startedAt = req.running ? (req.startedAt ?? now) : req.startedAt;
    const chimeCount = Math.max(0, Math.floor(req.chimeCount || 0));

    this.ctx.storage.sql.exec(
      `INSERT INTO timer_state (
        id, endpoint, p256dh, auth, running, started_at, next_fire_at,
        current_duration_ms, chime_count, settings_json, consecutive_failures, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(id) DO UPDATE SET
        endpoint = excluded.endpoint,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        running = excluded.running,
        started_at = excluded.started_at,
        next_fire_at = excluded.next_fire_at,
        current_duration_ms = excluded.current_duration_ms,
        chime_count = excluded.chime_count,
        settings_json = excluded.settings_json,
        consecutive_failures = 0,
        updated_at = excluded.updated_at`,
      req.subscription.endpoint,
      req.subscription.keys.p256dh,
      req.subscription.keys.auth,
      req.running ? 1 : 0,
      startedAt,
      nextFireAt,
      durationMs,
      chimeCount,
      JSON.stringify(req.settings),
      now
    );

    if (req.running && nextFireAt !== null) {
      await this.ctx.storage.setAlarm(nextFireAt);
    } else {
      await this.ctx.storage.deleteAlarm();
    }

    return { ok: true, status: 200, nextFireAt };
  }

  async action(
    auth: string,
    action: 'pause' | 'snooze' | 'unsubscribe'
  ): Promise<{ ok: boolean; status: number; nextFireAt: number | null; error?: string }> {
    const row = this.getRow();
    if (!row) {
      return { ok: true, status: 200, nextFireAt: null };
    }
    if (!(await this.verifyAuth(row, auth))) {
      return { ok: false, status: 403, nextFireAt: null, error: 'Unauthorized action' };
    }

    if (action === 'unsubscribe') {
      this.ctx.storage.sql.exec('DELETE FROM timer_state WHERE id = 1');
      await this.ctx.storage.deleteAlarm();
      return { ok: true, status: 200, nextFireAt: null };
    }

    const now = Date.now();
    if (action === 'pause') {
      this.ctx.storage.sql.exec(
        'UPDATE timer_state SET running = 0, next_fire_at = NULL, updated_at = ? WHERE id = 1',
        now
      );
      await this.ctx.storage.deleteAlarm();
      return { ok: true, status: 200, nextFireAt: null };
    }

    // Snooze 1 minute
    const snoozeAt = now + 60_000;
    this.ctx.storage.sql.exec(
      'UPDATE timer_state SET running = 1, started_at = COALESCE(started_at, ?), next_fire_at = ?, current_duration_ms = 60000, updated_at = ? WHERE id = 1',
      now,
      snoozeAt,
      now
    );
    await this.ctx.storage.setAlarm(snoozeAt);
    return { ok: true, status: 200, nextFireAt: snoozeAt };
  }

  async sendTest(
    subscription: PushSubscriptionJSONPayload,
    settings: SyncSettingsPayload,
    chimeCount = 1
  ): Promise<{ ok: boolean; status: number; gone?: boolean; error?: string }> {
    const now = new Date();
    const payload: PushChimePayload = {
      type: 'test',
      title: (settings.notificationTitle || 'Time Check').trim(),
      body: `Background push test · ${buildPushBody(settings, Math.max(1, chimeCount), 0, now)}`,
      count: Math.max(1, chimeCount),
      firedAt: now.getTime(),
      nextFireAt: null,
      durationMs: 0,
      intervalLabel: formatIntervalLabel(settings),
      silentInBackground: settings.muted || settings.deliveryMode === 'banner_only',
      vibration: settings.vibration,
      requireInteraction: settings.requireInteraction,
      tag: 'time-feel-test',
      skippedQuiet: false,
      sessionComplete: false,
    };

    const result = await sendWebPush(
      subscription,
      payload,
      {
        publicKey: this.env.VAPID_PUBLIC_KEY,
        privateJwkJson: this.env.VAPID_PRIVATE_JWK,
        subject: this.env.VAPID_SUBJECT,
      },
      { ttl: 60, urgency: 'high', topic: 'time-feel-test' }
    );

    if (result.gone) {
      this.ctx.storage.sql.exec('DELETE FROM timer_state WHERE id = 1');
      await this.ctx.storage.deleteAlarm();
    }

    return result;
  }

  async alarm(): Promise<void> {
    const row = this.getRow();
    if (!row || !row.running) {
      return;
    }

    const nowMs = Date.now();
    const now = new Date(nowMs);
    let settings: SyncSettingsPayload;
    try {
      settings = JSON.parse(row.settings_json) as SyncSettingsPayload;
    } catch {
      this.ctx.storage.sql.exec('UPDATE timer_state SET running = 0, next_fire_at = NULL WHERE id = 1');
      return;
    }

    const quiet = isWithinQuietHours(settings, now);
    const nextCount = row.chime_count + 1;
    const elapsedMs = row.started_at !== null ? nowMs - row.started_at : 0;
    const sessionComplete = checkSessionLimitReached(settings, nextCount, row.started_at, nowMs);

    // Always schedule the next alarm BEFORE calling external push endpoints so
    // the next interval starts immediately even if a push request is slow or fails.
    let nextFireAt: number | null = null;
    let nextDurationMs = row.current_duration_ms;
    if (!sessionComplete) {
      const next = computeNextFire(settings, nowMs);
      nextFireAt = next.nextFireAt;
      nextDurationMs = next.durationMs;
      this.ctx.storage.sql.exec(
        'UPDATE timer_state SET chime_count = ?, next_fire_at = ?, current_duration_ms = ?, updated_at = ? WHERE id = 1',
        nextCount,
        nextFireAt,
        nextDurationMs,
        nowMs
      );
      await this.ctx.storage.setAlarm(nextFireAt);
    } else {
      this.ctx.storage.sql.exec(
        'UPDATE timer_state SET running = 0, next_fire_at = NULL, chime_count = ?, updated_at = ? WHERE id = 1',
        nextCount,
        nowMs
      );
      await this.ctx.storage.deleteAlarm();
    }

    // Deliver encrypted Web Push unless skipped due to quiet hours
    if (quiet) {
      return;
    }

    const body = sessionComplete
      ? `${buildPushBody(settings, nextCount, elapsedMs, now)} (Session complete)`
      : buildPushBody(settings, nextCount, elapsedMs, now);

    const payload: PushChimePayload = {
      type: 'chime',
      title: (settings.notificationTitle || 'Time Check').trim(),
      body,
      count: nextCount,
      firedAt: nowMs,
      nextFireAt,
      durationMs: nextDurationMs,
      intervalLabel: formatIntervalLabel(settings),
      silentInBackground: settings.muted || settings.deliveryMode === 'banner_only',
      vibration: settings.vibration,
      requireInteraction: settings.requireInteraction,
      tag: 'time-feel-chime',
      skippedQuiet: false,
      sessionComplete,
    };

    try {
      const pushResult = await sendWebPush(
        {
          endpoint: row.endpoint,
          keys: {
            p256dh: row.p256dh,
            auth: row.auth,
          },
        },
        payload,
        {
          publicKey: this.env.VAPID_PUBLIC_KEY,
          privateJwkJson: this.env.VAPID_PRIVATE_JWK,
          subject: this.env.VAPID_SUBJECT,
        },
        { ttl: 120, urgency: 'high', topic: 'time-feel-chime' }
      );

      if (pushResult.gone) {
        console.log(JSON.stringify({ event: 'push_subscription_gone', status: pushResult.status }));
        this.ctx.storage.sql.exec('DELETE FROM timer_state WHERE id = 1');
        await this.ctx.storage.deleteAlarm();
        return;
      }

      if (!pushResult.ok) {
        const failures = row.consecutive_failures + 1;
        console.error(
          JSON.stringify({
            event: 'push_send_failed',
            status: pushResult.status,
            failures,
            error: pushResult.error,
          })
        );
        if (failures >= 6) {
          this.ctx.storage.sql.exec(
            'UPDATE timer_state SET running = 0, next_fire_at = NULL, consecutive_failures = ?, updated_at = ? WHERE id = 1',
            failures,
            Date.now()
          );
          await this.ctx.storage.deleteAlarm();
          return;
        }
        this.ctx.storage.sql.exec(
          'UPDATE timer_state SET consecutive_failures = ?, updated_at = ? WHERE id = 1',
          failures,
          Date.now()
        );
        return;
      }

      this.ctx.storage.sql.exec(
        'UPDATE timer_state SET consecutive_failures = 0, updated_at = ? WHERE id = 1',
        Date.now()
      );
      console.log(
        JSON.stringify({
          event: 'push_chime_sent',
          count: nextCount,
          status: pushResult.status,
          nextFireAt,
        })
      );
    } catch (err) {
      const failures = row.consecutive_failures + 1;
      console.error(
        JSON.stringify({
          event: 'push_send_exception',
          failures,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      this.ctx.storage.sql.exec(
        'UPDATE timer_state SET consecutive_failures = ?, updated_at = ? WHERE id = 1',
        failures,
        Date.now()
      );
    }
  }
}
