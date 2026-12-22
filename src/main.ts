import './styles.css';
import { audioEngine } from './audio';
import {
  ACCENTS,
  BUILTIN_PRESETS,
  QUICK_INTERVALS_MIN,
  QUICK_INTERVALS_SEC,
  SESSION_LIMIT_LABELS,
  SOUND_CATALOG,
} from './constants';
import { icons } from './icons';
import {
  getEarliestPendingNativeChime,
  getNativeNotificationPermission,
  initNativeNotifications,
  isNativeAndroid,
  requestNativeNotificationPermission,
  sendNativeTestNotification,
  syncNativeSchedule,
  type NativeNotificationExtra,
} from './native-notifications';
import {
  buildNotificationBody,
  dispatchSystemNotification,
  formatClockTime,
  formatIntervalLabel,
  getNotificationPermission,
  isIOSNonStandalone,
  isWithinQuietHours,
  requestNotificationPermission,
  triggerVibration,
  type PermState,
} from './notifications';
import {
  disableBackgroundPush,
  isPushSupported,
  sendServerTestPush,
  syncPushTimer,
} from './push-client';
import {
  checkSessionLimitReached,
  computeNextFire,
  formatCountdown,
  getBaseIntervalMs,
} from './scheduler';
import {
  clampInterval,
  deleteCustomAudio,
  getCustomAudioMeta,
  loadCustomPresets,
  loadLog,
  loadSettings,
  loadTimerSnapshot,
  saveCustomAudio,
  saveCustomPresets,
  saveLog,
  saveSettings,
  saveTimerSnapshot,
} from './storage';
import type {
  AppSettings,
  ChimeLogEntry,
  CustomAudioMeta,
  DeliveryMode,
  MessageMode,
  Preset,
  SessionLimit,
  SoundId,
  TimerSnapshot,
  VibrationMode,
} from './types';

const DIAL_RADIUS = 104;
const DIAL_CIRCUMFERENCE = 2 * Math.PI * DIAL_RADIUS;
const DEFAULT_DOC_TITLE = 'Time Feel — Interval Chime';
const MAX_CUSTOM_AUDIO_BYTES = 5 * 1024 * 1024;

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

// Application state
const nativeAndroid = isNativeAndroid();
let settings: AppSettings = loadSettings();
let customPresets: Preset[] = loadCustomPresets();
let logEntries: ChimeLogEntry[] = loadLog();
let customAudioMeta: CustomAudioMeta | null = null;
let permission: PermState = nativeAndroid ? 'default' : getNotificationPermission();
let installPrompt: BeforeInstallPromptEvent | null = null;
let wakeLockSentinel: WakeLockSentinel | null = null;
let savePresetOpen = false;
let logExpanded = logEntries.length > 0;
let previewingSound = false;
let previewTimer: number | null = null;
let titleFlashTimer: number | null = null;
let rafId: number | null = null;
let pendingUpdateWorker: ServiceWorker | null = null;
let pushSyncTimer: number | null = null;
let lastHandledChimeKey = '';
const chimeSuppressOsByKey = new Map<string, Promise<boolean>>();
let lastTestCustomPlayedAt = 0;

type PushStatus = 'unsupported' | 'disabled' | 'needs_permission' | 'idle' | 'syncing' | 'active' | 'error';
let pushStatus: PushStatus = nativeAndroid
  ? 'needs_permission'
  : isPushSupported()
    ? settings.backgroundPush
      ? permission === 'granted'
        ? 'idle'
        : 'needs_permission'
      : 'disabled'
    : 'unsupported';

// Timer state (persisted so reopening resumes smoothly)
const initialSnap = loadTimerSnapshot();
let timer: TimerSnapshot = initialSnap ?? {
  running: false,
  startedAt: null,
  nextFireAt: null,
  currentDurationMs: getBaseIntervalMs(settings),
  chimeCount: 0,
  pausedRemainingMs: null,
};

// Reconcile stale snapshot if app was closed while running
if (timer.running && timer.nextFireAt !== null && timer.nextFireAt < Date.now() - 2000) {
  const next = computeNextFire(settings, Date.now());
  timer = {
    ...timer,
    nextFireAt: next.nextFireAt,
    currentDurationMs: next.durationMs,
    pausedRemainingMs: null,
  };
  saveTimerSnapshot(timer);
}

// Web Worker heartbeat for background reliability
const worker = new Worker(new URL('./timer.worker.ts', import.meta.url), { type: 'module' });
worker.onmessage = (e: MessageEvent<{ type: string; now: number }>) => {
  if (e.data.type === 'tick') {
    handleTimerTick(e.data.now);
  }
};

function applyAccent(accentId: AppSettings['accent']): void {
  const accent = ACCENTS.find((a) => a.id === accentId) ?? ACCENTS[0];
  document.documentElement.style.setProperty('--accent', accent.hex);
  document.documentElement.style.setProperty('--accent-bright', accent.bright);
  document.documentElement.style.setProperty('--accent-rgb', accent.rgb);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message: string, durationMs = 2800): void {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  container.appendChild(el);
  window.setTimeout(() => {
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    window.setTimeout(() => el.remove(), 200);
  }, durationMs);
}

function flashDocumentTitle(label: string): void {
  if (!settings.flashTitle) return;
  if (titleFlashTimer !== null) window.clearInterval(titleFlashTimer);
  let on = true;
  let flips = 0;
  document.title = `● ${label}`;
  titleFlashTimer = window.setInterval(() => {
    flips += 1;
    on = !on;
    document.title = on ? `● ${label}` : DEFAULT_DOC_TITLE;
    if (flips >= 10) {
      if (titleFlashTimer !== null) window.clearInterval(titleFlashTimer);
      titleFlashTimer = null;
      updateDocumentTitle();
    }
  }, 650);
}

function updateDocumentTitle(): void {
  if (titleFlashTimer !== null) return;
  if (timer.running && timer.nextFireAt !== null) {
    const rem = Math.max(0, timer.nextFireAt - Date.now());
    document.title = `${formatCountdown(rem, settings.showSecondsInDial)} · Time Feel`;
  } else {
    document.title = DEFAULT_DOC_TITLE;
  }
}

async function syncWakeLock(): Promise<void> {
  const shouldHold = timer.running && settings.wakeLock && document.visibilityState === 'visible';
  if (!('wakeLock' in navigator)) return;

  if (shouldHold && !wakeLockSentinel) {
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
    } catch {
      wakeLockSentinel = null;
    }
  } else if (!shouldHold && wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch {
      // Ignore
    }
    wakeLockSentinel = null;
  }
}

function syncKeepAliveAudio(): void {
  audioEngine.setKeepAlive(timer.running && settings.keepAliveAudio);
}

function updatePushBadgeDOM(): void {
  const el = document.getElementById('push-status-pill');
  if (!el) return;
  const info = getPushStatusCopy();
  el.className = `push-status-pill ${info.tone}`;
  el.innerHTML = `<span class="push-dot"></span><span>${escapeHtml(info.text)}</span>`;
}

function getPushStatusCopy(): { text: string; tone: string } {
  if (nativeAndroid) {
    if (settings.deliveryMode === 'sound_only') {
      return { text: 'Native alarms off in Sound Only mode (app must stay open)', tone: 'muted' };
    }
    if (permission !== 'granted') {
      return { text: 'Enable notifications for locked-screen chime sounds', tone: 'warn' };
    }
    if (pushStatus === 'syncing') {
      return { text: 'Updating Android notification schedule…', tone: 'syncing' };
    }
    if (pushStatus === 'error') {
      return { text: 'Could not schedule Android alarms — check permissions', tone: 'warn' };
    }
    if (settings.soundId === 'custom') {
      return { text: 'Android alarms active · custom audio uses Singing Bowl when locked', tone: 'ok' };
    }
    if (timer.running) {
      return { text: 'Android alarms active · selected sound rings when closed or locked', tone: 'ok' };
    }
    return { text: 'Android sound channels ready · rings even when closed or locked', tone: 'ok' };
  }
  if (!isPushSupported()) {
    return { text: 'Local background timer only (Web Push unsupported)', tone: 'muted' };
  }
  if (!settings.backgroundPush) {
    return { text: 'Background push off — keep tab open for alerts', tone: 'muted' };
  }
  if (permission !== 'granted') {
    return { text: 'Enable alerts for closed-app & lock-screen delivery', tone: 'warn' };
  }
  if (pushStatus === 'syncing') {
    return { text: 'Syncing background schedule…', tone: 'syncing' };
  }
  if (pushStatus === 'error') {
    return { text: 'Push sync failed — local timer still active', tone: 'warn' };
  }
  if (timer.running && getBaseIntervalMs(settings) < 15_000) {
    return { text: 'Push active (≥15s min; local timer fires faster)', tone: 'ok' };
  }
  if (timer.running && pushStatus === 'active') {
    return { text: 'Background push active · fires even when closed', tone: 'ok' };
  }
  if (pushStatus === 'active') {
    return { text: 'Background push ready · fires even when closed', tone: 'ok' };
  }
  return { text: 'Background push armed · starts with timer', tone: 'muted' };
}

