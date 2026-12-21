# Time Feel

A minimalist, offline-first **interval notification & chime PWA** built with Vite, TypeScript, and Web Audio API, deployed on Cloudflare Workers Static Assets.

## Features

- **Flexible interval timer**: Quick presets (`1m`–`60m` or `5s`–`90s`), custom fractional values, clock alignment (`:00`, `:15`, `:30`, `:45`), and optional organic jitter (`±10%`, `±25%`).
- **Synthesized Web Audio chimes + custom upload**:
  - 7 built-in offline tones: *Singing Bowl*, *Glass Chime*, *Soft Bell*, *Woodblock*, *Double Ping*, *Horizon Pad*, and *Subtle Tick*.
  - Upload your own `.mp3`, `.wav`, `.ogg`, or `.m4a` file (up to 5 MB), persisted locally in IndexedDB.
  - Controls for **volume**, **pitch/speed**, **repeat count** (1×–3×), and **sound delivery mode** (custom Web Audio + silent OS banner, OS default sound, sound only, or banner only).
- **Notification & behavior customization**:
  - Editable notification title and message modes (*Mindful prompts*, *Time only*, or *Custom template* with `{time}`, `{count}`, `{elapsed}`, `{interval}` tokens).
  - Mobile vibration patterns, sticky notifications, tab title flash, auto-stop session limits, quiet hours window, optional Screen Wake Lock, and background audio keep-alive toggle.
  - 6 accent themes, built-in and custom saved presets, and a recent chimes log with daily count.
- **Background & offline PWA (real Web Push!)**:
  - **Encrypted Web Push (RFC 8291 `aes128gcm` + VAPID ES256)** powered by a per-device SQLite-backed **Cloudflare Durable Object Alarm** (`TimerScheduler`) — scheduled chimes wake your device even when the tab is closed or your phone screen is locked.
  - Web Worker heartbeat + optional silent audio keep-alive keep the live dial & custom Web Audio chimes responsive while the app is open, with automatic deduplication so chimes never double-fire.
  - Installable manifest with app shortcuts (`5 min`, `15 min`, `Test`), automatic Service Worker asset precaching, and remote `+1m Snooze` / `Pause` notification actions that update the background alarm without opening the app.
- **Keyboard shortcuts**: `Space` (Start/Pause), `T` (Test chime), `R` (Reset), `M` (Mute).

## Development

```bash
npm install
npm run dev
```

## Build & Deploy (Cloudflare Workers Static Assets)

```bash
npm run build
npm run deploy
```

## Secrets (First-Time Setup)

Upload the VAPID private key JWK as a Wrangler secret (never commit private keys):

```bash
npx wrangler secret put VAPID_PRIVATE_JWK
```

> **Note**: On iOS/iPadOS, use **Share → Add to Home Screen** to enable Web Push notifications. Background Web Push supports intervals ≥ 15 seconds (shorter intervals still fire locally while the app is open).
