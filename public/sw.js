/* -----------------------------------------------------------
   1. IMPORTS (Firebase v10.7.1 Compat — aligned with Frontend SDK)
----------------------------------------------------------- */
importScripts('https://www.gstatic.com/firebasejs/10.7.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging-compat.js');

/* -----------------------------------------------------------
   2. CONFIGURATION & CACHE (V1.2)
----------------------------------------------------------- */
const CACHE_NAME = 'bellgo-v1.2';
const ASSETS_TO_CACHE = [
  '/manage/login.html',
  '/manage/premium.html',
  '/manage/kitchen.html',
  '/staff/app',
  '/staff/driver',
  '/order.html',
  '/shared-utils.js',
  '/socket-client.js',
  '/premium-sockets.js',
  '/premium-orders.js',
  '/keepalive.js',
  '/dianomeas.js',
  '/kitchen.js',
  '/driver-sockets.js',
  '/kitchen-sockets.js',
  '/style.css',
  '/menu-presets.js',
  '/order.js',
  '/premium.js',
  '/player.js',
  '/config.js',
  '/admin.png',
  '/shop.png',
  '/staff.png',
  '/alert.mp3',
  '/silence.mp3'
];

/* -----------------------------------------------------------
   3. FIREBASE INITIALIZATION
----------------------------------------------------------- */
if (!firebase.apps.length) {
  firebase.initializeApp({
    apiKey: "AIzaSyBDOAlwLn4P5PMlwkg_Hms6-4f9fEcBKn8",
    projectId: "bellgo-5dbe5",
    messagingSenderId: "799314495253",
    appId: "1:799314495253:web:baf6852f2a065c3a2e8b1c",
    storageBucket: "bellgo-5dbe5.firebasestorage.app"
  });
}

const messaging = firebase.messaging();

/* -----------------------------------------------------------
   4. BACKGROUND HANDLER (Push Notifications — iOS PWA Safe)
----------------------------------------------------------- */
messaging.onBackgroundMessage(function(payload) {
  console.log('[sw.js] Received background message ', payload);

  const data = (payload && payload.data) ? payload.data : {};
  const notif = (payload && payload.notification) ? payload.notification : {};
  const title = data.title || notif.title || '🚨 BellGo!';
  const body = data.body || notif.body || 'Νέα ειδοποίηση';
  const url = data.url || '/manage/login.html';
  const type = data.type || 'info';
  const orderId = (data.orderId && data.orderId !== 'null' && data.orderId !== 'undefined')
    ? String(data.orderId)
    : '';

  // ✅ Remote Logout Handling (Promise.all guarantees postMessage + mandatory iOS visible notification)
  if (type === 'logout') {
    const logoutUrl = data.url || ((data.role === 'admin' || data.role === 'kitchen') ? '/manage/login.html' : '/staff/login');
    const notifyClientsPromise = self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientsList) => {
        clientsList.forEach((client) => {
          try {
            client.postMessage({ type: 'logout', url: logoutUrl });
          } catch (e) {}
        });
      })
      .catch(() => {});

    const showLogoutNotifPromise = self.registration.showNotification('BellGo Staff', {
      body: body || 'Αποσύνδεση από διαχειριστή.',
      icon: '/admin.png',
      badge: '/admin.png',
      tag: 'bellgo-logout',
      data: { url: logoutUrl, type: 'logout' }
    });

    return Promise.all([notifyClientsPromise, showLogoutNotifPromise]);
  }

  const combinedText = (title + ' ' + body).toLowerCase();
  const isAlarm = type === 'alarm' ||
                  combinedText.includes('paragelia') ||
                  combinedText.includes('παραγγελ') ||
                  combinedText.includes('διανομ') ||
                  combinedText.includes('καλούν') ||
                  combinedText.includes('alarm');

  if (isAlarm) {
    const showAlarmPromise = self.registration.showNotification(title, {
      body: body,
      icon: '/admin.png',
      badge: '/admin.png',
      tag: 'bellgo-alarm',
      renotify: true,
      requireInteraction: true,
      vibrate: [1000, 500, 1000, 500, 2000],
      sound: '/alert.mp3',
      data: { url: url, type: 'alarm', orderId: orderId },
      actions: [{ action: 'open', title: '✅ ΑΠΟΔΟΧΗ' }]
    });

    // ✅ Acknowledge Alarm inside Promise.all so SW stays alive until ACK completes (with safe timeout)
    let ackPromise = Promise.resolve();
    if (data.targetStore && data.targetUser) {
      const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 5000) : null;
      const rawDeviceKey = (data.deviceKey && data.deviceKey !== 'null' && data.deviceKey !== 'undefined')
        ? String(data.deviceKey).trim()
        : '';
      const deviceKeyParam = rawDeviceKey ? `&deviceKey=${encodeURIComponent(rawDeviceKey)}` : '';
      const ackUrl = `/api/ack-alarm?store=${encodeURIComponent(data.targetStore)}&username=${encodeURIComponent(data.targetUser)}${deviceKeyParam}`;
      ackPromise = fetch(ackUrl, controller ? { signal: controller.signal } : undefined)
        .catch(() => {})
        .finally(() => {
          if (timeoutId) clearTimeout(timeoutId);
        });
    }

    return Promise.all([showAlarmPromise, ackPromise]);
  } else {
    // ✅ Normal / Info Notification (unique stacking tag so info pushes never overwrite alarms or each other)
    return self.registration.showNotification(title, {
      body: body,
      icon: '/admin.png',
      badge: '/admin.png',
      tag: 'bellgo-info-' + (orderId || Date.now()),
      vibrate: [500, 200, 500],
      sound: '/alert.mp3',
      data: { url: url, type: type, orderId: orderId }
    });
  }
});

