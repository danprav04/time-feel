export interface PushSubscriptionJSONPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface SyncSettingsPayload {
  intervalValue: number;
  intervalUnit: 'minutes' | 'seconds';
  jitterPercent: number;
  alignToClock: boolean;
  muted: boolean;
  deliveryMode: 'custom_silent' | 'os_default' | 'sound_only' | 'banner_only';
  notificationTitle: string;
  messageMode: 'custom' | 'mindful' | 'time_only';
  customMessage: string;
  vibration: 'off' | 'gentle' | 'double' | 'pulse';
  requireInteraction: boolean;
  sessionLimit: 'none' | 'count_5' | 'count_10' | 'count_20' | 'min_30' | 'min_60' | 'min_120';
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  timezone: string;
  timezoneOffsetMinutes: number;
}

export interface PushSyncRequest {
  subscription: PushSubscriptionJSONPayload;
  running: boolean;
  startedAt: number | null;
  nextFireAt: number | null;
  currentDurationMs: number;
  chimeCount: number;
  settings: SyncSettingsPayload;
}

export interface PushActionRequest {
  endpoint: string;
  auth: string;
  action: 'pause' | 'snooze' | 'unsubscribe';
}

export interface PushTestRequest {
  subscription: PushSubscriptionJSONPayload;
  settings: SyncSettingsPayload;
  chimeCount?: number;
}

export interface PushChimePayload {
  type: 'chime' | 'test';
  title: string;
  body: string;
  count: number;
  firedAt: number;
  nextFireAt: number | null;
  durationMs: number;
  intervalLabel: string;
  silentInBackground: boolean;
  vibration: SyncSettingsPayload['vibration'];
  requireInteraction: boolean;
  tag: string;
  skippedQuiet: boolean;
  sessionComplete: boolean;
}
