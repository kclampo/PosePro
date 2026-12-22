/* sw.js — offline shell. The model itself is cached by the browser HTTP cache;
 * this keeps the app usable if the phone drops off the network mid-session.
 *
 * ⚠️ BUMP CACHE ON EVERY DEPLOY. The fetch handler is cache-first, so an
 * unchanged cache name means installed PWAs keep serving the OLD app forever.
 * v10 = v1.8.2 (light meter: reports mean luma + a noise proxy in the camera
 *             line, disambiguates "TOO DARK" from "STEP INTO FRAME", and
 *             records the reading per pose so dim sessions can be flagged).
 * v14 = v1.8.5 (still capture at POSE LOCKED + one-ZIP export with the session
 *             JSON; anti-false-green red->green edge so a pose cannot inherit
 *             the previous pose's geometry).
 * v25 = v1.8.14 (back_facing rebuilt on facingIdx — the SIGNED shoulder span.
 *             spanTorso could not separate front from back and its 0.80 floor
 *             false-failed Kevin's own back at 0.70-0.81. Added to back_lat_spread
 *             and back_double_biceps, which had no squareness gate at all.)
 * v26 = v1.8.15 (front_facing rebuilt on the same signed span, plus the FACING
 *             LATCH. Front Relaxed was the last pose still grading shoulder
 *             WIDTH as though it were facing, so rotating to spread the lats
 *             made the number worse. The latch holds the sign, so a twist can no
 *             longer collapse the reading. A real turn-around still flips it in
 *             under 6 frames.)  ⚠️ COMMITTED 13 DEC, NEVER DEPLOYED - the phone
 *             ran v1.8.14 on 11 Dec. Shipped for real in v27.
 * v27 = v1.8.16 (names the failure instead of hiding it, AND puts the lower body on
 *             screen. A pose that ends with NO accepted still - Front Relaxed on
 *             11 Dec, killed by legVis 0.03 - now writes failureReason on the record
 *             and appears in session.json under incomplete_poses with its reason and
 *             leg visibility. Every pose also carries a permanent `lower:` line
 *             (shown for the whole hold, spoken on arrival) giving the stance the
 *             rulebook asks for: straight and locked in the front poses, bent on the
 *             toe in the side poses, split in abs & thighs.)
 * v28 = v1.8.17 (pose zero is a FRAME CHECK, not a pose: phone level 2.0 deg, feet in
 *             shot, light+contrast, whole body in frame, no timer, then 'Good. Camera set.'
 *             and pose 1. PLUS a head-crop BlazeFace vote: a FRONT pose cannot lock while
 *             the head box says no-face and a BACK pose cannot lock while it says face -
 *             the fix for front_relaxed locking mid-turn on 22 Dec.)
 * v29 = v1.8.18 (clears the sticky failureReason the moment a pose goes green, and adds
 *             the ankle-above-0.97 check to the frame check - legVis alone passed a frame
 *             with the foot cut off.)
 */
const CACHE = 'titan-pose-v29';
const SHELL = ['./', './index.html', './measure.html', './styles.css', './app.js', './measure.js', './pose-gates.js', './zip.js', './version.js', './manifest.json', './icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // ⛔ version.json must ALWAYS hit the network. A cached copy would report
  // "up to date" forever — which is the exact failure the version badge exists
  // to catch. Never add it to SHELL.
  if (e.request.url.indexOf('version.json') !== -1) return;
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