/* -----------------------------------------------------------
   5. CLICK HANDLER (Same-Origin & Deep-Link Aware)
----------------------------------------------------------- */
function getAppPrefix(pathname) {
  if (pathname.startsWith('/manage/')) return '/manage/';
  if (pathname.startsWith('/staff/')) return '/staff/';
  if (pathname.startsWith('/shop/')) return '/shop/';
  if (pathname.startsWith('/dinein/')) return '/dinein/';
  return '/';
}

self.addEventListener('notificationclick', function(event) {
  event.notification.close();

  const notifData = (event.notification && event.notification.data) ? event.notification.data : {};
  const rawUrl = notifData.url || '/manage/login.html';
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, self.location.origin);
  } catch (e) {
    parsedUrl = new URL('/manage/login.html', self.location.origin);
  }

  const safeUrl = (parsedUrl.origin === self.location.origin)
    ? parsedUrl
    : new URL('/manage/login.html', self.location.origin);
  const safeHref = safeUrl.href;
  const targetPrefix = getAppPrefix(safeUrl.pathname);
  const orderId = notifData.orderId || safeUrl.searchParams.get('orderId') || '';
  const notifType = notifData.type || 'info';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientsArr) => {
      let exactPathClient = null;
      let sameScopeClient = null;

      for (const client of clientsArr) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin !== self.location.origin) continue;
          if (clientUrl.pathname === safeUrl.pathname) {
            exactPathClient = client;
            break;
          }
          if (!sameScopeClient && targetPrefix !== '/' && getAppPrefix(clientUrl.pathname) === targetPrefix) {
            sameScopeClient = client;
          }
        } catch (e) {}
      }

      const targetClient = exactPathClient || sameScopeClient;
      if (targetClient) {
        let clientUrl = null;
        try {
          clientUrl = new URL(targetClient.url);
        } catch (e) {}

        const needsPathNav = !clientUrl || clientUrl.pathname !== safeUrl.pathname;
        const hasNewOrderParam = Boolean(
          orderId && (!clientUrl || clientUrl.searchParams.get('orderId') !== String(orderId))
        );

        if (needsPathNav || hasNewOrderParam) {
          if (typeof targetClient.navigate === 'function') {
            try {
              const navigated = await targetClient.navigate(safeHref);
              const activeClient = navigated || targetClient;
              if ('focus' in activeClient) await activeClient.focus();
              try {
                activeClient.postMessage({ type: 'notification-click', url: safeHref, orderId: orderId, notifType: notifType });
              } catch (e) {}
              return;
            } catch (navErr) {
              console.warn('[sw.js] client.navigate fallback:', navErr);
            }
          }
          if (self.clients.openWindow) {
            return self.clients.openWindow(safeHref);
          }
        }

        if ('focus' in targetClient) {
          await targetClient.focus();
        }
        try {
          targetClient.postMessage({ type: 'notification-click', url: safeHref, orderId: orderId, notifType: notifType });
        } catch (e) {}
        return;
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(safeHref);
      }
    })
  );
});

