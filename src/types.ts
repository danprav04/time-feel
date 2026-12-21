export type IntervalUnit = 'minutes' | 'seconds';

export type SoundId =
  | 'bowl'
  | 'chime'
  | 'bell'
  | 'woodblock'
  | 'double'
  | 'horizon'
  | 'tick'
  | 'custom';

export type DeliveryMode = 'custom_silent' | 'os_default' | 'sound_only' | 'banner_only';

export type MessageMode = 'custom' | 'mindful' | 'time_only';

export type VibrationMode = 'off' | 'gentle' | 'double' | 'pulse';

export type AccentId = 'indigo' | 'sky' | 'emerald' | 'amber' | 'coral' | 'violet';

export type SessionLimit =
  | 'none'
  | 'count_5'
  | 'count_10'
  | 'count_20'
  | 'min_30'
  | 'min_60'
  | 'min_120';

export interface AppSettings {
  intervalValue: number;
  intervalUnit: IntervalUnit;
  jitterPercent: number; // 0, 10, 25
  alignToClock: boolean;
  soundId: SoundId;
  volume: number; // 0 to 1
  pitch: number; // 0.6 to 1.6
  repeatCount: 1 | 2 | 3;
  muted: boolean;
  deliveryMode: DeliveryMode;
  notificationTitle: string;
  messageMode: MessageMode;
  customMessage: string;
  vibration: VibrationMode;
  requireInteraction: boolean;
  flashTitle: boolean;
  wakeLock: boolean;
  keepAliveAudio: boolean;
  backgroundPush: boolean;
  sessionLimit: SessionLimit;
  quietHoursEnabled: boolean;
  quietStart: string; // HH:MM
  quietEnd: string; // HH:MM
  accent: AccentId;
  showSecondsInDial: boolean;
}

export interface Preset {
  id: string;
  name: string;
  builtIn?: boolean;
  settings: Partial<AppSettings>;
}

export interface ChimeLogEntry {
  id: string;
  timestamp: number;
  title: string;
  body: string;
  intervalLabel: string;
  count: number;
  skippedQuiet?: boolean;
}

export interface CustomAudioMeta {
  name: string;
  mimeType: string;
  size: number;
  updatedAt: number;
}

export interface StoredCustomAudio extends CustomAudioMeta {
  data: ArrayBuffer;
}

export interface TimerSnapshot {
  running: boolean;
  startedAt: number | null;
  nextFireAt: number | null;
  currentDurationMs: number;
  chimeCount: number;
  pausedRemainingMs: number | null;
}

export interface AccentDefinition {
  id: AccentId;
  label: string;
  hex: string;
  bright: string;
  rgb: string;
}

export interface SoundDefinition {
  id: SoundId;
  label: string;
  tagline: string;
}
