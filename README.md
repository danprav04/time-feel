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
- **Background & offline PWA**:
  - Web Worker heartbeat keeps interval tracking responsive in background tabs using wall-clock timestamps.
  - Installable manifest with app shortcuts (`5 min`, `15 min`, `Test`) and automatic Service Worker asset precaching with notification action buttons (`+1m Snooze`, `Pause`).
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

> **Note**: Interval notifications run locally in the browser/PWA — keep the app open or in a background tab for exact timing. On iOS/iPadOS, use **Share → Add to Home Screen** to enable Web Notifications.