function isUsingNativeAlarms(): boolean {
  return nativeAndroid && settings.deliveryMode !== 'sound_only';
}

function isUsingBackgroundPush(): boolean {
  return (
    !nativeAndroid &&
    settings.backgroundPush &&
    isPushSupported() &&
    permission === 'granted' &&
    settings.deliveryMode !== 'sound_only' &&
    getBaseIntervalMs(settings) >= 15_000
  );
}

function schedulePushSync(immediate = false): void {
  if (nativeAndroid) {
    if (pushSyncTimer !== null) {
      window.clearTimeout(pushSyncTimer);
      pushSyncTimer = null;
    }
    const runNative = async () => {
      if (settings.deliveryMode === 'sound_only') {
        await syncNativeSchedule({ ...timer, running: false, nextFireAt: null }, settings);
        pushStatus = 'disabled';
        updatePushBadgeDOM();
        return;
      }
      if (permission !== 'granted') {
        pushStatus = 'needs_permission';
        updatePushBadgeDOM();
        return;
      }
      pushStatus = 'syncing';
      updatePushBadgeDOM();
      const res = await syncNativeSchedule(timer, settings);
      pushStatus = res.ok ? 'active' : 'error';
      if (res.ok && res.exactWarning && timer.running) {
        showToast('Allow "Alarms & reminders" in Android settings for exact timing', 4000);
      }
      updatePushBadgeDOM();
    };
    if (immediate) {
      void runNative();
    } else {
      pushSyncTimer = window.setTimeout(() => {
        pushSyncTimer = null;
        void runNative();
      }, 250);
    }
    return;
  }

  if (!isPushSupported()) {
    pushStatus = 'unsupported';
    updatePushBadgeDOM();
    return;
  }
  if (!settings.backgroundPush) {
    pushStatus = 'disabled';
    updatePushBadgeDOM();
    return;
  }
  if (permission !== 'granted') {
    pushStatus = 'needs_permission';
    updatePushBadgeDOM();
    return;
  }

  if (pushSyncTimer !== null) {
    window.clearTimeout(pushSyncTimer);
    pushSyncTimer = null;
  }

  const run = async () => {
    // If local interval is below the 15s push minimum, pause any existing server alarm
    // so a 15s push never collides with or resets the fast local timer.
    const fastLocalMode = timer.running && getBaseIntervalMs(settings) < 15_000;
    if (fastLocalMode && pushStatus !== 'active') {
      pushStatus = 'idle';
      updatePushBadgeDOM();
      return;
    }
    const payloadTimer = fastLocalMode ? { ...timer, running: false, nextFireAt: null } : timer;

    pushStatus = 'syncing';
    updatePushBadgeDOM();
    const res = await syncPushTimer(payloadTimer, settings);
    if (res.ok) {
      pushStatus = 'active';
      // Align local dial cleanly with server-accepted nextFireAt when running in push mode
      if (
        !fastLocalMode &&
        timer.running &&
        typeof res.nextFireAt === 'number' &&
        Math.abs((timer.nextFireAt ?? 0) - res.nextFireAt) > 1500
      ) {
        timer.nextFireAt = res.nextFireAt;
        saveTimerSnapshot(timer);
      }
    } else {
      pushStatus = 'error';
    }
    updatePushBadgeDOM();
  };

  if (immediate) {
    void run();
  } else {
    pushSyncTimer = window.setTimeout(() => {
      pushSyncTimer = null;
      void run();
    }, 320);
  }
}

function updateSettings(patch: Partial<AppSettings>, options?: { reRender?: boolean; resetIfIntervalChanged?: boolean }): void {
  const prevBase = getBaseIntervalMs(settings);
  const prevAlign = settings.alignToClock;
  const prevBgPush = settings.backgroundPush;
  settings = { ...settings, ...patch };
  saveSettings(settings);
  applyAccent(settings.accent);

  const nextBase = getBaseIntervalMs(settings);
  if (
    options?.resetIfIntervalChanged !== false &&
    (prevBase !== nextBase || prevAlign !== settings.alignToClock)
  ) {
    if (timer.running) {
      const next = computeNextFire(settings, Date.now());
      timer = { ...timer, nextFireAt: next.nextFireAt, currentDurationMs: next.durationMs, pausedRemainingMs: null };
    } else {
      timer = { ...timer, currentDurationMs: nextBase, pausedRemainingMs: null };
    }
    saveTimerSnapshot(timer);
  }

  if (nativeAndroid) {
    schedulePushSync(false);
  } else if (prevBgPush && !settings.backgroundPush) {
    void disableBackgroundPush();
    pushStatus = 'disabled';
  } else if (settings.backgroundPush && (timer.running || prevBgPush !== settings.backgroundPush)) {
    schedulePushSync(false);
  }

  syncWakeLock();
  syncKeepAliveAudio();

  if (options?.reRender !== false) {
    render();
  } else {
    updateDialDOM(Date.now());
    updatePushBadgeDOM();
  }
}

function triggerDialPulse(): void {
  const wrap = document.getElementById('dial-wrap');
  if (!wrap) return;
  wrap.classList.remove('chimed');
  void wrap.offsetWidth; // Force reflow to restart animation
  wrap.classList.add('chimed');
}

function triggerWavePulse(durationMs = 1200): void {
  previewingSound = true;
  const wave = document.getElementById('preview-wave');
  wave?.classList.add('playing');
  if (previewTimer !== null) window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    previewingSound = false;
    document.getElementById('preview-wave')?.classList.remove('playing');
  }, durationMs);
}

async function playConfiguredSound(overrideForce = false): Promise<void> {
  if (!overrideForce && (settings.muted || settings.deliveryMode === 'os_default' || settings.deliveryMode === 'banner_only')) {
    return;
  }
  triggerWavePulse(settings.repeatCount > 1 ? 1900 : 1200);
  await audioEngine.play({
    soundId: settings.soundId,
    volume: settings.volume,
    pitch: settings.pitch,
    repeatCount: settings.repeatCount,
  });
}

