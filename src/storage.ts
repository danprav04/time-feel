import { DEFAULT_SETTINGS } from './constants';
import type {
  AppSettings,
  ChimeLogEntry,
  CustomAudioMeta,
  Preset,
  StoredCustomAudio,
  TimerSnapshot,
} from './types';

const SETTINGS_KEY = 'time-feel:settings:v1';
const PRESETS_KEY = 'time-feel:presets:v1';
const LOG_KEY = 'time-feel:log:v1';
const TIMER_KEY = 'time-feel:timer:v1';

const IDB_NAME = 'time-feel-db';
const IDB_VERSION = 1;
const AUDIO_STORE = 'custom-audio';
const AUDIO_KEY = 'active';

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      intervalValue: clampInterval(parsed.intervalValue ?? DEFAULT_SETTINGS.intervalValue),
      volume: clamp(Number(parsed.volume ?? DEFAULT_SETTINGS.volume), 0, 1),
      pitch: clamp(Number(parsed.pitch ?? DEFAULT_SETTINGS.pitch), 0.6, 1.6),
      repeatCount: ([1, 2, 3].includes(Number(parsed.repeatCount))
        ? Number(parsed.repeatCount)
        : 1) as 1 | 2 | 3,
      jitterPercent: ([0, 10, 25].includes(Number(parsed.jitterPercent))
        ? Number(parsed.jitterPercent)
        : 0),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage quota or private mode
  }
}

export function loadCustomPresets(): Preset[] {
  try {
    const raw = localStorage.getItem(PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveCustomPresets(presets: Preset[]): void {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
  } catch {
    // Ignore storage errors
  }
}

export function loadLog(): ChimeLogEntry[] {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 60) : [];
  } catch {
    return [];
  }
}

export function saveLog(entries: ChimeLogEntry[]): void {
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(entries.slice(0, 60)));
  } catch {
    // Ignore storage errors
  }
}

export function loadTimerSnapshot(): TimerSnapshot | null {
  try {
    const raw = localStorage.getItem(TIMER_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as TimerSnapshot;
  } catch {
    return null;
  }
}

export function saveTimerSnapshot(snapshot: TimerSnapshot): void {
  try {
    localStorage.setItem(TIMER_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage errors
  }
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function clampInterval(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 5;
  return Math.min(720, Math.max(0.25, Math.round(num * 100) / 100));
}

// IndexedDB custom audio persistence
function openAudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(AUDIO_STORE)) {
        db.createObjectStore(AUDIO_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveCustomAudio(record: StoredCustomAudio): Promise<void> {
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AUDIO_STORE, 'readwrite');
    tx.objectStore(AUDIO_STORE).put(record, AUDIO_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function loadCustomAudio(): Promise<StoredCustomAudio | null> {
  try {
    const db = await openAudioDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readonly');
      const req = tx.objectStore(AUDIO_STORE).get(AUDIO_KEY);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as StoredCustomAudio | undefined) ?? null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function getCustomAudioMeta(): Promise<CustomAudioMeta | null> {
  const record = await loadCustomAudio();
  if (!record) return null;
  return {
    name: record.name,
    mimeType: record.mimeType,
    size: record.size,
    updatedAt: record.updatedAt,
  };
}

export async function deleteCustomAudio(): Promise<void> {
  const db = await openAudioDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(AUDIO_STORE, 'readwrite');
    tx.objectStore(AUDIO_STORE).delete(AUDIO_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}
