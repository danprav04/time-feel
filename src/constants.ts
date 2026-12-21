import type { AccentDefinition, AppSettings, Preset, SoundDefinition, VibrationMode } from './types';

export const DEFAULT_SETTINGS: AppSettings = {
  intervalValue: 5,
  intervalUnit: 'minutes',
  jitterPercent: 0,
  alignToClock: false,
  soundId: 'bowl',
  volume: 0.85,
  pitch: 1.0,
  repeatCount: 1,
  muted: false,
  deliveryMode: 'custom_silent',
  notificationTitle: 'Time Check',
  messageMode: 'mindful',
  customMessage: '{time} · {count} chime(s) · {elapsed} elapsed',
  vibration: 'gentle',
  requireInteraction: false,
  flashTitle: true,
  wakeLock: false,
  keepAliveAudio: true,
  backgroundPush: true,
  sessionLimit: 'none',
  quietHoursEnabled: false,
  quietStart: '22:00',
  quietEnd: '08:00',
  accent: 'indigo',
  showSecondsInDial: true,
};

export const QUICK_INTERVALS_MIN = [1, 2, 5, 10, 15, 30, 60] as const;
export const QUICK_INTERVALS_SEC = [5, 10, 15, 30, 45, 90] as const;

export const ACCENTS: AccentDefinition[] = [
  { id: 'indigo', label: 'Indigo', hex: '#6366F1', bright: '#A5B4FC', rgb: '99, 102, 241' },
  { id: 'sky', label: 'Sky', hex: '#0EA5E9', bright: '#7DD3FC', rgb: '14, 165, 233' },
  { id: 'emerald', label: 'Emerald', hex: '#10B981', bright: '#6EE7B7', rgb: '16, 185, 129' },
  { id: 'amber', label: 'Amber', hex: '#F59E0B', bright: '#FCD34D', rgb: '245, 158, 11' },
  { id: 'coral', label: 'Coral', hex: '#F43F5E', bright: '#FDA4AF', rgb: '244, 63, 94' },
  { id: 'violet', label: 'Violet', hex: '#8B5CF6', bright: '#C4B5FD', rgb: '139, 92, 246' },
];

export const SOUND_CATALOG: SoundDefinition[] = [
  { id: 'bowl', label: 'Singing Bowl', tagline: 'Warm resonant overtones' },
  { id: 'chime', label: 'Glass Chime', tagline: 'Bright crystalline fifth' },
  { id: 'bell', label: 'Soft Bell', tagline: 'Gentle struck temple tone' },
  { id: 'woodblock', label: 'Woodblock', tagline: 'Crisp hollow focus tap' },
  { id: 'double', label: 'Double Ping', tagline: 'Clean two-note alert' },
  { id: 'horizon', label: 'Horizon Pad', tagline: 'Lush warm triad swell' },
  { id: 'tick', label: 'Subtle Tick', tagline: 'Low minimal stealth pulse' },
  { id: 'custom', label: 'Custom Audio', tagline: 'Your own audio file' },
];

export const MINDFUL_PROMPTS = [
  'Notice the passing moment. Take one unhurried breath.',
  'Pause for a second — drop your shoulders and unclench your jaw.',
  'How fast or slow did this last block feel?',
  'Check in: are you working on what matters right now?',
  'Soften your gaze for a moment and let your eyes rest.',
  'Brief stillness before the next stretch of time.',
  'Notice your posture and the rhythm of your breath.',
  'A gentle marker in the flow of your day.',
];

export const VIBRATION_PATTERNS: Record<Exclude<VibrationMode, 'off'>, number[]> = {
  gentle: [140],
  double: [120, 90, 120],
  pulse: [80, 60, 160, 60, 80],
};

export const BUILTIN_PRESETS: Preset[] = [
  {
    id: 'builtin-mindful-15',
    name: 'Mindful 15m',
    builtIn: true,
    settings: {
      intervalValue: 15,
      intervalUnit: 'minutes',
      alignToClock: true,
      jitterPercent: 0,
      soundId: 'bowl',
      repeatCount: 1,
      messageMode: 'mindful',
      notificationTitle: 'Time Check',
    },
  },
  {
    id: 'builtin-pulse-5',
    name: 'Micro Pulse 5m',
    builtIn: true,
    settings: {
      intervalValue: 5,
      intervalUnit: 'minutes',
      alignToClock: false,
      jitterPercent: 0,
      soundId: 'woodblock',
      repeatCount: 1,
      messageMode: 'time_only',
      notificationTitle: '5m Marker',
    },
  },
  {
    id: 'builtin-focus-25',
    name: 'Focus 25m',
    builtIn: true,
    settings: {
      intervalValue: 25,
      intervalUnit: 'minutes',
      alignToClock: false,
      jitterPercent: 0,
      soundId: 'chime',
      repeatCount: 2,
      messageMode: 'custom',
      customMessage: 'Focus block complete · {elapsed} elapsed',
      notificationTitle: 'Focus Interval',
    },
  },
  {
    id: 'builtin-hourly',
    name: 'Hourly Bell',
    builtIn: true,
    settings: {
      intervalValue: 60,
      intervalUnit: 'minutes',
      alignToClock: true,
      jitterPercent: 0,
      soundId: 'bell',
      repeatCount: 2,
      messageMode: 'time_only',
      notificationTitle: 'On the Hour',
    },
  },
];

export const SESSION_LIMIT_LABELS: Record<AppSettings['sessionLimit'], string> = {
  none: 'Until paused',
  count_5: 'After 5 chimes',
  count_10: 'After 10 chimes',
  count_20: 'After 20 chimes',
  min_30: 'After 30 minutes',
  min_60: 'After 1 hour',
  min_120: 'After 2 hours',
};
