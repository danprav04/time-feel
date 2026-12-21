/* Time Feel Service Worker — Offline Shell, Web Push & Rich Notifications */
const CACHE_NAME = '__CACHE_VERSION__';
const PRECACHE_ASSETS = /*__PRECACHE_ASSETS__*/[];

const VIBRATION_PATTERNS = {
  gentle: [140],
  double: [120, 90, 120],
  pulse: [80, 60, 160, 60, 80],
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('time-feel-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache Worker API endpoints or sw.js
  if (url.pathname.startsWith('/api/') || url.pathname.endsWith('/sw.js')) return;

  // Network-first for navigation requests so updates propagate cleanly while staying offline-safe.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html').then((cached) => cached || caches.match('./')))
    );
    return;
  }

  // Cache-first for immutable hashed assets
  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
    return;
  }

  // Stale-while-revalidate for icons, manifest, etc.
  event.respondWith(
    caches.match(request).then((cached) => {
      const fetchPromise = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'SHOW_NOTIFICATION') {
    const { title, options } = data.payload || {};
    if (title) {
      event.waitUntil(self.registration.showNotification(title, options || {}));
    }
  }
});

// Background Web Push delivery — works even when tab is closed or phone screen is locked
self.addEventListener('push', (event) => {
  let payload = {
    type: 'chime',
    title: 'Time Check',
    body: 'Interval chime',
    count: 1,
    firedAt: Date.now(),
    nextFireAt: null,
    durationMs: 0,
    intervalLabel: '5m',
    silentInBackground: false,
    vibration: 'gentle',
    requireInteraction: false,
    tag: 'time-feel-chime',
    skippedQuiet: false,
    sessionComplete: false,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Only treat the app as actively open when a window is actually focused AND visible.
      // Background/covered/minimized windows still need an audible OS notification.
      const hasFocusedClient = clients.some((c) => c.focused && c.visibilityState === 'visible');

      // Forward to open windows so they play custom Web Audio + update countdown dial & log
      for (const client of clients) {
        client.postMessage({ type: 'PUSH_CHIME', payload });
      }

      // Close any previous chime notification so the new chime always pops up and rings
      // freshly even if the user never dismissed or reacted to the previous notification.
      const isTest = payload.type === 'test';
      const notificationTag = isTest
        ? 'time-feel-test'
        : `time-feel-chime-${payload.count || payload.firedAt}`;

      if (!isTest) {
        try {
          const existing = await self.registration.getNotifications();
          for (const n of existing) {
            if (typeof n.tag === 'string' && n.tag.startsWith('time-feel-chime')) {
              n.close();
            }
          }
        } catch {
          // Ignore if getNotifications is unavailable
        }
      }

      // Always call showNotification (required by Safari iOS & Chrome push policy).
      // Only silence the OS sound when the user is actively focused on the app (so custom
      // Web Audio plays cleanly without double-sounding), unless explicitly muted/banner-only.
      const silent = hasFocusedClient ? true : Boolean(payload.silentInBackground);
      const baseOptions = {
        body: payload.body,
        icon: './icon-192.png',
        badge: './icon-192.png',
        tag: notificationTag,
        silent,
        requireInteraction: Boolean(payload.requireInteraction),
      };

      const richOptions = {
        ...baseOptions,
        renotify: true,
        actions: [
          { action: 'snooze', title: '+1m Snooze' },
          { action: 'pause', title: 'Pause' },
        ],
      };

      const vib = payload.vibration && payload.vibration !== 'off' ? VIBRATION_PATTERNS[payload.vibration] : null;
      if (vib && !hasFocusedClient) {
        richOptions.vibrate = vib;
      }

      try {
        await self.registration.showNotification(payload.title || 'Time Check', richOptions);
      } catch {
        await self.registration.showNotification(payload.title || 'Time Check', baseOptions);
      }
    })()
  );
});

async function forwardActionToServer(action) {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return;
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys || !json.keys.auth) return;
    await fetch('./api/push/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: json.endpoint,
        auth: json.keys.auth,
        action,
      }),
    });
  } catch {
    // Ignore offline errors
  }
}

self.addEventListener('notificationclick', (event) => {
  const action = event.action;
  event.notification.close();

  event.waitUntil(
    (async () => {
      if (action === 'pause' || action === 'snooze') {
        await forwardActionToServer(action);
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({ type: 'NOTIFICATION_ACTION', action });
        }
        return;
      }

      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (clients.length > 0) {
        clients[0].postMessage({ type: 'NOTIFICATION_ACTION', action: 'open' });
        await clients[0].focus();
        return;
      }
      await self.clients.openWindow('./');
    })()
  );
});