async function fireChime(options: { isTest?: boolean; fromPush?: boolean; pushCount?: number; pushBody?: string } = {}): Promise<boolean> {
  const now = new Date();
  const isTest = options.isTest === true;
  const fromPush = options.fromPush === true;
  const quiet = !isTest && isWithinQuietHours(settings, now);

  const count = isTest
    ? timer.chimeCount + 1
    : fromPush && typeof options.pushCount === 'number'
      ? options.pushCount
      : timer.chimeCount + 1;

  // Deduplicate when both local dial and arriving Web Push fire for the same chime count.
  // Return the original playback result so the Service Worker still knows whether to silence the OS sound.
  const chimeKey = `chime-${count}`;
  if (!isTest) {
    if (lastHandledChimeKey === chimeKey || (fromPush && count <= timer.chimeCount)) {
      return (await chimeSuppressOsByKey.get(chimeKey)) ?? false;
    }
    lastHandledChimeKey = chimeKey;
  }

  const elapsedMs = timer.startedAt ? now.getTime() - timer.startedAt : 0;
  const title = (settings.notificationTitle || 'Time Check').trim();
  const body = isTest
    ? `Preview · ${buildNotificationBody(settings, Math.max(1, count), elapsedMs, now)}`
    : options.pushBody || buildNotificationBody(settings, count, elapsedMs, now);

  if (!isTest) {
    timer.chimeCount = Math.max(timer.chimeCount, count);
    saveTimerSnapshot(timer);
    const entry: ChimeLogEntry = {
      id: `${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: now.getTime(),
      title,
      body: quiet ? 'Skipped (quiet hours active)' : body,
      intervalLabel: formatIntervalLabel(settings),
      count,
      skippedQuiet: quiet,
    };
    logEntries = [entry, ...logEntries].slice(0, 60);
    saveLog(logEntries);
    renderLogSection();
    updateDialDOM(now.getTime());
  }

  if (quiet) {
    showToast('Chime skipped — quiet hours active');
    if (!isTest) {
      chimeSuppressOsByKey.set(chimeKey, Promise.resolve(true));
    }
    return true;
  }

  triggerDialPulse();
  triggerVibration(settings.vibration);
  flashDocumentTitle(title);

  // Native Android test fires through the real Notification Channel so the user hears
  // the exact sound that will play when Time Feel is closed or the screen is locked.
  if (isTest && nativeAndroid && settings.deliveryMode !== 'sound_only' && permission === 'granted') {
    const sent = await sendNativeTestNotification(settings, title, body);
    if (sent) {
      showToast(
        `Test notification sent (${
          settings.muted || settings.deliveryMode === 'banner_only'
            ? 'Silent'
            : settings.deliveryMode === 'os_default'
              ? 'Default Phone Sound'
              : settings.soundId === 'custom'
                ? 'Singing Bowl fallback'
                : SOUND_CATALOG.find((s) => s.id === settings.soundId)?.label
        })`
      );
      return true;
    }
  }

  // Audio playback
  const shouldPlayCustomAudio =
    !settings.muted &&
    (settings.deliveryMode === 'custom_silent' || settings.deliveryMode === 'sound_only');
  const playbackPromise = shouldPlayCustomAudio
    ? audioEngine.play({
        soundId: settings.soundId,
        volume: settings.volume,
        pitch: settings.pitch,
        repeatCount: settings.repeatCount,
      })
    : Promise.resolve(false);

  if (!isTest) {
    chimeSuppressOsByKey.set(chimeKey, playbackPromise);
    if (chimeSuppressOsByKey.size > 16) {
      const oldest = chimeSuppressOsByKey.keys().next().value;
      if (oldest !== undefined) chimeSuppressOsByKey.delete(oldest);
    }
  }

  const customAudioPlayed = await playbackPromise;
  if (customAudioPlayed) {
    triggerWavePulse(settings.repeatCount > 1 ? 1900 : 1200);
  }

  // Test button sends a real end-to-end Worker Web Push test when Background Push is active
  if (isTest && settings.backgroundPush && isPushSupported() && permission === 'granted' && settings.deliveryMode !== 'sound_only') {
    if (customAudioPlayed) {
      lastTestCustomPlayedAt = Date.now();
    }
    const res = await sendServerTestPush(settings, count);
    if (res.ok) {
      pushStatus = 'active';
      updatePushBadgeDOM();
      if (!customAudioPlayed && !settings.muted) {
        await dispatchSystemNotification({
          title,
          body,
          silent: false,
          vibration: settings.vibration,
          requireInteraction: false,
          tag: 'time-feel-test',
        });
      }
      showToast('Test chime & background push sent!');
      return customAudioPlayed;
    }
    lastTestCustomPlayedAt = 0;
    // Fall back to local notification if server push unavailable
  }

  // Always guarantee an audible alert:
  // Only fall back to the OS default sound if custom Web Audio couldn't play (or os_default is selected).
  const needsAudibleFallback =
    !settings.muted &&
    settings.deliveryMode !== 'banner_only' &&
    !customAudioPlayed;

  const shouldShowLocalBanner =
    settings.deliveryMode !== 'sound_only' &&
    !fromPush &&
    (isTest || needsAudibleFallback || !(isUsingBackgroundPush() && pushStatus === 'active'));

  if (shouldShowLocalBanner && permission === 'granted') {
    const osSilent =
      settings.muted ||
      settings.deliveryMode === 'banner_only' ||
      (settings.deliveryMode === 'custom_silent' && customAudioPlayed);
    await dispatchSystemNotification({
      title,
      body,
      silent: osSilent,
      vibration: settings.vibration,
      requireInteraction: settings.requireInteraction,
      tag: isTest ? 'time-feel-test' : `time-feel-chime-${count}`,
    });
  } else if (shouldShowLocalBanner && isTest && permission !== 'granted') {
    showToast('Sound played · Enable notifications for OS banners');
    return customAudioPlayed;
  }

  if (isTest) {
    showToast(`Test chime sent (${settings.soundId === 'custom' ? customAudioMeta?.name ?? 'Custom' : SOUND_CATALOG.find((s) => s.id === settings.soundId)?.label})`);
  }

  return customAudioPlayed;
}

function handleTimerTick(now: number): void {
  if (!timer.running || timer.nextFireAt === null) return;

  if (now >= timer.nextFireAt) {
    // On native Android (outside Sound Only mode), scheduled AlarmManager notifications
    // are the single source of truth so sounds never double-fire in foreground vs background.
    if (isUsingNativeAlarms()) {
      if (now >= timer.nextFireAt + 4000) {
        void reconcileNativeTimerState();
      }
      updateDocumentTitle();
      return;
    }

    const upcomingCount = timer.chimeCount + 1;
    const isLast = checkSessionLimitReached(settings, upcomingCount, timer.startedAt, now);

    // Immediately start the next interval synchronously before ringing/awaiting anything
    // so the timer never waits for the user to react or dismiss a notification.
    if (isLast) {
      void fireChime();
      stopTimer(true);
      showToast(`Session complete · ${upcomingCount} chime(s)`, 4000);
      return;
    }

    const next = computeNextFire(settings, now);
    timer.nextFireAt = next.nextFireAt;
    timer.currentDurationMs = next.durationMs;
    saveTimerSnapshot(timer);
    updateDialDOM(now);

    void fireChime();
  } else {
    updateDocumentTitle();
  }
}

async function requestPerm(): Promise<PermState> {
  return nativeAndroid ? requestNativeNotificationPermission() : requestNotificationPermission();
}

async function startTimer(): Promise<void> {
  await audioEngine.unlock();

  // Prompt gracefully on first start if user hasn't decided notification permission yet
  if (permission === 'default' && settings.deliveryMode !== 'sound_only') {
    permission = await requestPerm();
  }

  const now = Date.now();
  let nextFireAt: number;
  let durationMs: number;

  if (timer.pausedRemainingMs !== null && timer.pausedRemainingMs >= 1000 && !settings.alignToClock) {
    nextFireAt = now + timer.pausedRemainingMs;
    durationMs = Math.max(timer.currentDurationMs, timer.pausedRemainingMs);
  } else {
    const next = computeNextFire(settings, now);
    nextFireAt = next.nextFireAt;
    durationMs = next.durationMs;
  }

  timer = {
    running: true,
    startedAt: timer.startedAt ?? now,
    nextFireAt,
    currentDurationMs: durationMs,
    chimeCount: timer.chimeCount,
    pausedRemainingMs: null,
  };
  saveTimerSnapshot(timer);

  worker.postMessage({ type: 'start' });
  startAnimationLoop();
  syncWakeLock();
  syncKeepAliveAudio();
  schedulePushSync(true);
  render();
}

function pauseTimer(): void {
  const now = Date.now();
  const rem = timer.nextFireAt !== null ? Math.max(0, timer.nextFireAt - now) : null;
  timer = {
    ...timer,
    running: false,
    nextFireAt: null,
    pausedRemainingMs: settings.alignToClock ? null : rem,
  };
  saveTimerSnapshot(timer);
  worker.postMessage({ type: 'stop' });
  stopAnimationLoop();
  syncWakeLock();
  syncKeepAliveAudio();
  schedulePushSync(true);
  updateDocumentTitle();
  render();
}

function stopTimer(resetCount = false): void {
  const baseMs = getBaseIntervalMs(settings);
  if (resetCount) {
    lastHandledChimeKey = '';
    chimeSuppressOsByKey.clear();
  }
  timer = {
    running: false,
    startedAt: null,
    nextFireAt: null,
    currentDurationMs: baseMs,
    chimeCount: resetCount ? 0 : timer.chimeCount,
    pausedRemainingMs: null,
  };
  saveTimerSnapshot(timer);
  worker.postMessage({ type: 'stop' });
  stopAnimationLoop();
  syncWakeLock();
  syncKeepAliveAudio();
  schedulePushSync(true);
  updateDocumentTitle();
  render();
}

function snoozeOneMinute(): void {
  const now = Date.now();
  timer = {
    ...timer,
    running: true,
    startedAt: timer.startedAt ?? now,
    nextFireAt: now + 60_000,
    currentDurationMs: 60_000,
    pausedRemainingMs: null,
  };
  saveTimerSnapshot(timer);
  worker.postMessage({ type: 'start' });
  startAnimationLoop();
  syncWakeLock();
  syncKeepAliveAudio();
  schedulePushSync(true);
  showToast('Snoozed · next chime in 1 minute');
  render();
}

function startAnimationLoop(): void {
  if (rafId !== null) return;
  const step = () => {
    if (!timer.running) {
      rafId = null;
      return;
    }
    const now = Date.now();
    // Double-check firing inside RAF too for crisp visual precision when tab is focused
    if (timer.nextFireAt !== null && now >= timer.nextFireAt) {
      handleTimerTick(now);
    }
    updateDialDOM(now);
    rafId = window.requestAnimationFrame(step);
  };
  rafId = window.requestAnimationFrame(step);
}

function stopAnimationLoop(): void {
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function getTodayChimeCount(): number {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const cutoff = startOfToday.getTime();
  return logEntries.filter((e) => e.timestamp >= cutoff && !e.skippedQuiet).length;
}

function updateDialDOM(now: number): void {
  const timeEl = document.getElementById('dial-time');
  const subEl = document.getElementById('dial-sub');
  const metaEl = document.getElementById('dial-meta');
  const eyebrowEl = document.getElementById('dial-eyebrow');
  const ringEl = document.getElementById('dial-progress');
  const dotEl = document.getElementById('brand-status-dot');

  if (!timeEl || !subEl || !metaEl || !eyebrowEl || !ringEl) return;

  const baseMs = getBaseIntervalMs(settings);
  let remainingMs: number;
  let progress = 0;

  if (timer.running && timer.nextFireAt !== null) {
    remainingMs = Math.max(0, timer.nextFireAt - now);
    const total = Math.max(1000, timer.currentDurationMs || baseMs);
    progress = Math.min(1, Math.max(0, 1 - remainingMs / total));
  } else if (timer.pausedRemainingMs !== null) {
    remainingMs = timer.pausedRemainingMs;
    const total = Math.max(1000, timer.currentDurationMs || baseMs);
    progress = Math.min(1, Math.max(0, 1 - remainingMs / total));
  } else {
    remainingMs = baseMs;
    progress = 0;
  }

  const formatted = formatCountdown(remainingMs, settings.showSecondsInDial);
  timeEl.textContent = formatted;
  timeEl.classList.toggle('compact', formatted.length > 5);

  const offset = DIAL_CIRCUMFERENCE * (1 - progress);
  ringEl.setAttribute('stroke-dashoffset', offset.toFixed(2));

  const quietNow = isWithinQuietHours(settings, new Date(now));

  if (timer.running && timer.nextFireAt !== null) {
    eyebrowEl.textContent = quietNow ? 'QUIET HOURS' : 'NEXT CHIME';
    eyebrowEl.classList.toggle('active', !quietNow);
    subEl.textContent = `at ${formatClockTime(new Date(timer.nextFireAt))}`;
    metaEl.textContent = `Chime #${timer.chimeCount + 1} · Every ${formatIntervalLabel(settings)}${settings.alignToClock ? ' · Aligned' : ''}${settings.jitterPercent > 0 ? ` · ±${settings.jitterPercent}%` : ''}`;
  } else if (timer.pausedRemainingMs !== null) {
    eyebrowEl.textContent = 'PAUSED';
    eyebrowEl.classList.remove('active');
    subEl.textContent = `${timer.chimeCount} chime${timer.chimeCount === 1 ? '' : 's'} so far`;
    metaEl.textContent = `Press Space to resume`;
  } else {
    eyebrowEl.textContent = 'READY';
    eyebrowEl.classList.remove('active');
    subEl.textContent = `Every ${formatIntervalLabel(settings)}${settings.alignToClock ? ' on the clock' : ''}`;
    const today = getTodayChimeCount();
    metaEl.textContent = today > 0 ? `${today} chime${today === 1 ? '' : 's'} today` : 'Set interval & press Start';
  }

  if (dotEl) {
    dotEl.className = `status-dot${timer.running ? (quietNow ? ' quiet' : ' running') : ''}`;
  }
}

function renderLogSection(): void {
  const container = document.getElementById('log-card-root');
  if (!container) return;

  const todayCount = getTodayChimeCount();
  const visible = logEntries.slice(0, 12);

  container.innerHTML = `
    <div class="log-header">
      <div class="log-title-group">
        ${icons.clock(14)}
        <span style="font-size:13.5px;font-weight:600;letter-spacing:-0.01em">Recent Chimes</span>
        <span class="count-pill">Today: ${todayCount}</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        ${
          logEntries.length > 0
            ? `<button class="btn btn-ghost btn-sm" id="btn-clear-log" type="button">Clear</button>`
            : ''
        }
        <button class="btn btn-ghost btn-sm" id="btn-toggle-log" type="button" aria-expanded="${logExpanded}">
          ${logExpanded ? 'Hide' : 'Show'}
        </button>
      </div>
    </div>
    ${
      logExpanded
        ? visible.length > 0
          ? `<div class="log-list">
              ${visible
                .map(
                  (entry) => `
                  <div class="log-row">
                    <span class="log-time">${formatClockTime(new Date(entry.timestamp))}</span>
                    <span class="log-num">#${entry.count} · ${escapeHtml(entry.intervalLabel)}</span>
                    <span class="log-msg" style="${entry.skippedQuiet ? 'color:var(--text-tertiary);font-style:italic' : ''}">${escapeHtml(entry.body)}</span>
                  </div>`
                )
                .join('')}
            </div>`
          : `<div class="log-empty">No chimes recorded yet. Start the timer or press Test.</div>`
        : ''
    }
  `;

  document.getElementById('btn-toggle-log')?.addEventListener('click', () => {
    logExpanded = !logExpanded;
    renderLogSection();
  });
  document.getElementById('btn-clear-log')?.addEventListener('click', () => {
    logEntries = [];
    saveLog(logEntries);
    renderLogSection();
    updateDialDOM(Date.now());
  });
}

function renderSwitch(id: string, checked: boolean, label: string, desc: string): string {
  return `
    <div class="toggle-row">
      <div class="toggle-copy">
        <span class="toggle-title">${label}</span>
        <span class="toggle-desc">${desc}</span>
      </div>
      <button
        type="button"
        role="switch"
        class="switch"
        id="${id}"
        aria-checked="${checked}"
        aria-label="${label}"
      ></button>
    </div>
  `;
}

function renderNoticeBar(): string {
  if (isIOSNonStandalone() && permission === 'unsupported') {
    return `
      <div class="notice-bar">
        <div class="notice-bar-copy">
          ${icons.bell(15)}
          <span><strong>Tip for iPhone/iPad:</strong> Tap Share → <em>Add to Home Screen</em> to enable system notifications.</span>
        </div>
      </div>`;
  }
  if (permission === 'unsupported') {
    return `
      <div class="notice-bar warning">
        <div class="notice-bar-copy">
          ${icons.bellOff(15)}
          <span>This browser doesn't support system notifications — custom sounds and visual pulses still work.</span>
        </div>
      </div>`;
  }
  if (permission === 'denied') {
    return `
      <div class="notice-bar danger">
        <div class="notice-bar-copy">
          ${icons.bellOff(15)}
          <span><strong>Notifications blocked:</strong> ${
            nativeAndroid
              ? 'Allow notifications for Time Feel in Android Settings so your chime sound can ring.'
              : 'Allow notifications for this site in your browser settings to show OS banners.'
          }</span>
        </div>
      </div>`;
  }
  if (permission === 'default' && settings.deliveryMode !== 'sound_only') {
    return `
      <div class="notice-bar">
        <div class="notice-bar-copy">
          ${icons.bell(15)}
          <span><strong>Enable notifications</strong> ${
            nativeAndroid
              ? 'so Time Feel can ring your chosen chime sound even when closed or locked.'
              : 'so Time Feel can alert you even when this tab is in the background.'
          }</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="btn-enable-notif">Enable</button>
      </div>`;
  }
  return '';
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;

  const quickList = settings.intervalUnit === 'minutes' ? QUICK_INTERVALS_MIN : QUICK_INTERVALS_SEC;
  const allPresets = [...BUILTIN_PRESETS, ...customPresets];
  const quietNow = isWithinQuietHours(settings, new Date());

  const permBadgeClass =
    permission === 'granted' ? 'granted' : permission === 'denied' ? 'denied' : '';
  const permBadgeText =
    permission === 'granted'
      ? 'Alerts On'
      : permission === 'denied'
        ? 'Blocked'
        : permission === 'unsupported'
          ? 'Audio Only'
          : 'Enable Alerts';

  const pitchLabel =
    settings.pitch < 0.85
      ? 'Deep'
      : settings.pitch < 0.96
        ? 'Warm'
        : settings.pitch <= 1.04
          ? 'Natural'
          : settings.pitch <= 1.25
            ? 'Bright'
            : 'Crisp';

  app.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          ${icons.brandMark()}
          <div class="brand-text">
            <span class="brand-name">Time Feel</span>
            <span id="brand-status-dot" class="status-dot${timer.running ? (quietNow ? ' quiet' : ' running') : ''}" title="${timer.running ? 'Timer active' : 'Timer idle'}"></span>
          </div>
        </div>

        <div class="topbar-actions">
          ${
            installPrompt
              ? `<button type="button" class="btn btn-sm" id="btn-install">${icons.download(14)}<span>Install</span></button>`
              : ''
          }
          <button
            type="button"
            class="btn btn-badge ${settings.muted ? 'muted-warn' : permBadgeClass}"
            id="btn-perm-badge"
            title="Notification status"
          >
            ${settings.muted ? icons.volumeMute(13) : permission === 'granted' ? icons.bell(13) : icons.bellOff(13)}
            <span>${settings.muted ? 'Muted' : permBadgeText}</span>
          </button>
          <button
            type="button"
            class="btn btn-icon"
            id="btn-mute"
            title="${settings.muted ? 'Unmute sound (M)' : 'Mute sound (M)'}"
            aria-label="${settings.muted ? 'Unmute sound' : 'Mute sound'}"
          >
            ${settings.muted ? icons.volumeMute(16) : icons.volume(16)}
          </button>
        </div>
      </header>

      ${renderNoticeBar()}

      <section class="card hero-card" aria-label="Interval timer">
        <div class="dial-wrap" id="dial-wrap">
          <div class="dial-pulse-ring" aria-hidden="true"></div>
          <svg class="dial-svg" viewBox="0 0 240 240" aria-hidden="true">
            <circle class="dial-ticks" cx="120" cy="120" r="115" />
            <circle class="dial-track" cx="120" cy="120" r="${DIAL_RADIUS}" />
            <circle
              id="dial-progress"
              class="dial-progress"
              cx="120"
              cy="120"
              r="${DIAL_RADIUS}"
              stroke-dasharray="${DIAL_CIRCUMFERENCE.toFixed(2)}"
              stroke-dashoffset="${DIAL_CIRCUMFERENCE.toFixed(2)}"
            />
          </svg>
          <div class="dial-center">
            <span class="dial-eyebrow" id="dial-eyebrow">READY</span>
            <span class="dial-time" id="dial-time">05:00</span>
            <span class="dial-sub" id="dial-sub">Every 5m</span>
            <span class="dial-meta" id="dial-meta"></span>
          </div>
        </div>

        <div class="hero-controls">
          <button
            type="button"
            class="btn btn-primary btn-lg${timer.running ? ' is-running' : ''}"
            id="btn-start-pause"
          >
            ${timer.running ? icons.pause(16) : icons.play(16)}
            <span>${timer.running ? 'Pause' : timer.pausedRemainingMs !== null ? 'Resume' : 'Start'}</span>
            <kbd class="kbd hide-mobile">Space</kbd>
          </button>
          <button type="button" class="btn btn-lg" id="btn-test">
            ${icons.bell(15)}
            <span>Test</span>
            <kbd class="kbd hide-mobile">T</kbd>
          </button>
          <button
            type="button"
            class="btn btn-lg btn-ghost"
            id="btn-reset"
            ${!timer.running && timer.pausedRemainingMs === null && timer.chimeCount === 0 ? 'disabled' : ''}
          >
            ${icons.reset(15)}
            <span>Reset</span>
            <kbd class="kbd hide-mobile">R</kbd>
          </button>
        </div>

        <div class="push-status-pill ${getPushStatusCopy().tone}" id="push-status-pill">
          <span class="push-dot"></span>
          <span>${escapeHtml(getPushStatusCopy().text)}</span>
        </div>

        <div class="interval-panel">
          <div class="interval-row">
            <div class="pill-group" role="group" aria-label="Quick intervals">
              ${quickList
                .map(
                  (val) => `
                  <button
                    type="button"
                    class="pill${settings.intervalValue === val ? ' active' : ''}"
                    data-quick-interval="${val}"
                  >
                    ${val}${settings.intervalUnit === 'minutes' ? 'm' : 's'}
                  </button>`
                )
                .join('')}
            </div>

            <div class="custom-interval">
              <span class="custom-interval-label">Every</span>
              <input
                type="number"
                id="input-interval"
                min="0.25"
                max="720"
                step="${settings.intervalUnit === 'minutes' ? '1' : '5'}"
                value="${settings.intervalValue}"
                aria-label="Custom interval value"
              />
              <div class="unit-toggle" role="group" aria-label="Interval unit">
                <button
                  type="button"
                  class="unit-btn${settings.intervalUnit === 'minutes' ? ' active' : ''}"
                  data-unit="minutes"
                >min</button>
                <button
                  type="button"
                  class="unit-btn${settings.intervalUnit === 'seconds' ? ' active' : ''}"
                  data-unit="seconds"
                >sec</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="card presets-card" aria-label="Saved presets">
        <div class="presets-list">
          <span class="presets-label">Presets</span>
          ${allPresets
            .map(
              (preset) => `
              <div class="preset-chip" style="padding-right:${preset.builtIn ? '10px' : '6px'}">
                <button
                  type="button"
                  data-preset-id="${escapeHtml(preset.id)}"
                  style="border:none;background:transparent;padding:0;color:inherit;font:inherit;cursor:pointer"
                >${escapeHtml(preset.name)}</button>
                ${
                  preset.builtIn
                    ? ''
                    : `<button type="button" class="preset-delete" data-delete-preset="${escapeHtml(preset.id)}" aria-label="Delete ${escapeHtml(preset.name)}">${icons.x(11)}</button>`
                }
              </div>`
            )
            .join('')}
        </div>

        ${
          savePresetOpen
            ? `<form class="save-preset-form" id="save-preset-form">
                <input type="text" class="input input-sm" id="preset-name-input" placeholder="Preset name…" maxlength="24" required />
                <button type="submit" class="btn btn-primary btn-sm">Save</button>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-preset">Cancel</button>
              </form>`
            : `<button type="button" class="btn btn-sm" id="btn-open-save-preset">${icons.plus(13)}<span>Save Preset</span></button>`
        }
      </section>

      <section class="settings-grid" aria-label="Customization">
        <!-- Sound & Acoustics Panel -->
        <article class="card panel">
          <div class="panel-header">
            <h2 class="panel-title">${icons.soundWave(15)}<span>Sound &amp; Acoustics</span></h2>
            <button type="button" class="btn btn-sm" id="btn-preview-sound">
              <span class="wave-bars${previewingSound ? ' playing' : ''}" id="preview-wave" aria-hidden="true">
                <span></span><span></span><span></span>
              </span>
              <span>Preview</span>
            </button>
          </div>

          <div class="field-group">
            <span class="field-label">Chime Tone</span>
            <div class="sound-grid">
              ${SOUND_CATALOG.map(
                (s) => `
                <button
                  type="button"
                  class="sound-card${settings.soundId === s.id ? ' active' : ''}"
                  data-sound="${s.id}"
                >
                  <span class="sound-card-name">
                    <span>${escapeHtml(s.label)}</span>
                    ${settings.soundId === s.id ? icons.check(13) : ''}
                  </span>
                  <span class="sound-card-tag">${escapeHtml(s.tagline)}</span>
                </button>`
              ).join('')}
            </div>
          </div>

          <div class="custom-audio-box">
            <span class="custom-audio-name" id="custom-audio-label">
              ${customAudioMeta ? `Custom: ${escapeHtml(customAudioMeta.name)} (${(customAudioMeta.size / 1024).toFixed(0)} KB)` : 'Upload your own .mp3, .wav, .ogg, or .m4a (max 5 MB)'}
            </span>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
              <label class="btn btn-sm" style="cursor:pointer">
                ${icons.upload(12)}
                <span>${customAudioMeta ? 'Replace' : 'Upload'}</span>
                <input type="file" id="input-custom-audio" accept="audio/*" class="sr-only" />
              </label>
              ${
                customAudioMeta
                  ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-remove-audio" aria-label="Remove custom audio">${icons.trash(13)}</button>`
                  : ''
              }
            </div>
          </div>

          <div class="two-col">
            <div class="field-group">
              <div class="field-label-row">
                <label class="field-label" for="range-volume">Volume</label>
                <span class="field-value" id="val-volume">${Math.round(settings.volume * 100)}%</span>
              </div>
              <input type="range" id="range-volume" min="0" max="100" step="1" value="${Math.round(settings.volume * 100)}" />
            </div>

            <div class="field-group">
              <div class="field-label-row">
                <label class="field-label" for="range-pitch">Pitch / Speed</label>
                <span class="field-value" id="val-pitch">${settings.pitch.toFixed(2)}× · ${pitchLabel}</span>
              </div>
              <input type="range" id="range-pitch" min="0.6" max="1.6" step="0.05" value="${settings.pitch}" />
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">Chime Repeats</span>
            <div class="segmented" role="group" aria-label="Chime repeats">
              ${([1, 2, 3] as const)
                .map(
                  (n) =>
                    `<button type="button" class="seg-btn${settings.repeatCount === n ? ' active' : ''}" data-repeat="${n}">${n === 1 ? 'Single' : n === 2 ? 'Double (2×)' : 'Triple (3×)'}</button>`
                )
                .join('')}
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="select-delivery">Sound Delivery</label>
            <select id="select-delivery" class="select">
              <option value="custom_silent"${settings.deliveryMode === 'custom_silent' ? ' selected' : ''}>Custom Sound + Silent Banner (Best)</option>
              <option value="os_default"${settings.deliveryMode === 'os_default' ? ' selected' : ''}>OS Default Sound + Banner</option>
              <option value="sound_only"${settings.deliveryMode === 'sound_only' ? ' selected' : ''}>Custom Sound Only (No Banner)</option>
              <option value="banner_only"${settings.deliveryMode === 'banner_only' ? ' selected' : ''}>Banner Only (Silent)</option>
            </select>
            <span class="field-hint">${
              nativeAndroid
                ? 'All 7 built-in tones use native Android notification channels and play even when Time Feel is closed or your screen is locked. Uploaded custom audio plays in Preview / Sound Only mode (falls back to Singing Bowl when locked).'
                : "Custom chimes play via Web Audio while Time Feel is open (including background tabs when audio isn't suspended). When closed or screen-locked, browsers don't let PWAs override OS notification sounds, so Web Push falls back to your phone's default sound."
            }</span>
          </div>

          <div class="field-group">
            <span class="field-label">Accent Theme</span>
            <div class="swatch-row" role="group" aria-label="Accent color">
              ${ACCENTS.map(
                (a) => `
                <button
                  type="button"
                  class="swatch${settings.accent === a.id ? ' active' : ''}"
                  data-accent="${a.id}"
                  title="${a.label}"
                  aria-label="${a.label} accent"
                >
                  <span class="swatch-dot" style="background:${a.hex}"></span>
                </button>`
              ).join('')}
            </div>
          </div>
        </article>

        <!-- Notification & Behavior Panel -->
        <article class="card panel">
          <div class="panel-header">
            <h2 class="panel-title">${icons.sliders(15)}<span>Notification &amp; Behavior</span></h2>
          </div>

          <div class="field-group">
            <label class="field-label" for="input-title">Notification Title</label>
            <input
              type="text"
              class="input"
              id="input-title"
              maxlength="60"
              value="${escapeHtml(settings.notificationTitle)}"
              placeholder="Time Check"
            />
          </div>

          <div class="field-group">
            <span class="field-label">Message Style</span>
            <div class="segmented" role="group" aria-label="Message style">
              <button type="button" class="seg-btn${settings.messageMode === 'mindful' ? ' active' : ''}" data-msg-mode="mindful">Mindful</button>
              <button type="button" class="seg-btn${settings.messageMode === 'time_only' ? ' active' : ''}" data-msg-mode="time_only">Time</button>
              <button type="button" class="seg-btn${settings.messageMode === 'custom' ? ' active' : ''}" data-msg-mode="custom">Custom</button>
            </div>
            ${
              settings.messageMode === 'custom'
                ? `<input
                    type="text"
                    class="input"
                    id="input-custom-msg"
                    maxlength="140"
                    value="${escapeHtml(settings.customMessage)}"
                    placeholder="{time} · {count} chime(s)"
                  />
                  <div class="token-strip">
                    <span class="field-hint" style="margin-right:2px">Insert:</span>
                    ${['{time}', '{count}', '{elapsed}', '{interval}']
                      .map((tok) => `<button type="button" class="token-btn" data-token="${tok}">${tok}</button>`)
                      .join('')}
                  </div>`
                : `<span class="field-hint">${settings.messageMode === 'mindful' ? 'Cycles through calm time-awareness prompts each chime.' : 'Shows the current clock time and interval length.'}</span>`
            }
          </div>

          <div class="two-col">
            <div class="field-group">
              <label class="field-label" for="select-vibration">Vibration (Mobile)</label>
              <select id="select-vibration" class="select">
                <option value="off"${settings.vibration === 'off' ? ' selected' : ''}>Off</option>
                <option value="gentle"${settings.vibration === 'gentle' ? ' selected' : ''}>Gentle</option>
                <option value="double"${settings.vibration === 'double' ? ' selected' : ''}>Double Tap</option>
                <option value="pulse"${settings.vibration === 'pulse' ? ' selected' : ''}>Triple Pulse</option>
              </select>
            </div>

            <div class="field-group">
              <label class="field-label" for="select-session-limit">Auto-Stop</label>
              <select id="select-session-limit" class="select">
                ${(Object.keys(SESSION_LIMIT_LABELS) as SessionLimit[])
                  .map(
                    (key) =>
                      `<option value="${key}"${settings.sessionLimit === key ? ' selected' : ''}>${SESSION_LIMIT_LABELS[key]}</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">Organic Jitter</span>
            <div class="segmented" role="group" aria-label="Random jitter">
              ${[0, 10, 25]
                .map(
                  (j) =>
                    `<button type="button" class="seg-btn${settings.jitterPercent === j ? ' active' : ''}" data-jitter="${j}">${j === 0 ? 'Exact' : `±${j}% random`}</button>`
                )
                .join('')}
            </div>
          </div>

          <div class="toggle-list">
            ${
              nativeAndroid
                ? ''
                : renderSwitch('sw-bgpush', settings.backgroundPush, 'Background push (when closed)', 'Encrypted Web Push wakes your device even when closed or locked')
            }
            ${renderSwitch('sw-align', settings.alignToClock, 'Align to clock', 'Chime cleanly on :00, :15, :30, :45 boundaries')}
            ${renderSwitch('sw-quiet', settings.quietHoursEnabled, 'Quiet hours', 'Skip chimes automatically during a time window')}
            ${
              settings.quietHoursEnabled
                ? `<div class="quiet-range">
                    <input type="time" id="input-quiet-start" value="${escapeHtml(settings.quietStart)}" aria-label="Quiet hours start" />
                    <span class="field-hint">to</span>
                    <input type="time" id="input-quiet-end" value="${escapeHtml(settings.quietEnd)}" aria-label="Quiet hours end" />
                  </div>`
                : ''
            }
            ${renderSwitch('sw-require-int', settings.requireInteraction, 'Sticky notification', 'Keep notification visible until dismissed')}
            ${renderSwitch('sw-flash', settings.flashTitle, 'Flash browser tab title', 'Briefly blink the tab title when a chime fires')}
            ${renderSwitch('sw-seconds', settings.showSecondsInDial, 'Show seconds in dial', 'Switch to calm minute-only display when off')}
            ${renderSwitch('sw-wakelock', settings.wakeLock, 'Keep screen awake', 'Prevents display sleep while timer is running')}
            ${renderSwitch('sw-keepalive', settings.keepAliveAudio, 'Background audio keep-alive', 'Reduces timer throttling on mobile & background tabs')}
          </div>
        </article>
      </section>

      <section class="card log-card" id="log-card-root" aria-label="Recent chimes log"></section>

      <footer class="footer-note">
        <div>${
          nativeAndroid
            ? 'Native Android build: scheduled chimes use exact local alarms and per-tone Notification Channels — works offline, closed, or locked.'
            : 'Works offline as an installed PWA. With Background Push active, scheduled chimes arrive even when the tab is closed or your phone is locked.'
        }</div>
        <div class="footer-shortcuts hide-mobile">
          <span class="footer-shortcut"><kbd class="kbd">Space</kbd> Start/Pause</span>
          <span class="footer-shortcut"><kbd class="kbd">T</kbd> Test</span>
          <span class="footer-shortcut"><kbd class="kbd">R</kbd> Reset</span>
          <span class="footer-shortcut"><kbd class="kbd">M</kbd> Mute</span>
        </div>
      </footer>
    </div>

    <div id="toast-container" class="toast-container" aria-live="polite"></div>
    ${
      pendingUpdateWorker
        ? `<div class="update-banner">
            <span>Update available</span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-apply-update">Reload</button>
          </div>`
        : ''
    }
  `;

  bindEvents();
  renderLogSection();
  updateDialDOM(Date.now());
}

function bindEvents(): void {
  document.getElementById('btn-enable-notif')?.addEventListener('click', async () => {
    permission = await requestPerm();
    if (permission === 'granted' && (nativeAndroid || settings.backgroundPush)) {
      schedulePushSync(true);
    }
    render();
    if (permission === 'granted') {
      showToast(nativeAndroid ? 'Notifications & Android sound channels enabled' : 'Notifications & background push enabled');
    }
  });

  document.getElementById('btn-perm-badge')?.addEventListener('click', async () => {
    if (settings.muted) {
      updateSettings({ muted: false });
      return;
    }
    if (permission === 'default') {
      permission = await requestPerm();
      if (permission === 'granted' && (nativeAndroid || settings.backgroundPush)) {
        schedulePushSync(true);
      }
      render();
    } else if (permission === 'granted') {
      await fireChime({ isTest: true });
    } else if (permission === 'denied') {
      showToast(nativeAndroid ? 'Enable notifications for Time Feel in Android Settings' : 'Enable notifications in your browser site settings');
    }
  });

  document.getElementById('btn-install')?.addEventListener('click', async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const res = await installPrompt.userChoice;
    if (res.outcome === 'accepted') {
      showToast('Time Feel installed');
    }
    installPrompt = null;
    render();
  });

  document.getElementById('btn-mute')?.addEventListener('click', () => {
    updateSettings({ muted: !settings.muted });
    showToast(settings.muted ? 'Sound muted' : 'Sound unmuted');
  });

  document.getElementById('btn-start-pause')?.addEventListener('click', () => {
    if (timer.running) {
      pauseTimer();
    } else {
      void startTimer();
    }
  });

  document.getElementById('btn-test')?.addEventListener('click', async () => {
    await audioEngine.unlock();
    if (permission === 'default' && settings.deliveryMode !== 'sound_only') {
      permission = await requestPerm();
      render();
    }
    await fireChime({ isTest: true });
  });

  document.getElementById('btn-reset')?.addEventListener('click', () => {
    stopTimer(true);
    showToast('Timer reset');
  });

  document.querySelectorAll<HTMLButtonElement>('[data-quick-interval]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.dataset.quickInterval);
      if (Number.isFinite(val)) updateSettings({ intervalValue: val });
    });
  });

  const intervalInput = document.getElementById('input-interval') as HTMLInputElement | null;
  intervalInput?.addEventListener('change', () => {
    updateSettings({ intervalValue: clampInterval(intervalInput.value) });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-unit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const unit = btn.dataset.unit as AppSettings['intervalUnit'];
      const newVal = unit === 'seconds' ? (settings.intervalUnit === 'minutes' && settings.intervalValue <= 2 ? settings.intervalValue * 60 : 30) : Math.max(1, Math.round(settings.intervalValue / 60));
      if (unit !== settings.intervalUnit) {
        updateSettings({ intervalUnit: unit, intervalValue: clampInterval(newVal) });
      }
    });
  });

  // Presets
  document.querySelectorAll<HTMLButtonElement>('[data-preset-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.presetId;
      const preset = [...BUILTIN_PRESETS, ...customPresets].find((p) => p.id === id);
      if (!preset) return;
      updateSettings(preset.settings);
      showToast(`Loaded "${preset.name}"`);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-delete-preset]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.deletePreset;
      customPresets = customPresets.filter((p) => p.id !== id);
      saveCustomPresets(customPresets);
      render();
    });
  });

  document.getElementById('btn-open-save-preset')?.addEventListener('click', () => {
    savePresetOpen = true;
    render();
    document.getElementById('preset-name-input')?.focus();
  });

  document.getElementById('btn-cancel-preset')?.addEventListener('click', () => {
    savePresetOpen = false;
    render();
  });

  document.getElementById('save-preset-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('preset-name-input') as HTMLInputElement | null;
    const name = input?.value.trim();
    if (!name) return;
    const nextPreset: Preset = {
      id: `custom-${Date.now()}`,
      name,
      settings: {
        intervalValue: settings.intervalValue,
        intervalUnit: settings.intervalUnit,
        jitterPercent: settings.jitterPercent,
        alignToClock: settings.alignToClock,
        soundId: settings.soundId,
        volume: settings.volume,
        pitch: settings.pitch,
        repeatCount: settings.repeatCount,
        deliveryMode: settings.deliveryMode,
        notificationTitle: settings.notificationTitle,
        messageMode: settings.messageMode,
        customMessage: settings.customMessage,
        vibration: settings.vibration,
      },
    };
    customPresets = [...customPresets, nextPreset];
    saveCustomPresets(customPresets);
    savePresetOpen = false;
    showToast(`Saved preset "${name}"`);
    render();
  });

  // Sound & Acoustics
  document.getElementById('btn-preview-sound')?.addEventListener('click', () => {
    void playConfiguredSound(true);
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sound]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const soundId = btn.dataset.sound as SoundId;
      if (soundId === 'custom' && !customAudioMeta) {
        showToast('Upload a custom audio file below (falls back to Singing Bowl until uploaded)');
      }
      updateSettings({ soundId }, { resetIfIntervalChanged: false });
      void playConfiguredSound(true);
    });
  });

  const fileInput = document.getElementById('input-custom-audio') as HTMLInputElement | null;
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_CUSTOM_AUDIO_BYTES) {
      showToast('File too large — max 5 MB');
      fileInput.value = '';
      return;
    }
    try {
      const data = await file.arrayBuffer();
      await saveCustomAudio({
        name: file.name,
        mimeType: file.type || 'audio/mpeg',
        size: file.size,
        updatedAt: Date.now(),
        data,
      });
      audioEngine.invalidateCustomBuffer();
      customAudioMeta = await getCustomAudioMeta();
      updateSettings({ soundId: 'custom' }, { resetIfIntervalChanged: false });
      showToast(`Saved "${file.name}"`);
      void playConfiguredSound(true);
    } catch {
      showToast('Could not save audio file');
    }
  });

  document.getElementById('btn-remove-audio')?.addEventListener('click', async () => {
    await deleteCustomAudio();
    audioEngine.invalidateCustomBuffer();
    customAudioMeta = null;
    updateSettings(
      { soundId: settings.soundId === 'custom' ? 'bowl' : settings.soundId },
      { resetIfIntervalChanged: false }
    );
    showToast('Custom audio removed');
  });

  const volumeRange = document.getElementById('range-volume') as HTMLInputElement | null;
  volumeRange?.addEventListener('input', () => {
    const v = Number(volumeRange.value) / 100;
    const label = document.getElementById('val-volume');
    if (label) label.textContent = `${volumeRange.value}%`;
    updateSettings({ volume: v }, { reRender: false, resetIfIntervalChanged: false });
  });

  const pitchRange = document.getElementById('range-pitch') as HTMLInputElement | null;
  pitchRange?.addEventListener('input', () => {
    const p = Number(pitchRange.value);
    const label = document.getElementById('val-pitch');
    const tag =
      p < 0.85 ? 'Deep' : p < 0.96 ? 'Warm' : p <= 1.04 ? 'Natural' : p <= 1.25 ? 'Bright' : 'Crisp';
    if (label) label.textContent = `${p.toFixed(2)}× · ${tag}`;
    updateSettings({ pitch: p }, { reRender: false, resetIfIntervalChanged: false });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-repeat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSettings({ repeatCount: Number(btn.dataset.repeat) as 1 | 2 | 3 }, { resetIfIntervalChanged: false });
    });
  });

  const deliverySelect = document.getElementById('select-delivery') as HTMLSelectElement | null;
  deliverySelect?.addEventListener('change', () => {
    updateSettings(
      { deliveryMode: deliverySelect.value as DeliveryMode },
      { resetIfIntervalChanged: false }
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-accent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSettings({ accent: btn.dataset.accent as AppSettings['accent'] }, { resetIfIntervalChanged: false });
    });
  });

  // Notification & Behavior
  const titleInput = document.getElementById('input-title') as HTMLInputElement | null;
  titleInput?.addEventListener('input', () => {
    updateSettings({ notificationTitle: titleInput.value }, { reRender: false, resetIfIntervalChanged: false });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-msg-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSettings({ messageMode: btn.dataset.msgMode as MessageMode }, { resetIfIntervalChanged: false });
    });
  });

  const customMsgInput = document.getElementById('input-custom-msg') as HTMLInputElement | null;
  customMsgInput?.addEventListener('input', () => {
    updateSettings({ customMessage: customMsgInput.value }, { reRender: false, resetIfIntervalChanged: false });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-token]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tok = btn.dataset.token ?? '';
      const input = document.getElementById('input-custom-msg') as HTMLInputElement | null;
      if (!input) return;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      const nextVal = `${input.value.slice(0, start)}${tok}${input.value.slice(end)}`;
      input.value = nextVal;
      input.focus();
      input.setSelectionRange(start + tok.length, start + tok.length);
      updateSettings({ customMessage: nextVal }, { reRender: false, resetIfIntervalChanged: false });
    });
  });

  const vibSelect = document.getElementById('select-vibration') as HTMLSelectElement | null;
  vibSelect?.addEventListener('change', () => {
    const vibration = vibSelect.value as VibrationMode;
    updateSettings({ vibration }, { reRender: false, resetIfIntervalChanged: false });
    triggerVibration(vibration);
  });

  const limitSelect = document.getElementById('select-session-limit') as HTMLSelectElement | null;
  limitSelect?.addEventListener('change', () => {
    updateSettings(
      { sessionLimit: limitSelect.value as SessionLimit },
      { reRender: false, resetIfIntervalChanged: false }
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-jitter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSettings({ jitterPercent: Number(btn.dataset.jitter) }, { resetIfIntervalChanged: false });
    });
  });

  // Toggle switches
  const bindSwitch = (id: string, key: keyof AppSettings, resetInterval = false) => {
    document.getElementById(id)?.addEventListener('click', () => {
      const next = !settings[key];
      updateSettings({ [key]: next } as Partial<AppSettings>, {
        resetIfIntervalChanged: resetInterval,
      });
    });
  };

  bindSwitch('sw-bgpush', 'backgroundPush', false);
  bindSwitch('sw-align', 'alignToClock', true);
  bindSwitch('sw-quiet', 'quietHoursEnabled', false);
  bindSwitch('sw-require-int', 'requireInteraction', false);
  bindSwitch('sw-flash', 'flashTitle', false);
  bindSwitch('sw-seconds', 'showSecondsInDial', false);
  bindSwitch('sw-wakelock', 'wakeLock', false);
  bindSwitch('sw-keepalive', 'keepAliveAudio', false);

  const qStart = document.getElementById('input-quiet-start') as HTMLInputElement | null;
  qStart?.addEventListener('change', () => {
    updateSettings({ quietStart: qStart.value }, { reRender: false, resetIfIntervalChanged: false });
  });

  const qEnd = document.getElementById('input-quiet-end') as HTMLInputElement | null;
  qEnd?.addEventListener('change', () => {
    updateSettings({ quietEnd: qEnd.value }, { reRender: false, resetIfIntervalChanged: false });
  });

  document.getElementById('btn-apply-update')?.addEventListener('click', () => {
    pendingUpdateWorker?.postMessage({ type: 'SKIP_WAITING' });
  });
}

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.code === 'Space') {
    e.preventDefault();
    if (timer.running) pauseTimer();
    else void startTimer();
  } else if (e.key === 't' || e.key === 'T') {
    e.preventDefault();
    void fireChime({ isTest: true });
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault();
    stopTimer(true);
    showToast('Timer reset');
  } else if (e.key === 'm' || e.key === 'M') {
    e.preventDefault();
    updateSettings({ muted: !settings.muted });
    showToast(settings.muted ? 'Sound muted' : 'Sound unmuted');
  }
});

