/* -----------------------------------------------------------
   DEPRECATED SERVICE WORKER STUB
   All Web Push & caching logic is now unified in /sw.js.
   This stub safely self-unregisters legacy registrations
   without producing duplicate notifications or 404 errors.
----------------------------------------------------------- */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    self.registration.unregister().catch(() => {})
  );
});