/* -----------------------------------------------------------
   6. INSTALL & ACTIVATE (Resilient Cache Management)
----------------------------------------------------------- */
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((assetUrl) =>
          fetch(assetUrl, { cache: 'reload' })
            .then((response) => {
              if (response && response.ok && !response.redirected && response.type === 'basic') {
                return cache.put(assetUrl, response);
              }
            })
            .catch(() => {})
        )
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(
        keyList.map((key) => {
          if (key !== CACHE_NAME) {
            console.log('[sw.js] Cleaning old cache:', key);
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

/* -----------------------------------------------------------
   7. FETCH STRATEGY (Network First with Dynamic Shop handling)
----------------------------------------------------------- */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Παράκαμψη για cross-origin, API calls, Websockets, Firebase και Manifests
  if (url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') ||
      url.pathname.includes('socket.io') ||
      url.pathname.includes('firebase') ||
      url.pathname.includes('manifest.json') ||
      event.request.method !== 'GET') {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        // Αποθήκευση σε cache μόνο για καθαρές, non-redirected same-origin 200 απαντήσεις
        if (networkResponse && networkResponse.status === 200 && !networkResponse.redirected && networkResponse.type === 'basic') {
          const responseClone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        // OFFLINE LOGIC:
        // Αν ο χρήστης ζητάει ένα URL καταστήματος (/shop/name/), του σερβίρουμε το cached order.html
        if (url.pathname.startsWith('/shop/')) {
          return caches.match('/order.html', { ignoreSearch: true });
        }
        // Fallback για το Admin App στο /manage/
        if (url.pathname.startsWith('/manage/')) {
          const relative = url.pathname.replace('/manage', '');
          return caches.match(event.request, { ignoreSearch: true })
            .then(m => m || caches.match(relative, { ignoreSearch: true }));
        }
        // Fallback για το Staff App στο /staff/
        if (url.pathname.startsWith('/staff/')) {
          if (url.pathname.includes('app')) {
            return caches.match('/staff/app', { ignoreSearch: true })
              .then(m => m || caches.match('/stafpremium.html', { ignoreSearch: true }));
          }
          if (url.pathname.includes('driver')) {
            return caches.match('/staff/driver', { ignoreSearch: true })
              .then(m => m || caches.match('/dianomeas.html', { ignoreSearch: true }));
          }
          const relative = url.pathname.replace('/staff', '');
          return caches.match(event.request, { ignoreSearch: true })
            .then(m => m || caches.match(relative, { ignoreSearch: true }));
        }

        // Ensure premium pages are served correctly even with query params
        if (url.pathname.includes('stafpremium.html')) {
          return caches.match('/staff/app', { ignoreSearch: true })
            .then(m => m || caches.match('/stafpremium.html', { ignoreSearch: true }));
        }
        if (url.pathname.includes('premium.html')) {
          return caches.match('/manage/premium.html', { ignoreSearch: true })
            .then(m => m || caches.match('/premium.html', { ignoreSearch: true }));
        }

        return caches.match(event.request, { ignoreSearch: true });
      })
  );
});