// Visibility change: re-acquire wake lock & catch up display
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void syncWakeLock();
    if (nativeAndroid) {
      void getNativeNotificationPermission().then((p) => {
        if (p !== permission) {
          permission = p;
          render();
        }
      });
      if (timer.running) {
        void reconcileNativeTimerState();
      }
      return;
    }
    if (timer.running) {
      handleTimerTick(Date.now());
      updateDialDOM(Date.now());
    }
  }
});

// PWA install prompt
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e as BeforeInstallPromptEvent;
  render();
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  render();
  showToast('Time Feel installed to your device');
});

// Service Worker registration & notification action callbacks
async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;

  navigator.serviceWorker.addEventListener(
    'message',
    (
      event: MessageEvent<{
        type: string;
        action?: string;
        payload?: {
          type?: 'chime' | 'test';
          count?: number;
          body?: string;
          nextFireAt?: number | null;
          durationMs?: number;
          sessionComplete?: boolean;
        };
      }>
    ) => {
      if (event.data?.type === 'NOTIFICATION_ACTION') {
        if (event.data.action === 'pause' && timer.running) {
          pauseTimer();
          showToast('Paused from notification');
        } else if (event.data.action === 'snooze') {
          snoozeOneMinute();
        }
        return;
      }

      if (event.data?.type === 'PUSH_CHIME' && event.data.payload) {
        const p = event.data.payload;
        const replyPort = event.ports?.[0];
        if (p.type === 'test') {
          triggerDialPulse();
          showToast('Background push received!');
          if (replyPort) {
            const alreadyPlayed =
              settings.deliveryMode === 'custom_silent' &&
              !settings.muted &&
              Date.now() - lastTestCustomPlayedAt < 15_000;
            if (alreadyPlayed) lastTestCustomPlayedAt = 0;
            replyPort.postMessage({ suppressOsSound: alreadyPlayed });
          }
          return;
        }
        // Always start/sync the next countdown immediately without waiting for user input
        if (p.sessionComplete) {
          const playedPromise = fireChime({
            fromPush: true,
            pushCount: p.count,
            pushBody: p.body,
          });
          if (replyPort) {
            void playedPromise.then((suppressOsSound) => replyPort.postMessage({ suppressOsSound }));
          }
          stopTimer(false);
          showToast('Session complete', 4000);
        } else {
          if (
            getBaseIntervalMs(settings) >= 15_000 &&
            typeof p.nextFireAt === 'number' &&
            p.nextFireAt > Date.now()
          ) {
            timer.nextFireAt = p.nextFireAt;
            if (typeof p.durationMs === 'number' && p.durationMs > 0) {
              timer.currentDurationMs = p.durationMs;
            }
            saveTimerSnapshot(timer);
            updateDialDOM(Date.now());
          }
          const playedPromise = fireChime({
            fromPush: true,
            pushCount: p.count,
            pushBody: p.body,
          });
          if (replyPort) {
            void playedPromise.then((suppressOsSound) => replyPort.postMessage({ suppressOsSound }));
          }
        }
      }
    }
  );

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (pendingUpdateWorker) {
      window.location.reload();
    }
  });

  try {
    const reg = await navigator.serviceWorker.register('./sw.js');
    void reg.update().catch(() => undefined);
    if (reg.waiting) {
      pendingUpdateWorker = reg.waiting;
      render();
    }
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) {
          pendingUpdateWorker = nw;
          render();
        }
      });
    });
  } catch {
    // SW registration failed (e.g., unsupported dev context)
  }
}

// URL shortcuts support (?interval=5&autostart=1 or ?test=1)
function handleLaunchParams(): void {
  const params = new URLSearchParams(window.location.search);
  const intervalParam = params.get('interval');
  const unitParam = params.get('unit');
  const autoStart = params.get('autostart') === '1';
  const test = params.get('test') === '1';

  if (intervalParam) {
    const val = clampInterval(intervalParam);
    settings = {
      ...settings,
      intervalValue: val,
      intervalUnit: unitParam === 'seconds' ? 'seconds' : 'minutes',
    };
    saveSettings(settings);
    timer.currentDurationMs = getBaseIntervalMs(settings);
    timer.pausedRemainingMs = null;
  }

  if (intervalParam || autoStart || test) {
    window.history.replaceState({}, '', window.location.pathname);
  }

  if (autoStart) {
    void startTimer();
  } else if (test) {
    window.setTimeout(() => {
      void fireChime({ isTest: true });
    }, 350);
  }
}

// Auto-unlock Web Audio on the first user gesture anywhere on the page
const unlockOnce = () => {
  void audioEngine.unlock().then((ok) => {
    if (ok) {
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
    }
  });
};
window.addEventListener('pointerdown', unlockOnce, { passive: true });
window.addEventListener('keydown', unlockOnce, { passive: true });

async function reconcileNativeTimerState(): Promise<void> {
  if (!nativeAndroid || !timer.running) return;
  const earliest = await getEarliestPendingNativeChime();
  const now = Date.now();
  if (earliest && typeof earliest.fireAt === 'number' && earliest.fireAt > now) {
    timer.nextFireAt = earliest.fireAt;
    if (typeof earliest.durationMs === 'number' && earliest.durationMs > 0) {
      timer.currentDurationMs = earliest.durationMs;
    }
    if (typeof earliest.count === 'number' && earliest.count > 1) {
      timer.chimeCount = Math.max(timer.chimeCount, earliest.count - 1);
    }
    saveTimerSnapshot(timer);
    updateDialDOM(now);
  } else if (timer.nextFireAt !== null && timer.nextFireAt < now - 1000) {
    const next = computeNextFire(settings, now);
    timer.nextFireAt = next.nextFireAt;
    timer.currentDurationMs = next.durationMs;
    saveTimerSnapshot(timer);
    updateDialDOM(now);
  }
  schedulePushSync(true);
}

function handleNativeNotificationReceived(extra: NativeNotificationExtra): void {
  if (extra.type === 'test') {
    triggerDialPulse();
    flashDocumentTitle(extra.title || settings.notificationTitle || 'Time Check');
    return;
  }

  const now = Date.now();
  const count = typeof extra.count === 'number' ? extra.count : timer.chimeCount + 1;
  const chimeKey = `chime-${count}`;
  if (lastHandledChimeKey === chimeKey) {
    return;
  }
  lastHandledChimeKey = chimeKey;

  const title = extra.title || (settings.notificationTitle || 'Time Check').trim();
  const body = extra.body || buildNotificationBody(settings, count, timer.startedAt ? now - timer.startedAt : 0, new Date(now));

  timer.chimeCount = Math.max(timer.chimeCount, count);
  const entry: ChimeLogEntry = {
    id: `${now}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: now,
    title,
    body,
    intervalLabel: extra.intervalLabel || formatIntervalLabel(settings),
    count,
  };
  logEntries = [entry, ...logEntries].slice(0, 60);
  saveLog(logEntries);
  triggerDialPulse();
  flashDocumentTitle(title);
  renderLogSection();

  if (extra.sessionComplete) {
    stopTimer(false);
    showToast(`Session complete · ${count} chime(s)`, 4000);
    return;
  }

  if (typeof extra.nextFireAt === 'number' && extra.nextFireAt > now) {
    timer.nextFireAt = extra.nextFireAt;
    if (typeof extra.durationMs === 'number' && extra.durationMs > 0) {
      timer.currentDurationMs = extra.durationMs;
    }
    saveTimerSnapshot(timer);
    updateDialDOM(now);
  } else if (timer.running) {
    // End of rolling batch reached while app is open — queue the next 48 chimes
    const next = computeNextFire(settings, now);
    timer.nextFireAt = next.nextFireAt;
    timer.currentDurationMs = next.durationMs;
    saveTimerSnapshot(timer);
    updateDialDOM(now);
    schedulePushSync(true);
  }
}

async function bootNativeAndroid(): Promise<void> {
  await initNativeNotifications({
    onReceived: handleNativeNotificationReceived,
    onAction: (actionId) => {
      if (actionId === 'pause' && timer.running) {
        pauseTimer();
        showToast('Paused from notification');
      } else if (actionId === 'snooze') {
        snoozeOneMinute();
      }
    },
  });
  permission = await getNativeNotificationPermission();
  pushStatus = permission === 'granted' ? (settings.deliveryMode === 'sound_only' ? 'disabled' : 'active') : 'needs_permission';
  render();
  if (timer.running) {
    await reconcileNativeTimerState();
  }
}

// Boot
applyAccent(settings.accent);
render();
void getCustomAudioMeta().then((meta) => {
  customAudioMeta = meta;
  if (meta) render();
});
if (nativeAndroid) {
  void bootNativeAndroid();
} else {
  void registerServiceWorker();
}
handleLaunchParams();

// Keep dial running if restored from a fresh snapshot
if (timer.running && timer.nextFireAt !== null) {
  worker.postMessage({ type: 'start' });
  startAnimationLoop();
  syncWakeLock();
  syncKeepAliveAudio();
  if (!nativeAndroid) {
    schedulePushSync(false);
  }
}
