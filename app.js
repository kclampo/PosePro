/* app.js — TITAN POSE v1.8.18 — real-time posing gate trainer
 *
 * ⚠️ The number on the page comes from version.js (window.APP_VERSION), NOT from
 * this comment. They drifted apart once already: this header said v1.8.3 while
 * version.js and the export both said v1.8.4. Bump version.js on release; treat
 * this line as documentation that must match it.
 *
 * Runs 100% on-device. No network calls after load. No credentials.
 * MediaPipe Pose Landmarker (WASM/GPU) -> body-relative measurements -> gates -> green/red.
 *
 * DESIGN RULE: the screen never shows a raw number to the athlete.
 * It colours the joint and prints ONE plain-language cue.
 * Numbers appear only in the export, for the coach.
 *
 * v1.1 (2026-10-21) — four fixes from Kevin's field test:
 *   1. CAMERA FLIP — rear/front button, with the live camera mode shown.
 *   2. MANUAL POSE NAV — PREV / NEXT, works mid-hold, records partial holds.
 *   3. VOICE — speaks the pose and its cues on arrival, and speaks corrections.
 *      This is what makes BACK poses usable: he is facing away from the screen.
 *   4. FRAMING POSE FIRST — the session always opens on a FRONT pose so he can
 *      confirm he is in frame before turning his back.
 */

import { PoseLandmarker, FaceDetector, FilesetResolver }
  from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';

const MP_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MP_MODEL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task';

// ── v1.8.17 FACE VOTE — the facing authority, measured not guessed ────────
// Kevin, 2026-12-22: *"Going from back relaxed to front did not wait until turned
// around."* He is right, and the export of that session proves it: front_relaxed
// came back stale_geometry:true — it locked on geometry that still belonged to
// back_relaxed, because the shoulder-span sign sweeps through ZERO while he turns
// and the sign means nothing until he is already square.
// ⇒ An actual face detector, run as a VOTE on a crop of his HEAD.
// MEASURED on the 14 stills of that session (tasks-vision 0.10.14, BlazeFace short
// range, 512 px head crop centred on the nose landmark):
//     FRONT poses: 0.57 0.77 0.84 0.86 0.90 0.91 0.92
//     BACK  poses: 0.00 0.00 0.34
//   → a clean split, threshold 0.50.
// ⚠️ ON THE FULL FRAME THE SAME MODEL DOES NOT SPLIT: front 0.37-0.82, and 0.45/0.46
//   on TWO BACK POSES. The crop is not a nicety — it is the whole test.
// ⚠️ BlazeFace FULL-range loads and then dies inside tasks-vision 0.10.14 with an
//   anchor mismatch (raw_box 2304 vs num_boxes 896). Short range only.
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const FACE_EVERY_N   = 4;     // read every 4th frame (~7 Hz) — facing is a low-frequency fact
const FACE_CROP_FRAC = 0.50;  // crop side as a fraction of video width (the tested value)
const FACE_CROP_PX   = 512;
const FACE_FRONT_MIN = 0.50;  // median score at/above this = face to camera
const FACE_HIST      = 5;     // median over the last 5 reads — one bad frame cannot flip it
const FACE_MIN_READS = 3;     // fewer than 3 reads = 'unknown' — never veto on one frame
let faceDetector = null, faceCv = null, faceCtx = null, faceFrame = 0;
let faceScores = [], faceVote = 'unknown', faceScore = null;

function resetFace() { faceScores = []; faceVote = 'unknown'; faceScore = null; }

function faceMedian() {
  const s = faceScores.slice().sort((a, b) => a - b);
  return s.length ? s[(s.length - 1) >> 1] : null;
}

// One read. The crop is anchored on the NOSE landmark, not on a fixed top-centre box —
// he is not always centred, and the head is not always at the same height.
function sampleFace(lm) {
  if (!faceDetector || !lm) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  if (!faceCv) {
    faceCv = document.createElement('canvas');
    faceCv.width = FACE_CROP_PX; faceCv.height = FACE_CROP_PX;
    faceCtx = faceCv.getContext('2d');
  }
  const S = Math.round(FACE_CROP_FRAC * vw);
  let x0 = Math.round(lm[L.NOSE].x * vw - S / 2);
  let y0 = Math.round(lm[L.NOSE].y * vh - S / 2);
  x0 = Math.max(0, Math.min(vw - S, x0));
  y0 = Math.max(0, Math.min(vh - S, y0));
  try {
    faceCtx.drawImage(video, x0, y0, S, S, 0, 0, FACE_CROP_PX, FACE_CROP_PX);
    const r = faceDetector.detect(faceCv);
    const d = (r.detections || [])[0];
    const score = d ? d.categories[0].score : 0;
    faceScores.push(score);
    if (faceScores.length > FACE_HIST) faceScores.shift();
    faceScore = +faceMedian().toFixed(2);
    faceVote = faceScores.length < FACE_MIN_READS ? 'unknown'
             : (faceScore >= FACE_FRONT_MIN ? 'front' : 'back');
  } catch (e) {
    // A face read must never stop the pose loop — but a SILENT failure would mean the
    // veto never fires and nobody would know why. Log it once.
    if (!window.__faceErr) { window.__faceErr = String(e); console.warn('face sample failed', e); }
  }
}

const HOLD_MS = 10_000;      // required green hold
const READY_MS = 800;        // must be green this long before the hold clock starts

// ── v1.8.5 ANTI-FALSE-GREEN ──────────────────────────────────────────────
// Kevin, 2026-10-23: "the front poses triggered immediatly without any
// transition" and "the quarter turns are not working at all I could be almost
// any arrangment of butt out, soulders turned and it gives me a pass."
//
// MEASURED CAUSE. loadPose() evaluates the CURRENT camera frame, and in the
// frame the pose loads the athlete is still in the PREVIOUS pose. On the
// 2026-10-23 session four of ten poses stamped t_green in under 400 ms:
//   side_chest 0.05s · side_triceps 0.03s · most_muscular 0.03s ·
//   back_lat_spread 0.37s
// and most_muscular recorded t_green at 27 ms WHILE ITS OWN elbow_angle read
// 110.686 against a target of [69, 101] — green and failing in one record.
// Coming out of side triceps his elbow was already flexed, which satisfied the
// new pose's gates on frame one. He then logged a 10-second hold on a pose he
// was not performing.
//
// FIX — two conditions before t_green may stamp:
//   1. the pose has been on screen for MIN_SETTLE_MS (nobody enters a pose in
//      370 ms, let alone 27 ms), AND
//   2. a non-green frame has been seen since the pose loaded (a genuine
//      red -> green EDGE means he actually moved into it).
// If he legitimately holds straight through from the previous pose he may never
// see red, so after STALE_FALLBACK_MS the stamp is allowed BUT the record is
// marked `stale_geometry: true`. The app must never silently call a stale frame
// a performed pose — it records the doubt instead of hiding it.
const MIN_SETTLE_MS      = 1200;
const STALE_FALLBACK_MS  = 3500;
// ⭐ v1.8.10 — LOCK DWELL. Kevin, 2026-10-27: "on pose pro the front abs and most
// muscular locked before I was in the pose."
// He was right, and the geometry proves it: he went green 2.04 s (front lat
// spread), 2.35 s (side chest) and 2.51 s (most muscular) into each pose, having
// had 0.73 s to transition. A body WALKING INTO a pose sweeps through the target
// elbow angle and elbow height for a few frames — so `allGreen` was true for a
// transient instant and t_green stamped on it.
// ⇒ allGreen must now HOLD for LOCK_DWELL_MS before t_green may stamp. You cannot
//   hold a transient angle for 800 ms while moving.
// ⚠️ This is a DWELL, not a longer settle — a longer settle only delays the same
// false stamp. It does not require continuity, and continuity is the whole point.
const LOCK_DWELL_MS      = 800;

// ── v1.8.6 FRAMING PRE-GATE ──────────────────────────────────────────────
// Measured on the 2026-10-22 check-in (11 photos, 3024x4032):
//   legVis = min(knee, ankle) was 1.00 back relaxed · 0.88 front lat spread ·
//   0.53 front double · 0.60 most muscular · but only 0.10 ABS & THIGH.
//   Side poses occlude the far knee in profile (side bicep 0.41, side vacuum
//   0.35), so a side pose is judged on the ANKLE alone (0.60 / 0.49 / 0.15).
// A framing failure must never be reported as a physique failure, and unlike a
// physique problem it is FIXABLE — tilt the phone, step back — so it blocks the
// hold rather than merely warning.
const LEG_VIS_MIN    = 0.50;   // front/back: knees AND ankles must be visible
// ⭐ 2026-10-27 FRAMING HYSTERESIS. legVis is the MIN over 4 leg landmarks, so it
// oscillates across 0.50 as his feet drift in and out of shot. Every crossing
// re-enabled physique cues computed on a body the model cannot see.
// Measured on the 10-27 session: the FOUR poses that could not lock had legVis
// 0.01-0.02 at commit; the FOUR that locked had 0.79-0.97. Total separation.
// Those were FRAMING failures wearing a physique costume.
const FRAME_HYST     = 0.08;   // margin required to flip framing state either way
let   frameOkPrev    = false;
// ⭐ 2026-10-27 CUE SETTLE. loadPose() zeroes lastSpeakAt, so the first frame of a
// new pose can SPEAK IMMEDIATELY using geometry that still belongs to the pose he
// is walking out of. That is the mechanism behind "abs and legs kept telling me to
// lower my shoulders" - impossible, because abs_thigh has NO shoulder gate at all.
const CUE_SETTLE_MS  = 1500;
// ⭐ KEVIN'S REQUEST 2026-10-27: capture a still when a lock is not happening.
const STUCK_STILL_MS = 10_000;
// ⭐ KEVIN 2026-10-30: *"do not let me snap pictures if the roll is more than 10 degrees."*
// ⭐⭐ AND THEN, correctly: *"can you not correct the tilt within 10 degrees?"* — so the job is
// split in two, and the two numbers now MATCH: DEROL_MAX = 10 corrects the full window, and
// ROLL_CAPTURE_MAX = 10 refuses anything outside it. There is deliberately NO dead band where
// we capture with a partly-corrected body (which is what a 6-correct / 10-capture split would
// have created). Inside the window -> correct it. Outside -> refuse it.
// Hard block: no lock and no still. ⚠️ Only enforced when the sensor is actually reporting; a
// device without deviceorientation must not be locked out of the app. Release threshold is 2 deg
// lower than the block threshold so a reading hovering on the line cannot strobe capture.
const ROLL_CAPTURE_MAX = 10;
const ROLL_RELEASE_MAX = ROLL_CAPTURE_MAX - 2;
const SIDE_ANKLE_MIN = 0.30;   // side: ankle only; the far knee is occluded

// ── v1.8.6 LEG ADVISORY ──────────────────────────────────────────────────
// MediaPipe has no muscle landmarks, so this CANNOT gate a quad contraction.
// It is recorded and reported so drift is visible across sessions. His measured
// baseline (2026-10-22): fronts 174.7-179.6 deg, backs 177.4-177.9 deg.
const KNEE_BAND      = { min: 170, max: 180 };   // advisory only
const KNEE_ASYM_MAX  = 8;                        // advisory only
const CUE_REPEAT_MS = 6_000; // never repeat the same spoken cue faster than this
const SPEAK_MIN_GAP  = 2_200; // hard floor between ANY two spoken cues
const OUT_OF_FRAME_MS = 8_000;

// ── landmarks ────────────────────────────────────────────────────────────
const L = { NOSE:0, LEAR:7, REAR:8, LSH:11, RSH:12, LEL:13, REL:14, LWR:15, RWR:16,
            LHIP:23, RHIP:24, LKN:25, RKN:26, LAN:27, RAN:28 };

// ── dom ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const video = $('cam'), overlay = $('overlay'), ctx = overlay.getContext('2d');
const elPose = $('poseName'), elCue = $('cue'), elTimer = $('timer'),
      elLower = $('lower'),   // v1.8.16 — persistent lower-body instruction for the pose
      elReady = $('ready'), elProgress = $('progress'), elCount = $('poseCount'),
      elGateList = $('gateList'), elStart = $('startBtn'), elStop = $('stopBtn'),
      elExport = $('exportBtn'), elSummary = $('summary'), elCopy = $('copyBtn'),
      elBundle = $('bundleBtn'), elMode = $('modeSel'),
      elFlip = $('flipBtn'), elVoice = $('voiceBtn'),
      elPrev = $('prevBtn'), elNext = $('nextBtn'), elCamInfo = $('camInfo');

let landmarker = null, stream = null, running = false, lastVideoTime = -1;
let order = [], idx = 0, state = 'idle';
let greenRunStart = 0, holdAccum = 0, lastTick = 0;
let session = null, currentRecord = null;
// v1.8.5 — anti-false-green + still capture
let poseLoadAt = 0, sawRed = false, shots = [];
// ⭐ v1.8.12 — MONOTONIC shot counter. `shots.length + 1` was evaluated BEFORE the async
// toBlob callback pushed to `shots`, so two captures in the same window both got the same
// number and produced BYTE-DIFFERENT images under an IDENTICAL filename — the extractor
// silently overwrote one. That is the 2026-10-29 loss: three real frames all named
// 01_front_double_biceps_STUCK.jpg (206,419 / 203,635 / 203,843 bytes), two destroyed on
// unzip. A counter that only counts up cannot collide.
let shotSeq = 0;
// Session t0. Everything timing-related is milliseconds since this moment, so
// set-time and transition-time stay comparable even if the athlete pauses.
let t0 = 0;

// ── light meter ──────────────────────────────────────────────────────────
// MEASURED, NOT GUESSED (2026-10-22). Two tests on known-good stage frames:
//   1. Clean darkening: MediaPipe still found the athlete at mean luma ~11.
//      So "darkness" alone barely matters — the camera's own auto-exposure
//      keeps the delivered frame usable.
//   2. Dark + NOISE is what actually kills it. At luma 33 with sensor noise
//      sigma 16, detection failed 3/3. At luma 24 with sigma 8 it passed 3/3.
//   ⚠️ NEITHER statistic predicts failure on its own: detected frames ran
//   luma 24-82, failed frames 26-51 — the ranges OVERLAP. There is no single
//   scalar threshold, so this meter does NOT hard-gate anything.
// What it does instead: report the numbers, and DISAMBIGUATE the message when
// the landmarker cannot see the athlete — "too dark" vs "step into frame".
const LIGHT_LUMA_DIM = 45;      // below this, and we suspect the room
// ⭐ v1.8.17 — CONTRAST, for the frame check Kevin asked for 2026-12-22: *"check for
// phone level, feet in frame, good contrast, then say good and start first real
// check-in photo."* A luminance SPREAD (sigma of the same 64x48 sample).
// MEASURED on the 12 usable stills of his 2026-12-22 session: luma 81-88, sigma 63-65
// on EVERY frame. A floor of 25 is therefore ~40% of his own normal — it can only fire
// when the picture has lost most of its tonal range (lens fog, blown-out window, flat
// light), and it cannot fire on a normal session.
const LIGHT_SIGMA_MIN = 25;
const lightCv = document.createElement('canvas');
lightCv.width = 64; lightCv.height = 48;
const lightCtx = lightCv.getContext('2d', { willReadFrequently: true });
let light = { luma: null, noise: null };
let camBase = '';

function sampleLight() {
  if (!video.videoWidth) return;
  try {
    lightCtx.drawImage(video, 0, 0, lightCv.width, lightCv.height);
    const d = lightCtx.getImageData(0, 0, lightCv.width, lightCv.height).data;
    const W = lightCv.width, H = lightCv.height;
    const g = new Float32Array(W * H);
    let sum = 0;
    for (let i = 0, p = 0; p < g.length; i += 4, p++) {
      const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      g[p] = y; sum += y;
    }
    let lap = 0, c = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      lap += Math.abs(4 * g[i] - g[i - W] - g[i + W] - g[i - 1] - g[i + 1]);
      c++;
    }
    // v1.8.17 — luminance spread (contrast), same sample, no extra read.
    const mean = sum / g.length;
    let v2 = 0;
    for (let i = 0; i < g.length; i++) v2 += (g[i] - mean) * (g[i] - mean);
    light = { luma: +mean.toFixed(1), noise: +(lap / c).toFixed(2),
              sigma: +Math.sqrt(v2 / g.length).toFixed(1) };
    if (camBase) {
      const tag = light.luma < LIGHT_LUMA_DIM ? 'DIM' : 'OK';
      elCamInfo.textContent = `${camBase} · LIGHT ${light.luma} ${tag}`;
    }
  } catch (_) { /* frame not ready */ }
}
setInterval(sampleLight, 500);

// localStorage, NOT a cookie. This app never talks to a server, so a cookie
// would be transmitted on every request for no benefit and capped at ~4KB.
// localStorage is per-origin, survives closing the app, and works offline.
//
// ⚠️ `facing` is the user's INTENT and is what gets persisted. The device's
// reported facingMode is kept separately in `liveFacing`. Previously the
// report overwrote `facing` (old line 435), which meant any phone that
// misreports facingMode left the FLIP button toggling off a polluted value —
// so a flip could silently no-op. Intent must never be written by the device.
const PREF_KEY = 'titan_pose_prefs_v1';
function loadPrefs(){
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch { return {}; }
}
function savePrefs(patch){
  try { localStorage.setItem(PREF_KEY, JSON.stringify(Object.assign(loadPrefs(), patch))); } catch {}
}
const prefs = loadPrefs();
let facing = (prefs.facing === 'user' || prefs.facing === 'environment') ? prefs.facing : 'environment';
let liveFacing = facing;          // what the DEVICE actually gave us, for the label only
let voiceOn = prefs.voiceOn !== false;
// v1.8.6 — remember the session mode. Same reasoning as the camera choice: he
// should not have to re-pick his session type every night.
if (elMode && typeof MODES !== 'undefined') {
  if (prefs.mode && MODES[prefs.mode]) elMode.value = prefs.mode;
  elMode.addEventListener('change', () => savePrefs({ mode: elMode.value }));
}
let lastCueSpoken = '', lastCueAt = 0, lastSpeakAt = 0, readySpoken = false, outFrameAt = 0;
// v1.8.12 — roll capture block state (see ROLL_CAPTURE_MAX)
let rollBlocked = false, rollBlockAt = 0;

// ── camera roll (phone not level) ────────────────────────────────────────
// A phone that is off-level by g degrees rotates the whole body in the image.
// shoulderTilt then reads a tilt that belongs to the PHONE, not the athlete —
// at 3 deg roll that is 3 deg of false shoulder tilt against a +/-3 deg band,
// i.e. permanently red and un-passable. Kevin called this on 2026-10-22.
// ⭐⭐ 2026-10-30 — RAISED 6 -> 10. The 6 was a POLICY cap, not a maths limit, and it was
// MANUFACTURING the error it was meant to prevent. Rotation sweep on a real frame, spread of
// the derolled shoulder tilt across the range (lower = less residual roll):
//
//     cap      +/-6     +/-10     +/-20
//       6      0.67      6.84     20.69   <- the cap itself CREATES the residual
//      10      0.67      1.14     14.57
//      20      0.67      1.14      1.14
//    none      0.67      1.14      1.14   <- deroll is EXACT at any angle
//
// Within +/-6 the cap changes nothing (0.67 either way), so raising it cannot hurt the range
// that already worked — it only removes the 6-10 deg dead band where the correction saturated.
// Kevin, 2026-10-30: *"can you not correct the tilt within 10 degrees? The idea is to allow the
// phone to be a bit tilted that you can correct for, but not so much that it creates a bad
// experience."* — exactly right, and this is the fix.
// ⚠️ This rests on deviceorientation gamma matching the IMAGE rotation 1:1. The synthetic sweep
// validates the rotation MATHS, not the sensor->image mapping; a sensor offset would bias every
// angle, not just large ones.
const DEROL_MAX  = 10;  // auto-correct roll up to this many degrees
const LEVEL_WARN = 6;   // above this, nudge him — still fully correctable
const CENTRE_SOFT = 0.10;  // start telling him he has drifted off centre
const CENTRE_HARD = 0.18;  // badly off — say it over anything else

let rollDeg = 0, levelReady = false;

// ⭐ v1.8.13 — THE LEVEL LIVES FROM APP OPEN, NOT FROM SESSION START.
// Kevin, 2026-11-03: *"I need the phone level to work when the app is opened not when a
// session started. I struggled with the level and it blew through the first pose while
// leveling."*
// ⇒ Two separate faults produced that:
//   (1) initLevel() was called ONLY from the START handler, so the sensor was never
//       attached before a session. updateLevelUI() only ran from the render loop, which
//       only ticks inside a session — so the readout was frozen too. He was levelling
//       against a dead number.
//   (2) Because levelReady stayed false, the roll block at ~815 read
//       `if (!levelReady) rollBlocked = false` — capture was permitted at any tilt, and
//       deroll() is a no-op without a sensor. The first pose was judged on a tilted body
//       and committed anyway, with roll_deg:null / level_active:false to show for it.
// Fix: attach as early as the platform allows, refresh the readout on a bare timer, and
// make the readout itself re-armable by tapping it.
let levelAttached = false, levelPrompted = false;

function attachLevelSensor() {
  if (levelAttached) return;
  levelAttached = true;
  window.addEventListener('deviceorientation', e => {
    if (e.gamma == null || !Number.isFinite(e.gamma)) return;
    rollDeg = e.gamma; levelReady = true;
  }, { passive: true });
}

function initLevel() {
  if (typeof DeviceOrientationEvent === 'undefined') return;
  // iOS 13+ gates the sensor behind a gesture-bound permission prompt.
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    if (levelPrompted) return;         // never prompt twice
    levelPrompted = true;
    DeviceOrientationEvent.requestPermission()
      .then(p => { if (p === 'granted') attachLevelSensor(); })
      .catch(() => {});
  } else attachLevelSensor();
}

// Boot the level as early as the platform permits.
//   Android / desktop / older iOS : attach immediately, no permission needed.
//   iOS 13+                       : unlock on the FIRST touch ANYWHERE — long before
//                                   he reaches the START button.
function bootLevel() {
  if (typeof DeviceOrientationEvent === 'undefined') return;
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    const once = () => {
      document.removeEventListener('pointerdown', once, true);
      document.removeEventListener('keydown', once, true);
      initLevel();
    };
    document.addEventListener('pointerdown', once, true);
    document.addEventListener('keydown', once, true);
  } else {
    initLevel();
  }
  // ⭐ The readout must refresh with no session running. 8 Hz is plenty for a level and
  // costs nothing next to the detector loop.
  setInterval(updateLevelUI, 120);
}

// Un-rotate the body so it is judged as if the phone were perfectly level.
// Rotation happens in ISOTROPIC space (x scaled to the same pixel units as y),
// otherwise the aspect ratio distorts the rotation itself.
function deroll(lm) {
  if (!levelReady || Math.abs(rollDeg) < 0.2) return lm;
  const deg = Math.max(-DEROL_MAX, Math.min(DEROL_MAX, rollDeg));
  const th = deg * Math.PI / 180;              // ⚠ sign field-verified below
  const c = Math.cos(th), s = Math.sin(th);
  const A = (video.videoWidth || 1) / (video.videoHeight || 1);
  return lm.map(p => {
    const X = (p.x - 0.5) * A, Y = p.y - 0.5;
    return { ...p, x: 0.5 + (X * c - Y * s) / A, y: 0.5 + (X * s + Y * c) };
  });
}

// Shoulder tilt and every asymmetry check are judged on an UN-ROLLED body, so a
// phone that is slightly off-level stops telling him to drop a shoulder that is
// already level. Shows the live roll so he can fix the phone if it is far out.
function updateLevelUI() {
  const el = $('levelInfo');
  if (!el) return;
  // ⭐ v1.8.13 — a dead level is now TAPPABLE, so a declined iOS permission is
  // recoverable without reloading the app. Bound once, lazily.
  if (!el.dataset.armed) {
    el.dataset.armed = '1';
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => { levelPrompted = false; initLevel(); });
  }
  if (!levelReady) {
    const noApi = (typeof DeviceOrientationEvent === 'undefined');
    el.textContent = noApi ? 'LEVEL — no sensor on this device' : 'LEVEL — tap to enable';
    el.className = 'levelInfo off';
    return;
  }
  const d = Math.abs(rollDeg);
  // v1.8.12 — thresholds now follow DEROL_MAX=10. Anything inside the correction window is
  // handled silently; the red alarm is reserved for the angle we actually REFUSE to capture at.
  // Before this, 3.1 deg screamed "PHONE TILTED - FIX IT" while the app was quietly correcting
  // it perfectly well — which taught him to distrust the warning.
  const cls = d <= 1 ? 'ok' : d <= ROLL_CAPTURE_MAX ? 'warn' : 'bad';
  const state = d <= 1 ? 'LEVEL'
    : d <= LEVEL_WARN ? 'AUTO-LEVELLING'
    : d <= ROLL_CAPTURE_MAX ? 'TILTED — CORRECTING'
    : 'PHONE TILTED — FIX IT';
  const shown = levelReady ? `${rollDeg >= 0 ? '+' : ''}${rollDeg.toFixed(1)}°` : '';
  el.textContent = `${state} · ${shown}`;
  el.className = 'levelInfo ' + cls;
}

// Kevin, 2026-10-23: *"staying centered on the frame helped. Maybe add that to
// the audio instructions if I drift left or right of frame."*
// ⚠️ DIRECTION IS ANATOMICAL, NOT SCREEN-SIDE. A rear camera pointed at his back
// has his left on the image's left; a FRONT camera facing him puts his left on
// the image's RIGHT. And in a back pose he cannot see the screen at all — so the
// cue must name HIS left or right, never "screen left".
function centreCue(m) {
  if (!Number.isFinite(m.centreX)) return null;
  const off = m.centreX - 0.5;
  if (Math.abs(off) < CENTRE_SOFT) return null;
  const towardImageRight = off < 0;
  const hisRight = (facing === 'user') ? !towardImageRight : towardImageRight;
  const dir = hisRight ? 'right' : 'left';
  return {
    text:  `You are off centre — step to your ${dir}`,
    short: `OFF CENTRE — STEP ${dir.toUpperCase()}`,
    hard:  Math.abs(off) >= CENTRE_HARD,
  };
}

// ── geometry ──
// Signed angle of an a->b line vs image horizontal. abs(dx) is REQUIRED:
// MediaPipe is subject-perspective, so his LEFT shoulder lands on the RIGHT of
// an unmirrored frame (LSH.x > RSH.x) and a signed atan2 returns ~180 for a
// level line. y grows DOWNWARD, so positive == b sits LOWER == a is HIGH.
function lineDeg(a, b) {
  return Math.atan2(b.y - a.y, Math.abs(b.x - a.x)) * 180 / Math.PI;
}
// Signed angle of a vector — used ONLY where two angles get SUBTRACTED.
// ⚠️ Mixing abs(dx) here with signed dx there is a real bug: the difference then
// drifts by exactly 2x the camera roll (measured: delta 2/6/12/20/50 deg at rolls
// of 1/3/6/10/25). A difference of angles must be computed in ONE convention.
function signedAng(dx, dy) { return Math.atan2(dy, dx) * 180 / Math.PI; }
// Fold a line-angle difference into (-90, 90]: perpendicularity is 180-symmetric.
function foldHalf(x) {
  x = ((x + 180) % 360 + 360) % 360 - 180;
  return x > 90 ? x - 180 : (x <= -90 ? x + 180 : x);
}
// ───────────────────────────────────────────────────────────
const angle = (a, b, c) => {
  const v1 = [a.x - b.x, a.y - b.y], v2 = [c.x - b.x, c.y - b.y];
  const d = Math.hypot(...v1) * Math.hypot(...v2);
  if (!d) return NaN;
  return Math.acos(Math.max(-1, Math.min(1, (v1[0]*v2[0] + v1[1]*v2[1]) / d))) * 180 / Math.PI;
};

// ⚠️⚠️ THE ISOTROPY FIX — this was a real bug, found 2026-10-22.
// Landmark x and y are BOTH normalised 0..1, but the frame is W x H pixels: one
// unit of x is W px, one unit of y is H px. Any angle, or any x-over-y ratio,
// computed straight from those numbers is therefore WRONG — and wrong by an
// amount that depends on the aspect ratio AND on which way the limb points.
// On a 1080x1440 portrait frame a true 110 deg elbow measured 64.1 deg, which is
// exactly the kind of nonsense that made "elbows level" un-passable.
// ⇒ Scale x into the same units as y before measuring anything.
//   RATIOS OF y TO y (elbowAbove) were already safe; RATIOS OF x TO y (spanTorso)
//   were not, and every ANGLE was unsafe.
function measure(lm) {
  const A = (video.videoWidth || 1) / (video.videoHeight || 1);
  const P = i => ({ x: lm[i].x * A, y: lm[i].y, visibility: lm[i].visibility });
  const shY = (P(L.LSH).y + P(L.RSH).y) / 2;
  const hipY = (P(L.LHIP).y + P(L.RHIP).y) / 2;
  const elY = (P(L.LEL).y + P(L.REL).y) / 2;
  const torso = Math.abs(hipY - shY);
  const lEl = angle(P(L.LSH), P(L.LEL), P(L.LWR));
  const rEl = angle(P(L.RSH), P(L.REL), P(L.RWR));
  const span = Math.abs(P(L.RSH).x - P(L.LSH).x);
  // ⭐⭐ v1.8.13 — SIGNED SHOULDER SPAN, the real FRONT-vs-BACK discriminator.
  // Kevin, 2026-12-03: "make sure the gates work as it is not detecting my back,
  // and if it is missing a Montana-sized back like mine then that's a problem."
  // He was right, and the fault was not sensitivity — it was the MEASURE.
  // |span| / spanTorso CANNOT separate front from back. Measured on his own stills:
  //     front_double_biceps  0.6721      back_double_biceps  0.7025
  //   — overlapping bands. And back_facing's 0.80…0.95 floor sat ABOVE his actual
  //   back (0.7025…0.8096), so a genuinely square back FAILED for being too narrow.
  // The SIGN of the landmark ordering flips cleanly and does not care about width:
  //     BACK   R_SH.x - L_SH.x = +0.1904 … +0.1990   (6 stills across 2 dates)
  //     FRONT  R_SH.x - L_SH.x = -0.1438 … -0.1961   (5 stills)
  // Zero overlap. face visibility is useless here — MediaPipe reports ~1.000 for
  // every landmark front AND back (it means "in frame", not "visible to camera").
  const spanSigned = P(L.RSH).x - P(L.LSH).x;
  // ── v1.8.6 LEG GEOMETRY ────────────────────────────────────────────────
  // Honest scope: MediaPipe has NO muscle landmarks, so a quad CONTRACTION is
  // invisible at any resolution — a locked leg and a slack leg can hold the
  // same knee angle. What IS measurable is the geometry around the contraction:
  //   kneeAngle : near-straight = locked posture; well bent = slack or staggered
  //   kneeAsym  : one slack leg shows up as left/right asymmetry
  //   legVis    : are the knee and ankle even in frame? On the 10-22 check-in,
  //               4 of 11 failed this and a leg gate would have gone red on
  //               FRAMING, not on his legs.
  const kL = angle(P(L.LHIP), P(L.LKN), P(L.LAN));
  const kR = angle(P(L.RHIP), P(L.RKN), P(L.RAN));

  const shoulderTilt = lineDeg(P(L.LSH), P(L.RSH));

  // ⭐ SHOULDER vs THE BODY'S OWN PERPENDICULAR — Kevin, 2026-10-24.
  // *"Can you not determine the floor perpendicular to me?"* Yes, and it beats
  // every reference tried before it: the ankle line dies on a pointed foot (his
  // objection), and deviceorientation gamma is the PHONE's roll estimate whose
  // meaning changes with mounting. The torso axis (shoulders->hips) rotates WITH
  // the camera, so roll cancels EXACTLY — verified invariant to 4 dp at
  // +1/+3/+6/+10/+25/+40/-8 deg of roll. No floor, no sensor, no feet.
  const shMidX  = (P(L.LSH).x  + P(L.RSH).x)  / 2, shMidY  = (P(L.LSH).y  + P(L.RSH).y)  / 2;
  const hipMidX = (P(L.LHIP).x + P(L.RHIP).x) / 2, hipMidY = (P(L.LHIP).y + P(L.RHIP).y) / 2;
  const shAng = signedAng(P(L.RSH).x - P(L.LSH).x, P(L.RSH).y - P(L.LSH).y);
  const toAng = signedAng(hipMidX - shMidX, hipMidY - shMidY);
  const shoulderTiltPerp = foldHalf(shAng - (toAng - 90));

  return {
    torso,
    elbowAbove: torso > 1e-4 ? (shY - elY) / torso : NaN,
    spanTorso:  torso > 1e-4 ? span / torso : NaN,
    // Signed: + = back to camera, − = facing camera (see spanSigned above).
    facingIdx:  torso > 1e-4 ? spanSigned / torso : NaN,
    // Horizontal framing. RAW image x (not aspect-scaled) because this is about
    // where he sits in the frame, not about geometry.
    centreX: (lm[L.LSH].x + lm[L.RSH].x + lm[L.LHIP].x + lm[L.RHIP].x) / 4,
    elbowAngle: (lEl + rEl) / 2,
    elbowAsym:  Math.abs(lEl - rEl),
    shoulderTilt,
    // Ground-independent shoulder level. ADVISORY ONLY — see pose-gates.js: the
    // REFERENCE (hip midpoint) shifts when he hikes a hip to show a calf, so a
    // single posed frame cannot certify this. Measured on his 2026-10-24 stills:
    // square-stance poses read +0.88 / +1.10 / +2.06, but the two lat spreads
    // (hip shifted) read -3.25 / -2.32. Same body, same session. The pose moves
    // the reference, so this informs and never blocks.
    shoulderTiltPerp,
    lElbowY: P(L.LEL).y, rElbowY: P(L.REL).y,
    kneeAngle: (kL + kR) / 2,
    kneeAsym:  Math.abs(kL - kR),
    legVis: Math.min(P(L.LKN).visibility, P(L.RKN).visibility,
                     P(L.LAN).visibility, P(L.RAN).visibility),
    // Side poses occlude the far knee in profile (measured: side bicep knee vis
    // 0.41, side vacuum 0.35), so a side pose must be judged on the ANKLE —
    // which is the only part that carries the calf/foot information anyway.
    ankleVis: Math.min(P(L.LAN).visibility, P(L.RAN).visibility),
    vis: Math.min(P(L.LSH).visibility, P(L.RSH).visibility, P(L.LHIP).visibility, P(L.RHIP).visibility),
  };
}

// ── temporal smoothing ───────────────────────────────────────────────────
// ⚠️ THE POSE LANDMARKER IS NOISY FRAME TO FRAME. A single-frame tolerance is
// not a tolerance on the ATHLETE, it is a tolerance on the MODEL. With +/-4 deg
// on the symmetry gate, landmark jitter alone can flip green/red several times
// a second — the athlete then chases a target that is moving without them.
// ⇒ Median of the last SMOOTH_N frames. Median, not mean: one wild frame cannot
//   drag the value, so a single bad landmark read is simply ignored.
const SMOOTH_N = 9;
let mbuf = [];

function resetSmooth() { mbuf = []; }

// v1.8.10 — the ONE place gate values become export rows. Called at the locked
// frame and nowhere else, so the record describes the hold rather than the exit.
function snapshotGates(gates) {
  return gates.map(g => ({
    name: g.id,
    pass: !!g.pass,
    value: Number.isFinite(g.value) ? +g.value.toFixed(3) : null,
    target: g.manual ? 'manual' : `[${g.min}, ${g.max}]`,
    status: g.status,
  }));
}

function smooth(m) {
  mbuf.push(m);
  if (mbuf.length > SMOOTH_N) mbuf.shift();
  const out = {};
  for (const k in m) {
    const vals = mbuf.map(x => x[k]).filter(Number.isFinite).sort((a, b) => a - b);
    out[k] = vals.length ? vals[vals.length >> 1] : m[k];
  }
  return out;
}

// ── gate evaluation ──────────────────────────────────────────────────────
// HYSTERESIS: once a gate goes green it STAYS green until the value leaves the
// band by HYST_FRAC of the band width. A gate that flickers at the boundary can
// never accumulate the 10 s hold, which is exactly the "never could lock"
// symptom on Back Double Biceps (2026-10-22).
const HYST_FRAC = 0.15;
const gatePrev = {};

function resetGates() { for (const k in gatePrev) delete gatePrev[k]; }

// ⭐⭐⭐ v1.8.15 — FACING LATCH, and it exists because of a real bug Kevin hit.
// Kevin, 2026-12-11: *"I rotated left and right to show reduced shoulder width
// and it still did not like it."* He was describing Front Relaxed, and he was
// right about the cause. `front_facing` was STILL on `spanTorso` (0.50-0.66)
// while v1.8.14 had already moved the back gates to `facingIdx`. spanTorso
// measures WIDTH, not facing — so every rotation he made to spread the lats
// NARROWED the reading and pushed him further from passing. He was fighting an
// instrument that cannot see the question being asked. That gate is now on
// `facingIdx` with a negative band (see pose-gates.js).
//
// THIS BLOCK answers his actual request: *"please use that shoulder changes as
// part of a recalibrate if the face the camera or face away camera is triggered."*
// A lat spread TWIST collapses |facingIdx| by foreshortening the shoulder line —
// through no fault of the athlete, and with no change of orientation. Grading the
// instantaneous value therefore fails a man who is standing perfectly square and
// merely rotating to show width.
// ⇒ LATCH THE SIGN, FLOOR THE MAGNITUDE. Orientation is a low-frequency truth;
//   shoulder width is a high-frequency pose variable. Once the sign is confident
//   it is HELD. A magnitude collapse (a twist) never clears it. Only a confident
//   OPPOSITE sign, sustained for FACE_FLIP_FRAMES, flips it — which is a genuine
//   turn-around and is exactly what should flip it.
// ⚠️ Reset per pose (see the reset at the pose-change site) so a BACK latch can
//   never leak into a FRONT pose and require 6 frames to correct.
const FACE_LOCK_MAG   = 0.45;   // |facingIdx| at/above this is a confident read
const FACE_FLIP_FRAMES = 6;     // consecutive confident opposite frames to flip
let faceLatchSign = 0;          // 0 = not yet established, +1 = back, -1 = front
let faceOppCount  = 0;

function resetFacing() { faceLatchSign = 0; faceOppCount = 0; }

function latchFacing(v) {
  if (!Number.isFinite(v)) return v;
  const mag = Math.abs(v), sign = Math.sign(v);
  if (mag >= FACE_LOCK_MAG && sign !== 0) {
    if (faceLatchSign === 0) { faceLatchSign = sign; faceOppCount = 0; }
    else if (sign !== faceLatchSign) {
      if (++faceOppCount >= FACE_FLIP_FRAMES) { faceLatchSign = sign; faceOppCount = 0; }
    } else faceOppCount = 0;
  } else {
    faceOppCount = 0;   // a TWIST is not evidence of a turn — never clears the latch
  }
  if (faceLatchSign === 0) return v;
  return faceLatchSign * Math.max(mag, FACE_LOCK_MAG);
}

function evaluate(pose, m) {
  return pose.gates.map(g => {
    if (g.measure === 'manual')
      return { ...g, value: null, pass: manualTicked[g.id] !== false, manual: true };
    let v = m[g.measure];
    // ⚠️ GROUND-REFERENCE FALLBACK. shoulderTiltFloor is null when neither the
    // ankle line nor the hip line is trustworthy (side poses occlude the far
    // ankle: measured vis 0.17-0.54). A MISSING reference must never be graded
    // as a failure — fall back to the raw tilt and judge on that.
    if (g.measure === 'shoulderTiltPerp' && !Number.isFinite(v)) v = m.shoulderTilt;
    let ok = false;
    if (Number.isFinite(v)) {
      const span = (g.max - g.min) || 1;
      const h = span * HYST_FRAC;
      ok = (gatePrev[g.id] === true)
        ? (v >= g.min - h && v <= g.max + h)     // sticky while green
        : (v >= g.min && v <= g.max);            // must be clean to enter
    }
    gatePrev[g.id] = ok;
    // ⚠️ ADVISORY — reported and spoken, but does NOT block the lock.
    // elbowAngle was measured in anisotropic (normalised x,y) space until
    // 2026-10-23, so every band on it was derived from a wrong number. Those
    // bands are invalid until re-derived from real post-fix data; until then
    // this gate gives information instead of holding the athlete hostage.
    const advisory = !!g.advisory || g.measure === 'elbowAngle';
    return { ...g, value: v, pass: ok, advisory };
  });
}

// The cue to show: the WORST failure wins, one line only.
function pickCue(gates, m) {
  const fails = gates.filter(g => !g.pass && !g.manual);
  if (!fails.length) return null;
  // ⚠️ CUE-CONFLICT FIX (Kevin, 2026-10-23): *"kept telling me to raise my left
  // elbow until they were not parallel, then it would complain my shoulder was
  // not level."* Raising an elbow ELEVATES that shoulder, so fixing symmetry
  // breaks shoulder_level — and dropping the shoulder drops the elbow, breaking
  // symmetry again. The two chase each other and the pose never locks.
  // ⇒ The SHOULDER LINE IS THE BASE. Fix it first; elbow height follows from
  //   scapular position anyway. One instruction instead of two fighting ones.
  // ⚠️ .startsWith so shoulder_level_fr / shoulder_level_br (front/back relaxed)
  // are caught too — they were falling through to fails[0] and getting the
  // WRONG gate's cue.
  const g = fails.find(x => x.id.startsWith('shoulder_level')) || fails[0];
  if (g.sideAware) {
    // ⚠️ 2026-10-24 — NAME THE SIDE, and get the DIRECTION right per measure.
    // Kevin: *"It kept asking me to lower my shoulders ... I have no idea what that
    // even means."* 'Drop your high shoulder' is unactionable — it never says WHICH one.
    //   • symmetry (elbowAsym): you fix it by RAISING the lower elbow -> name the LOWER side
    //   • shoulderTilt:         you fix it by DROPPING the higher shoulder -> name the HIGHER side
    // shoulderTilt = atan2(RSH.y - LSH.y, |RSH.x - LSH.x|) and image y grows DOWNWARD,
    // so tilt > 0  =>  RSH sits LOWER  =>  his LEFT shoulder is the HIGH one.
    let side;
    if (/^shoulderTilt/.test(g.measure || '')) {   // shoulderTilt | shoulderTiltFloor
      side = (Number(g.value) > 0) ? 'left' : 'right';
    } else {
      side = m.lElbowY > m.rElbowY ? 'left' : 'right';
    }
    return (g.cueHigh || '').replace('{side}', side);
  }
  const v = g.value;
  if (Number.isFinite(v) && Number.isFinite(g.min) && v < g.min) return g.cueLow || g.label;
  if (Number.isFinite(v) && Number.isFinite(g.max) && v > g.max) return g.cueHigh || g.label;
  return g.label;
}

// ── voice ────────────────────────────────────────────────────────────────
const speechOK = typeof window !== 'undefined' && 'speechSynthesis' in window;

function speak(text, interrupt = true) {
  if (!voiceOn || !speechOK || !text) return;
  try {
    if (interrupt) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.02; u.pitch = 1.0; u.volume = 1.0;
    speechSynthesis.speak(u);
  } catch (_) { /* speech is a nicety, never fatal */ }
}

function announcePose(p) {
  // Label first, then the cues. This is the ONLY instruction he gets for a
  // back pose, so it is not optional.
  //
  // v1.8.16 — the LOWER BODY line is spoken too. Kevin, 2026-12-11: "include the
  // lower body instructions as there are a lot there to remember." The legs are
  // scored in every pose and the correct stance differs pose to pose (straight in
  // the front poses, bent on the toe in the side poses, split in abs & thighs), so
  // holding it in your head while fighting a gate is exactly where it gets lost.
  // It is spoken once, on arrival, before the hold can start.
  const lower = p.lower ? ' ' + p.lower.replace(/^LEGS — /, 'Legs. ') : '';
  speak(`${p.label}. ${p.cues.join('. ')}.${lower}`);
}

function maybeSpeakCue(cue, now) {
  if (!cue) return;
  // ⚠️ HARD FLOOR BETWEEN ANY TWO UTTERANCES.
  // The symmetry cue names a side, so when the athlete rocks between the two
  // elbows the TEXT alternates — and `cue !== lastCueSpoken` is then true every
  // frame, which defeated the repeat throttle entirely and queued a continuous
  // stream of speech. The floor is what actually stops the chatter.
  if (now - lastSpeakAt < SPEAK_MIN_GAP) return;
  if (cue === lastCueSpoken && now - lastCueAt < CUE_REPEAT_MS) return;
  lastCueSpoken = cue; lastCueAt = now; lastSpeakAt = now;
  speak(cue);
}

// ── drawing ──────────────────────────────────────────────────────────────
const CONN = [[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28]];
function draw(lm, gates) {
  const w = overlay.width, h = overlay.height;
  ctx.clearRect(0, 0, w, h);
  if (!lm) return;
  const bad = new Set();
  gates.forEach(g => {
    if (g.pass || g.manual) return;
    if (g.id === 'elbow_height' || g.id === 'elbow_high' || g.id === 'elbow_below' ||
        g.id === 'elbow_angle') { bad.add(L.LEL); bad.add(L.REL); }
    if (g.id === 'symmetry') { bad.add(L.LEL); bad.add(L.REL); }
    if (g.id === 'shoulder_level') { bad.add(L.LSH); bad.add(L.RSH); }
    if (g.id === 'side_on') { bad.add(L.LSH); bad.add(L.RSH); }
  });
  ctx.lineWidth = Math.max(2, w / 240);
  CONN.forEach(([a, b]) => {
    ctx.strokeStyle = (bad.has(a) || bad.has(b)) ? '#ff3b3b' : 'rgba(60,255,140,.85)';
    ctx.beginPath(); ctx.moveTo(lm[a].x * w, lm[a].y * h);
    ctx.lineTo(lm[b].x * w, lm[b].y * h); ctx.stroke();
  });
  [L.LSH, L.RSH, L.LEL, L.REL, L.LWR, L.RWR, L.LHIP, L.RHIP, L.LKN, L.RKN].forEach(i => {
    ctx.fillStyle = bad.has(i) ? '#ff3b3b' : '#3cff8c';
    ctx.beginPath(); ctx.arc(lm[i].x * w, lm[i].y * h, Math.max(3, w / 150), 0, 7); ctx.fill();
  });
}

// ── session control ──────────────────────────────────────────────────────
const manualTicked = {};
const shuffle = a => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [x[i], x[j]] = [x[j], x[i]]; } return x; };

// FIX 4 — a FRONT pose always opens the session so he can confirm framing
// before he turns his back to the camera. The rest are still shuffled.
function buildOrder() {
  // v1.8.6 — the session mode decides WHICH poses run.
  const key = (elMode && elMode.value) || 'full';
  const mode = (typeof MODES !== 'undefined' && MODES[key]) ? MODES[key] : null;
  const ids = mode ? mode.poses : GATES.POSES.map(p => p.id);
  const set = GATES.POSES.filter(p => ids.indexOf(p.id) !== -1);
  if (!set.length) return [GATES.POSES[0]];
  const front = set.filter(p => p.facing === 'FRONT').sort((a, b) => a.order - b.order);
  const opener = front[0] || set[0];
  return [opener, ...shuffle(set.filter(p => p !== opener))];
}

function startSession() {
  order = buildOrder();
  idx = 0; state = 'pose';
  shots = [];                                  // v1.8.5
  shotSeq = 0;                                 // v1.8.12 — reset with the shot list
  t0 = performance.now();
  session = { session: { date: new Date().toISOString(),
                         app: 'titan-pose v' + (window.APP_VERSION || 'unknown'),
                         // v1.8.6 — which mode ran, so a Quarters session is never
                         // compared against a Full check-in.
                         mode: (elMode && elMode.value) || 'full',
                         started_at: new Date().toISOString(),
                         camera: facing,
                         resolution: `${video.videoWidth}x${video.videoHeight}`,
                         order: order.map(p => p.id) }, poses: [] };
  elStart.disabled = true; elStop.disabled = false; elSummary.textContent = '';
  elPrev.disabled = false; elNext.disabled = false;
  beginPreflight();
}

// ── v1.8.17 FRAME CHECK — the first thing in a session is NOT a pose ──────
// Kevin, 2026-12-22: *"need more time to level the phone before first pose. Make the
// first pose not a real one but a phone framing one. It should check for phone level,
// feet in frame, good contrast, then say good and start first real check-in photo."*
//
// WHY IT IS ITS OWN STATE AND NOT A POSE: a pose has a 10 s hold clock, a record, a
// still and a gate list. None of that should exist for a check that exists to STOP
// the session starting. So `state = 'preflight'` runs before any pose loads, it has no
// timer, and it can take as long as the phone needs — which is the whole point.
// While it is running nothing is recorded and nothing is captured: the first photo of
// the session is pose 1, taken from a frame that already passed all four checks.
const PREFLIGHT_ROWS = [
  ['level', 'Phone level'],
  ['feet',  'Feet in shot'],
  ['light', 'Light and contrast'],
  ['body',  'Whole body in frame'],
];
const PREFLIGHT_ROLL_MAX = 2.0;     // deg — tighter than the 10 deg capture block: at
                                    // check-time he can still fix it for free
const PREFLIGHT_DWELL_MS = 1200;    // all four must hold this long before "Good."
// ⭐ v1.8.18 — THE FEET AT THE EDGE. v1.8.17's frame check used legVis alone, and legVis
// (the LITE model) reads 0.88 on a frame where the foot is literally cut off — the heavy
// model calls the same still 0.03, and the VLM confirms the left foot is out of shot.
// MEASURED on the 12-22 stills (lite model, ankle landmark y, 1.00 = bottom edge):
//   feet clipped (heavy legVis 0.02-0.25): abs_thigh 0.995 · quarter right 0.982 · quarter left 0.979
//   feet fine    (heavy legVis 0.72-0.99): 0.916 - 0.958
// ⇒ the split is at 0.97: the ankle must not sit in the bottom 3% of the frame.
const PREFLIGHT_FEET_BOTTOM_MAX = 0.97;
let preflight = null;

function beginPreflight() {
  state = 'preflight';
  preflight = { passSince: null, done: false };
  resetSmooth(); resetGates(); resetFacing(); resetFace(); frameOkPrev = false;
  lastCueSpoken = ''; lastSpeakAt = 0; readySpoken = false;
  elPose.textContent = 'FRAME CHECK';
  elCue.textContent = 'Level the phone, get your feet in the shot, and stand where you ' +
    'will stand for the first pose. There is no timer on this — it waits for you.';
  elCue.className = 'cue';
  if (elLower) elLower.textContent = '';
  elTimer.textContent = '';
  elReady.textContent = 'FRAME CHECK'; elReady.className = 'ready wait';
  elCount.textContent = `0 / ${order.length}`;
  elProgress.style.width = '0%';
  // No skipping a check that has not passed: PREV/NEXT stay dead until pose 1 loads.
  elPrev.disabled = true; elNext.disabled = true;
  elGateList.innerHTML = PREFLIGHT_ROWS.map(([k, label]) =>
    `<li data-p="${k}"><span class="dot"></span>${label}</li>`).join('');
  speak('Frame check. Level the phone, then step back so your feet are in shot.');
}

function runPreflight(lm, now) {
  if (!preflight || preflight.done) return;
  const setRow = (k, ok) => {
    const li = elGateList.querySelector(`[data-p="${k}"]`);
    if (li) li.className = ok ? 'ok' : 'bad';
  };
  if (!lm) {
    elReady.textContent = 'STEP INTO FRAME'; elReady.className = 'ready wait';
    elCue.textContent = 'Step back until your whole body is in shot.';
    elCue.className = 'cue bad';
    PREFLIGHT_ROWS.forEach(([k]) => setRow(k, false));
    maybeSpeakCue('Step into frame.', now);
    draw(null, []);
    preflight.passSince = null;
    return;
  }
  const m = smooth(measure(deroll(lm)));
  const levelOk = !levelReady || Math.abs(rollDeg) <= PREFLIGHT_ROLL_MAX;
  const ankleBottom = Math.max(lm[L.LAN].y, lm[L.RAN].y);
  const feetEdge = ankleBottom > PREFLIGHT_FEET_BOTTOM_MAX;   // v1.8.18 — toes cut off
  const feetOk  = m.legVis >= LEG_VIS_MIN + FRAME_HYST && !feetEdge;
  // ⚠️ A MISSING light reading is not a bad reading: the sampler runs every 500 ms, so the
  // first frames of a frame check genuinely have no number yet. Unknown must pass, or the
  // check would blink red for half a second on every session.
  const lightOk = light.luma == null ? true
                : (light.luma >= LIGHT_LUMA_DIM && (light.sigma == null || light.sigma >= LIGHT_SIGMA_MIN));
  // Headroom above the nose and margin either side: catches "too close" and "off centre",
  // which the feet check alone cannot see.
  const bodyOk  = m.vis > 0.5 && lm[L.NOSE].y > 0.02 && lm[L.NOSE].y < 0.30 &&
                  m.centreX > 0.25 && m.centreX < 0.75;
  setRow('level', levelOk); setRow('feet', feetOk);
  setRow('light', lightOk); setRow('body', bodyOk);

  if (!(levelOk && feetOk && lightOk && bodyOk)) {
    preflight.passSince = null;
    elReady.textContent = 'FRAME CHECK'; elReady.className = 'ready wait';
    let show = '', say = '';
    if (!levelOk)      { show = `PHONE TILTED ${Math.abs(rollDeg).toFixed(1)}° — LEVEL IT`; say = 'Level the phone.'; }
    else if (!lightOk) { show = `LIGHT TOO FLAT (${light.luma ?? '–'}) — ADD LIGHT`;  say = 'More light. The camera cannot see the edges.'; }
    else if (!feetOk)  { show = feetEdge
        ? 'FEET AT THE EDGE — TILT THE PHONE DOWN OR STEP BACK'
        : 'FEET OUT OF SHOT — TILT THE PHONE DOWN OR STEP BACK';
      say = 'Feet out of frame. Tilt the phone down or step back.'; }
    else               { show = 'WHOLE BODY IN FRAME — STEP BACK';                           say = 'Step back. I need your head and your feet.'; }
    elCue.textContent = show; elCue.className = 'cue bad';
    maybeSpeakCue(say, now);
    draw(lm, []);
    return;
  }

  if (preflight.passSince == null) preflight.passSince = now;
  elReady.textContent = 'FRAME CHECK ✓'; elReady.className = 'ready ok';
  elCue.textContent = 'All four checks pass — hold still.';
  elCue.className = 'cue';
  if (now - preflight.passSince < PREFLIGHT_DWELL_MS) { draw(lm, []); return; }

  // All four held. Say so, let the sentence finish, THEN load pose 1 — loadPose()
  // speaks the pose name and speak() cancels, so "Good." has to land first.
  preflight.done = true;
  elReady.textContent = 'FRAME SET';
  elCue.textContent = 'Good. Camera set.';
  speak('Good. Camera set.');
  draw(lm, []);
  setTimeout(() => { if (state === 'preflight') { state = 'pose'; loadPose(); } }, 900);
}

function loadPose() {
  if (idx >= order.length) return finishSession();
  const p = order[idx];
  greenRunStart = 0; holdAccum = 0; lastTick = performance.now();
  poseLoadAt = performance.now(); sawRed = false;   // v1.8.5 anti-false-green
  lastCueSpoken = ''; readySpoken = false; outFrameAt = 0; lastSpeakAt = 0;
  resetSmooth(); resetGates(); resetFacing(); resetFace(); frameOkPrev = false;
  elPose.textContent = p.label;
  elCue.textContent = p.cues.join(' · ');
  elCue.className = 'cue';
  // v1.8.16 — the lower-body instruction stays on screen for the WHOLE pose.
  // It is not a gate cue, so nothing overwrites it: the legs are scored in every
  // pose and there are too many variants to hold in your head mid-set.
  if (elLower) elLower.textContent = p.lower ? p.lower : '';
  elTimer.textContent = '0.0';
  elReady.textContent = 'GET INTO POSITION'; elReady.className = 'ready wait';
  elCount.textContent = `${idx + 1} / ${order.length}`;
  elProgress.style.width = `${(idx / order.length) * 100}%`;
  elPrev.disabled = false; elNext.disabled = false;   // v1.8.17 — live again after the frame check
  elGateList.innerHTML = p.gates.map(g =>
    `<li data-g="${g.id}"><span class="dot"></span>${g.label}` +
    `<em class="${g.status}">${g.status === 'manual' ? 'you judge' : g.status}</em></li>`).join('');
  currentRecord = { pose: p.id, label: p.label, facing: p.facing,
                    hold_seconds: 0, attempts: 1, skipped: false, gates: [],
                    // ── v1.8 timing: the two metrics that show FLAWLESS FLOW ──
                    // t_start  : when this pose was put on screen
                    // t_green  : first frame where EVERY gate passed
                    // set_seconds      = t_green - t_start   "how fast I got in the window"
                    // transition_seconds = t_start - previous t_end   "how fast I reset"
                    t_start: Math.round(performance.now() - t0),
                    t_green: null, t_end: null,
                    set_seconds: null, transition_seconds: null,
                    // v1.8.5: true when t_green was allowed without ever seeing a
                    // red frame — i.e. the geometry may be LEFT OVER from the
                    // previous pose. Never treat such a pose as performed.
                    stale_geometry: null,
                    // v1.8.6 framing + leg advisory (see loop())
                    framing: null, legVis: null, kneeAngle: null, kneeAsym: null,
                    kneeAdvisory: null,
                    still: null,
                    // v1.8.17 — what the head-crop face detector said when this pose
                    // was committed. null = the detector never loaded (legacy behaviour).
                    face_vote: null, face_score: null };
  announcePose(p);
}

// Commit the pose in progress. Partial holds are kept — a skipped pose still
// carries information for calibration.
function commitCurrent(skipped, advance) {
  if (!session || !currentRecord) { currentRecord = null; return; }
  // ⚠️ ALWAYS COMMIT (2026-10-23). A pose he fought with and lost is the most
  // valuable calibration data in the session. Discarding anything under 0.3 s of
  // hold is why back_double_biceps left no trace at all on 2026-10-23 — the one
  // pose that was actually broken. Incomplete poses now carry incomplete:true
  // with hold_seconds 0 instead of vanishing.
  {
    currentRecord.hold_seconds = +(holdAccum / 1000).toFixed(2);
    currentRecord.skipped = !!skipped;
    currentRecord.incomplete = holdAccum <= 300;
    // Camera roll at commit time. Four front poses on 2026-10-23 read
    // shoulder_level between -2.06 and -2.71 — a consistent one-direction bias
    // that smells like phone tilt rather than anatomy. Without the roll in the
    // export those two causes are indistinguishable.
    currentRecord.roll_deg = levelReady ? +rollDeg.toFixed(1) : null;
    currentRecord.level_active = !!levelReady;
    // v1.8.17 — the facing evidence that was on screen when this pose was committed.
    currentRecord.face_vote = faceVote;
    currentRecord.face_score = faceScore;
    // WHY THIS FIELD EXISTS (v1.8.1):
    // transition_seconds is only meaningful when the ATHLETE drives the change.
    //  - 'auto'   : finishPose() advances via setTimeout(loadPose, 700), so the
    //               gap is a near-constant ~0.70s. That measures the app.
    //  - 'manual' : next/prev call loadPose() immediately, so the gap is real
    //               time the athlete took to reset. That measures the athlete.
    // Without this label the two are indistinguishable in the history and any
    // trend on transition_seconds would be meaningless.
    currentRecord.advance = advance || 'auto';
    // Light at commit time. Recorded so v2.0's PROGRESS tab can flag sessions
    // shot in poor light — a dim/noisy session has unreliable set_seconds and
    // must NOT be compared against a clean one.
    currentRecord.light = (light.luma != null) ? { luma: light.luma, noise: light.noise } : null;
    currentRecord.t_end = Math.round(performance.now() - t0);
    // set-time: how long it took to find the pose window
    if (Number.isFinite(currentRecord.t_start) && Number.isFinite(currentRecord.t_green)) {
      currentRecord.set_seconds = +((currentRecord.t_green - currentRecord.t_start) / 1000).toFixed(2);
    }
    // transition-time: the gap from the PREVIOUS pose locking to this one starting
    const prev = session.poses[session.poses.length - 1];
    if (prev && Number.isFinite(prev.t_end) && Number.isFinite(currentRecord.t_start)) {
      currentRecord.transition_seconds = +((currentRecord.t_start - prev.t_end) / 1000).toFixed(2);
    }
    session.poses.push(currentRecord);
  }
  currentRecord = null;
}

function finishPose() {
  commitCurrent(false, 'auto');
  state = 'pose'; idx++;
  // ⭐ v1.8.12 — 700 ms was too short. "Locked." takes ~650 ms at rate 1.02, and
  // loadPose() -> announcePose() -> speak() calls speechSynthesis.cancel(), so the
  // confirmation was being cut off right as it ended. Kevin, 2026-10-30: *"I am
  // listening to the lock command to know you snapped a posed picture. make sure that
  // happens for each one."* He could not rely on it because it was being clipped.
  // 1400 ms lets the utterance finish before the next pose speaks.
  setTimeout(loadPose, 1400);
}

// FIX 2 — manual navigation, works at any time during a pose.
function nextPose() {
  if (!session) return;
  commitCurrent(true, 'manual');
  if (idx + 1 >= order.length) return finishSession();
  idx++; loadPose();
}

function prevPose() {
  if (!session) return;
  commitCurrent(true, 'manual');
  if (idx > 0) idx--;          // at the first pose, just restart it
  loadPose();
}

function finishSession() {
  state = 'done';
  commitCurrent(true, 'end');
  stopCamera();
  elReady.textContent = 'SESSION COMPLETE'; elReady.className = 'ready ok';
  elPose.textContent = 'Done'; elCue.textContent = '';
  elProgress.style.width = '100%';
  elExport.disabled = false;
  elBundle.disabled = false;
  elPrev.disabled = true; elNext.disabled = true;
  elSummary.textContent = summaryText() + `\nPHOTOS: ${shots.length} captured`;
  speak('Session complete.');
}

// ── main loop ────────────────────────────────────────────────────────────
function loop() {
  if (!running) return;
  requestAnimationFrame(loop);
  if (!landmarker || video.readyState < 2) return;
  syncOverlay();
  updateLevelUI();
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;

  // ⭐ v1.8.12 — IMAGE mode pairs with detect(), NOT detectForVideo().
  // Verified live in a browser against tasks-vision 0.10.14 rather than guessed:
  //   detect(HTMLVideoElement) -> 10/10 calls clean
  //   detect(HTMLCanvasElement) -> works
  //   detect(ImageData)         -> works
  //   detect({data,width,height}) -> THROWS texImage2D overload  ⛔ never do this
  // The image class is `MPImage`, not `Image`, and its constructor is a 7-arg internal
  // factory — never hand-build one. Passing the <video> element is the correct path.
  let res;
  try {
    res = landmarker.detect(video);
  } catch (e) {
    console.warn('detect failed', e);
    draw(null, []);
    return;
  }
  const now = performance.now();
  const dt = Math.min(200, now - lastTick); lastTick = now;
  const lm = res.landmarks && res.landmarks[0];

  // ⭐ v1.8.17 — the frame check runs BEFORE any pose exists. It has its own branch so
  // that nothing below (roll block, stuck-still capture, gates, hold clock) can fire
  // during it: a check that exists to stop the session must not be recorded as a pose.
  if (state === 'preflight') { runPreflight(lm, now); return; }
  if (state !== 'pose') { draw(lm, []); return; }

  if (!lm) {
    // FIX 3 — he cannot see the screen in a back pose. Tell him.
    draw(lm, []);
    elReady.textContent = 'STEP INTO FRAME'; elReady.className = 'ready wait';
    if (now - outFrameAt > OUT_OF_FRAME_MS) { outFrameAt = now; speak('Step into frame.'); }
    return;
  }

  const pose = order[idx];

  // ⭐ v1.8.12 ROLL CAPTURE BLOCK — Kevin, 2026-10-30.
  // Deliberately ABOVE the stuck-still timer: if we only blocked the lock, a tilted phone
  // would still fall through and dump a _STUCK frame. Nothing is captured past the block.
  // Hysteresis (10 in / 8 out) stops a reading sitting on the line from strobing.
  if (levelReady) {
    rollBlocked = rollBlocked
      ? Math.abs(rollDeg) > ROLL_RELEASE_MAX
      : Math.abs(rollDeg) > ROLL_CAPTURE_MAX;
  } else {
    rollBlocked = false;          // no sensor = cannot judge = must not block
  }
  if (rollBlocked) {
    elReady.textContent = 'PHONE TILTED ' + Math.abs(rollDeg).toFixed(1) + '° — FIX IT';
    elReady.className = 'ready bad';
    elCue.textContent = 'Level the phone. Past ' + ROLL_CAPTURE_MAX +
      ' degrees the geometry is describing the phone, not you — so nothing gets captured.';
    elCue.className = 'cue bad';
    elTimer.textContent = (holdAccum / 1000).toFixed(1);
    if (now - rollBlockAt > OUT_OF_FRAME_MS) {
      rollBlockAt = now;
      lastSpeakAt = now;   // v1.8.12 — same cue floor, same reason
      speak('Phone tilted. Level it and I will start again.');
    }
    draw(lm, []);
    return;
  }

  // ⭐ KEVIN'S OWN REQUEST, 2026-10-27: *"if after 10 seconds you don't get a lock
  // grab a picture so you can train on it to see why a lock is not happening."*
  // HE IS RIGHT, and it is why the 10-27 session is only half-diagnosable: capture
  // fired ONLY on POSE LOCKED, so the four poses that FAILED have no photo at all.
  // You cannot debug a failure you did not photograph.
  if (currentRecord && !currentRecord.t_green && !currentRecord.stuck_still
      && !currentRecord.stuck_attempted
      && (performance.now() - poseLoadAt) > STUCK_STILL_MS) {
    // ⭐ v1.8.12 — ONE ATTEMPT PER POSE, and the flag is set SYNCHRONOUSLY.
    // captureStill() nulls the field again if toBlob fails, so `stuck_still` alone can
    // re-arm the capture; `stuck_attempted` never clears, so a failed encode cannot cause a
    // second silent retry. Before this the guard was defeated by the async gap and one
    // failed pose produced FOUR stills and FOUR spoken verdicts in a headless test.
    currentRecord.stuck_attempted = true;
    captureStill(pose.id, pose.label, 'stuck_still', '_STUCK');
    // ⭐ v1.8.12 — TELL HIM. This used to be SILENT, so he stood in a pose he had
    // already failed with no idea whether a photo had been taken or not. Kevin,
    // 2026-10-30: *"if it cannot lock then how are you to know. I am listening to the
    // lock command to know you snapped a posed picture. make sure that happens for
    // each one."* Every pose now ends with an audible verdict — "Locked." or this.
    if (currentRecord) currentRecord.stuck_announced = true;
    lastSpeakAt = now;   // v1.8.12 — hold the cue floor so the verdict is not cut off
    speak('No lock. Photo saved, but retake this pose.');
  }

  // ORDER MATTERS: un-roll the body -> measure in isotropic space -> median smooth.
  const m = smooth(measure(deroll(lm)));
  // v1.8.15 — facing is LATCHED after smoothing. Applied here, not inside
  // measure(), so the latch sees the median-filtered facingIdx rather than raw
  // per-frame noise, and so it never re-enters mbuf (no circularity).
  m.facingLatched = latchFacing(m.facingIdx);
  // ⭐ v1.8.17 — FACE VOTE, every FACE_EVERY_N frames. Kevin, 2026-12-22: the latched
  // shoulder sign still let a FRONT pose lock while he was mid-turn, because the sign
  // is only reliable once he is already square. The head-crop face detector does not
  // care about the sign — it answers "is there a face in that box" with a score.
  if (++faceFrame % FACE_EVERY_N === 0) sampleFace(lm);
  // ⛔ THE VETO. It is deliberately one-directional evidence: a face in the head box
  // for a BACK pose, or NO face in it for a FRONT pose. 'unknown' (fewer than 3 reads,
  // or the detector never loaded) never vetoes — a missing instrument must not lock
  // him out of the app.
  let facingCue = null;
  if (pose.facing === 'FRONT' && faceVote === 'back') facingCue = 'TURN AROUND, FACE THE CAMERA';
  if (pose.facing === 'BACK'  && faceVote === 'front') facingCue = 'TURN AROUND, BACK TO THE CAMERA';
  const facingOk = !facingCue;
  const gates = evaluate(pose, m);

  // per-gate UI
  gates.forEach(g => {
    const li = elGateList.querySelector(`[data-g="${g.id}"]`);
    if (li) li.className = g.pass ? 'ok' : (g.advisory ? 'adv' : 'bad');
  });

  // ── v1.8.6 FRAMING PRE-GATE ────────────────────────────────────────────
  const framingNeed = pose.facing === 'SIDE' ? SIDE_ANKLE_MIN : LEG_VIS_MIN;
  const framingHave = pose.facing === 'SIDE' ? m.ankleVis : m.legVis;
  const framingOk = frameOkPrev
    ? framingHave >= framingNeed - FRAME_HYST
    : framingHave >= framingNeed + FRAME_HYST;
  frameOkPrev = framingOk;

  const allGreen = framingOk && facingOk && gates.every(g => g.pass || g.advisory) && m.vis > 0.5;

  if (!allGreen) {
    greenRunStart = 0;
    readySpoken = false;
    // v1.8.10 — count a red only AFTER the settle window. Walking out of the
    // PREVIOUS pose leaves red frames in the first moments of this one, which
    // satisfied the v1.8.5 guard before he had even turned around.
    if (performance.now() - poseLoadAt >= MIN_SETTLE_MS) sawRed = true;
    // ⛔ v1.8.17 — THE FACING VETO OUTRANKS EVERYTHING, including framing. If the head
    // box says his back is to the camera while a FRONT pose is up, no other correction
    // is worth saying: he is not in the pose, he is walking into it.
    if (!facingOk) {
      elReady.textContent = pose.facing === 'FRONT' ? 'NOT FACING THE CAMERA' : 'STILL FACING THE CAMERA';
      elReady.className = 'ready bad';
      elCue.textContent = facingCue; elCue.className = 'cue bad';
      elTimer.textContent = (holdAccum / 1000).toFixed(1);
      maybeSpeakCue(facingCue, now);
      draw(lm, gates);
      return;
    }
    // ⚠️ A framing failure OUTRANKS a physique cue. Telling him his elbow is low
    // when the real problem is his feet are out of shot sends him the wrong way.
    if (!framingOk) {
      elReady.textContent = 'FEET OUT OF FRAME';
      elReady.className = 'ready bad';
      elCue.textContent = pose.facing === 'SIDE'
        ? 'TILT THE PHONE DOWN — your FOOT is out of shot, and the foot is what shows the calf.'
        : 'TILT THE PHONE DOWN or STEP BACK — knees and feet are out of shot.';
      elCue.className = 'cue bad';
      if (now - outFrameAt > OUT_OF_FRAME_MS) { outFrameAt = now; speak('Feet out of frame. Tilt the phone down.'); }
      elTimer.textContent = (holdAccum / 1000).toFixed(1);
      currentRecord.framing = false;
      // v1.8.16 — NAME THE FAILURE. A framing failure used to be recorded only as
      // framing:false + a legVis number, and the export never said which pose ended
      // with no accepted still. Kevin read a framing failure as a SHOULDER/facing
      // failure on 2026-12-11 (front_relaxed, legVis 0.03) - the app had told him
      // "feet out of frame" and he still diagnosed the wrong gate. Record it plainly.
      currentRecord.failureReason = 'framing';
      currentRecord.legVis = +framingHave.toFixed(2);
      currentRecord.kneeAngle = Number.isFinite(m.kneeAngle) ? +m.kneeAngle.toFixed(1) : null;
      currentRecord.kneeAsym = Number.isFinite(m.kneeAsym) ? +m.kneeAsym.toFixed(1) : null;
      draw(lm, gates);
      return;
    }
    // ⚠️ 2026-10-27 — DO NOT CUE A BODY THAT IS STILL WALKING INTO THE POSE.
    // The framing check above still runs (a framing failure is real from frame one),
    // but a PHYSIQUE cue inside the settle window is describing the previous pose.
    if (performance.now() - poseLoadAt < CUE_SETTLE_MS) {
      elReady.textContent = 'SETTLING…'; elReady.className = 'ready wait';
      elTimer.textContent = (holdAccum / 1000).toFixed(1);
      draw(lm, gates);
      return;
    }
    const cc = centreCue(m);
    const cue = cc ? cc.text : pickCue(gates, m);
    if (cue) { elCue.textContent = cc ? cc.short : cue; elCue.className = 'cue bad'; }
    // Disambiguate WHY he isn't being seen. The landmarker failing is the real
    // signal; luma only breaks the tie between "wrong place" and "wrong room".
    if (m.vis > 0.5) {
      elReady.textContent = 'NOT YET';
    } else if (light.luma != null && light.luma < LIGHT_LUMA_DIM) {
      elReady.textContent = `TOO DARK (${Math.round(light.luma)}) — ADD LIGHT`;
    } else {
      elReady.textContent = 'STEP INTO FRAME';
    }
    elReady.className = 'ready wait';
    maybeSpeakCue(cue, now);
    // hold clock PAUSES, does not reset
  } else {
    if (!greenRunStart) greenRunStart = now;
    // v1.8.5 — stamp t_green only when the pose has SETTLED *and* he has moved
    // into it. Without this a pose inherits the previous pose's geometry and
    // stamps green on frame one (measured: 27 ms on most_muscular).
    // v1.8.10 — PLUS a dwell: allGreen must hold for LOCK_DWELL_MS. `sawRed` alone
    // was not enough because walking OUT of the previous pose sets it within
    // milliseconds of loadPose(), so the guard was satisfied before he had even
    // turned around. See the LOCK_DWELL_MS comment at the constants.
    if (currentRecord && currentRecord.t_green == null) {
      const settledFor = performance.now() - poseLoadAt;
      const greenFor0 = now - greenRunStart;
      if (settledFor >= MIN_SETTLE_MS && greenFor0 >= LOCK_DWELL_MS
          && (sawRed || settledFor >= STALE_FALLBACK_MS)) {
        currentRecord.t_green = Math.round(performance.now() - t0);
        if (!sawRed) currentRecord.stale_geometry = true;
        // ⭐ FREEZE the gate values at the LOCKED frame. They used to be
        // overwritten on every frame including the 0.73 s he spends leaving the
        // pose, so the export described the EXIT, not the hold — abs_thigh saved
        // elbow_high 0.283 against a 0.45 floor and most_muscular saved a failing
        // elbow_angle, both after completing a 10 s green hold.
        currentRecord.gates = snapshotGates(gates);
        currentRecord.lock_green_ms = Math.round(greenFor0);
      }
    }
    const greenFor = now - greenRunStart;
    if (greenFor >= READY_MS) {
      holdAccum += dt;
      elReady.textContent = 'READY — HOLD'; elReady.className = 'ready ok';
      elCue.textContent = pose.cues.join(' · '); elCue.className = 'cue';
      if (!readySpoken) { readySpoken = true; lastCueSpoken = ''; speak('Good. Hold.'); }
    } else {
      elReady.textContent = 'HOLD STILL…'; elReady.className = 'ready wait';
    }
  }

  elTimer.textContent = (holdAccum / 1000).toFixed(1);
  // v1.8.6 — leg geometry + framing, refreshed on every green frame.
  // ⚠️ kneeAngle / kneeAsym are ADVISORY: MediaPipe has no muscle landmarks, so
  // these describe leg POSTURE, not quad contraction. His 2026-10-22 baseline is
  // fronts 174.7-179.6 deg and backs 177.4-177.9 deg, so drift is the signal.
  currentRecord.framing = true;
  // ⭐ v1.8.18 — CLEAR the sticky failure. Kevin's 2026-12-22 export had FIVE poses
  // (front double, back lat, abs & thigh, front lat, back relaxed) carrying
  // `failureReason: "framing"` while ALSO carrying `framing: true`, a 10 s hold and a
  // saved still. The reason was written on the first red framing frame and never
  // cleared, so the export called a completed pose a failure.
  currentRecord.failureReason = null;
  currentRecord.legVis = +framingHave.toFixed(2);
  currentRecord.kneeAngle = Number.isFinite(m.kneeAngle) ? +m.kneeAngle.toFixed(1) : null;
  currentRecord.kneeAsym = Number.isFinite(m.kneeAsym) ? +m.kneeAsym.toFixed(1) : null;
  currentRecord.kneeAdvisory =
    (currentRecord.kneeAngle != null && (currentRecord.kneeAngle < KNEE_BAND.min || currentRecord.kneeAngle > KNEE_BAND.max))
      ? 'knee OUT of the locked band'
      : (currentRecord.kneeAsym != null && currentRecord.kneeAsym > KNEE_ASYM_MAX)
        ? 'L/R knee asymmetric — is one leg slack?'
        : null;
  // v1.8.10 — FREEZE ONCE LOCKED. This used to overwrite on every frame, so the
  // saved gate values were whatever the body was doing as he LEFT the pose.
  // After t_green the snapshot taken at the locked frame stands.
  if (currentRecord && currentRecord.t_green == null) {
    currentRecord.gates = snapshotGates(gates);
  }

  draw(lm, gates);

  if (holdAccum >= HOLD_MS) {
    elReady.textContent = 'POSE LOCKED ✓'; elReady.className = 'ready ok';
    elCue.textContent = '';
    speak('Locked.');
    holdAccum = HOLD_MS;      // stop the clock ticking past the target
    captureStill(pose.id, pose.label);   // v1.8.5 — full-res frame, motionless
    finishPose();
  }
}

// ── camera + model ───────────────────────────────────────────────────────
function setCamLabel() {
  elFlip.textContent = facing === 'user' ? 'CAM: FRONT' : 'CAM: REAR';
}

// Keep the overlay canvas exactly the size of the video. Called every frame
// because a camera flip, a rotation, or a late metadata event can change the
// video dimensions under us.
function syncOverlay() {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return false;
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
  return true;
}

async function attachStream() {
  if (stream) stream.getTracks().forEach(t => t.stop());

  // ⚠️ 16:9 IS A CROP OF THE NATIVE 4:3 SENSOR.
  // Almost every phone camera reads out 4:3; asking for 16:9 (was 1280x720)
  // discards the top and bottom of the frame. For a head-to-toe pose that is
  // exactly the wrong axis to throw away — it is why the athlete has to stand
  // further back than the room requires.
  // ⇒ Request 4:3 at high resolution, then fall back gracefully if the device
  //    will not honour it.
  const base = { facingMode: { ideal: facing } };
  const tries = [
    { ...base, width: { ideal: 1440 }, height: { ideal: 1080 }, aspectRatio: { ideal: 4 / 3 } },
    { ...base, width: { ideal: 1440 }, height: { ideal: 1080 } },
    { ...base },
  ];
  let lastErr = null;
  for (const v of tries) {
    try { stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false }); break; }
    catch (e) { lastErr = e; }
  }
  if (!stream) throw lastErr || new Error('no camera');

  video.srcObject = stream;
  // ⚠️ WAIT FOR REAL DIMENSIONS. On a camera FLIP the element briefly reports
  // 0x0, and sizing the overlay from that leaves the canvas at 2x2 — the
  // skeleton then draws into a two-pixel box and the whole view goes dead.
  // This is exactly what the first v1.2 build did.
  await new Promise(res => {
    if (video.videoWidth) return res();
    const done = () => { video.removeEventListener('loadedmetadata', done); res(); };
    video.addEventListener('loadedmetadata', done);
    setTimeout(res, 1500);
  });
  try { await video.play(); } catch (_) { /* autoplay race, loop will retry */ }
  syncOverlay();
  lastVideoTime = -1;

  // Report what the device ACTUALLY gave us — camera, resolution and shape.
  // If a phone hands back a 16:9 crop despite the 4:3 request, this shows it.
  const tr = stream.getVideoTracks()[0];
  const st = (tr && tr.getSettings && tr.getSettings()) || {};
  if (st.facingMode) liveFacing = st.facingMode;   // label only — never write intent
  const w = st.width || video.videoWidth, h = st.height || video.videoHeight;
  // Orientation-independent shape label. A phone commonly returns the 4:3
  // request ROTATED (Kevin got 1080x1440 on 2026-10-22) — that is 3:4 PORTRAIT
  // and is the ideal full-body frame, so it must not read as "0.75".
  const long = Math.max(w, h), short = Math.min(w, h);
  const ar = short ? long / short : 0;
  const shape = Math.abs(ar - 4 / 3) < 0.08 ? '4:3'
              : Math.abs(ar - 16 / 9) < 0.08 ? '16:9'
              : Math.abs(ar - 3 / 2) < 0.08 ? '3:2'
              : (w && h ? (long / short).toFixed(2) : '?');
  const orient = h > w ? 'PORTRAIT' : 'LANDSCAPE';
  camBase = `${liveFacing === 'user' ? 'FRONT' : 'REAR'} · ${w}×${h} · ${shape} ${orient}`;
  elCamInfo.textContent = camBase;   // the light sampler appends "· LIGHT <luma> OK|DIM"
  setCamLabel();
}

async function startCamera() {
  elStart.disabled = true; elStart.textContent = 'STARTING…';
  await attachStream();

  if (!landmarker) {
    const fileset = await FilesetResolver.forVisionTasks(MP_WASM);
    landmarker = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MP_MODEL, delegate: 'GPU' },
      // ⭐⭐ v1.8.12 — 'VIDEO' -> 'IMAGE'. THIS IS THE FRAME-MISMATCH FIX.
      // 'VIDEO' enables MediaPipe TEMPORAL TRACKING: it propagates the skeleton from the
      // previous frame instead of detecting fresh. Kevin turns into a pose in ~0.73 s, and
      // when he faces AWAY the tracker loses him and does NOT reacquire — so the gate
      // evaluated a stale body while the saved still showed the real one.
      //   10-29 proof, back_relaxed: gate logged back_facing 0.444 (FAIL) and
      //   relaxed_arms_back 92.9 deg (FAIL); a cold read of the app's OWN saved frame gives
      //   0.826 (PASS). The app's own export note admits it -- "the geometry may belong to
      //   the PREVIOUS pose."
      // IMAGE mode detects every frame from scratch. There is no state to lag.
      // ⚠️ PERFORMANCE, measured not assumed (headless Chrome, same synthetic stream,
      // lite model, 20 calls each): VIDEO 363.9 ms/call vs IMAGE 356.2 ms/call = 0.98x.
      // Dropping the tracker costs NOTHING here, because the tracker was not what the time
      // was going into. Every pose is independent and he re-poses between them, so temporal
      // continuity buys this app nothing and actively corrupts the verdict.
      runningMode: 'IMAGE', numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5,
    });
  }
  // ⭐ v1.8.17 — the face vote's own model. A failure here is NON-FATAL by design:
  // without it the app falls back to v1.8.16 facing behaviour (no veto) rather than
  // refusing to run. minDetectionConfidence 0.3 because the vote takes a median of
  // 5 reads and thresholds at 0.50 — the band 0.30-0.50 is information, not a yes.
  if (!faceDetector) {
    try {
      const fset = await FilesetResolver.forVisionTasks(MP_WASM);
      faceDetector = await FaceDetector.createFromOptions(fset, {
        baseOptions: { modelAssetPath: FACE_MODEL, delegate: 'GPU' },
        runningMode: 'IMAGE', minDetectionConfidence: 0.3,
      });
    } catch (e) {
      console.warn('face detector unavailable — facing veto disabled', e);
      faceDetector = null;
    }
  }
  running = true; elStart.textContent = 'RUNNING'; elStart.disabled = true;
  elFlip.disabled = false;
  loop();
}

// FIX 1 — swap front/rear without tearing down the session or losing the hold.
async function flipCamera() {
  if (!stream) return;
  facing = facing === 'environment' ? 'user' : 'environment';
  setCamLabel();
  elFlip.disabled = true;
  try {
    await attachStream();
  } catch (e) {
    // the requested camera is unavailable — fall back and say so
    facing = facing === 'environment' ? 'user' : 'environment';
    setCamLabel();
    try { await attachStream(); } catch (_) { console.error(e); }
  } finally {
    elFlip.disabled = !running || !stream;
    savePrefs({ facing });        // remember the choice — survives closing the app
  }
}

function stopCamera() {
  running = false;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  elStop.disabled = true; elFlip.disabled = true;
  elStart.disabled = false; elStart.textContent = 'START SESSION';
  if (speechOK) speechSynthesis.cancel();
}

function stopSession() {
  // ⚠️ COMMIT BEFORE TEARING DOWN. The pose he stops on is almost always the one
  // he was losing to — on 2026-10-23 that was back_double_biceps, and it left
  // the export with no data at all.
  if (session) commitCurrent(true);
  stopCamera(); state = 'idle'; preflight = null;
  elReady.textContent = 'STOPPED'; elReady.className = 'ready wait';
  elPrev.disabled = true; elNext.disabled = true;
  elProgress.style.width = '0%';
  if (session && session.poses.length) {
    elExport.disabled = false;
    // ⚠️ Show the summary on STOP too. It used to only be built by
    // finishSession(), so stopping early left SAVE enabled with a blank panel —
    // he could export a session he could not read.
    elSummary.textContent = summaryText();
  }
}

// ── export ───────────────────────────────────────────────────────────────
function summaryText() {
  if (!session) return '';
  const lines = [`TITAN POSE — ${session.session.date.slice(0, 10)}`,
                 `camera: ${session.session.camera}`];
  let pass = 0, total = 0;
  session.poses.forEach(p => {
    const g = p.gates.filter(x => x.target !== 'manual');
    const pg = g.filter(x => x.pass).length;
    pass += pg; total += g.length;
    lines.push(`${p.label}${p.skipped ? ' (skipped)' : ''}: held ${p.hold_seconds}s · ${pg}/${g.length} gates` +
      (p.set_seconds != null ? ` · set ${p.set_seconds}s` : '') +
      (p.transition_seconds != null
        ? ` · reset ${p.transition_seconds}s${p.advance && p.advance !== 'auto' ? ' (' + p.advance + ')' : ' (auto)'}`
        : '') +
      // v1.8.6: leg POSTURE is advisory, never a gate — landmarks cannot see a
      // quad contraction. It is reported so drift across sessions is visible.
      (p.kneeAdvisory ? ` ⚠ ${p.kneeAdvisory}` : '') +
      // v1.8.5: never let a stale-geometry pose read as a performed one.
      (p.stale_geometry ? ' ⚠ STALE-GEOMETRY (no red frame — may be the previous pose)' : '') +
      // v1.8.17: the face detector's median head-crop score at commit.
      (p.face_score != null ? ` · face ${p.face_score}` : ''));
    g.filter(x => !x.pass).forEach(x => lines.push(`   ✗ ${x.name} = ${x.value} (target ${x.target})`));
  });
  lines.push(`TOTAL: ${pass}/${total} gates passed`);
  return lines.join('\n');
}

// ── v1.8.5 STILL CAPTURE ─────────────────────────────────────────────────
// Kevin, 2026-10-23: "I want you to push the update that lets you capture the
// photos automatically from the frames so I can send them to you. The
// corrolation with the JSON is also good so you cna analyze better."
//
// Taken at POSE LOCKED, not at t_green: the completed 10-second hold guarantees
// he is motionless, so there is no motion blur. Drawn from the LIVE <video> at
// full sensor resolution — deliberately NOT decoded from the recorded stream,
// which would stack H.264 softening on top of the pose.
function captureStill(poseId, label, field, tag) {
  try {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) return;
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    // The preview is mirrored on the front camera; mirror the still to match
    // what he actually saw on screen.
    if (liveFacing === 'user') { ctx.translate(w, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, w, h);
    const seq = String(++shotSeq).padStart(2, '0');
    // tag '_STUCK' marks a still taken because the pose would NOT lock. These are
    // the most valuable frames in the export: they show what the model saw at the
    // moment it failed, which is the only way to tell a framing problem from a
    // landmark problem from a real pose fault.
    const name = `${seq}_${poseId}${tag || ''}.jpg`;
    const rec = currentRecord;
    // ⭐ v1.8.12 — ASSIGN THE FIELD SYNCHRONOUSLY, NOT IN THE CALLBACK.
    // The caller guards on `!currentRecord.stuck_still`, but that field used to be set
    // inside toBlob's async callback — so the guard stayed false for the whole gap and the
    // stuck capture re-fired, producing FOUR identical-in-name stills from one failed pose
    // in a headless test on 2026-10-30. `name` is known right here, so claim it right here.
    if (rec) rec[field || 'still'] = name;
    cv.toBlob(function (blob) {
      if (!blob) { if (rec) rec[field || 'still'] = null; return; }
      shots.push({ name, pose: poseId, label, blob, taken_at: new Date().toISOString() });
      if (elSummary && session) elSummary.textContent =
        summaryText() + `\nPHOTOS: ${shots.length} captured`;
    }, 'image/jpeg', 0.92);
  } catch (e) { console.warn('still capture failed', e); }
}

// ── ZIP writer lives in zip.js ───────────────────────────────────────────
// Moved out of this module on 2026-10-23: a module-scoped makeZip cannot be
// exercised from a test harness, and a ZIP writer that cannot be tested is
// one that fails silently on the phone where it costs the session's photos.
// window.makeZip(files) -> Blob   /   window.crc32(bytes) -> uint32

// One file: photos/01_<pose>.jpg … plus session.json. The photo name carries the
// pose id and its ordinal, so the JSON and the images are correlated by design
// rather than by memory.
async function exportBundle() {
  if (!session) return;
  const files = [];
  for (const s of shots) {
    const buf = new Uint8Array(await s.blob.arrayBuffer());
    files.push({ name: 'photos/' + s.name, data: buf });
  }
  // v1.8.16 — THE EXPORT MUST NAME EVERY POSE THAT HAS NO ACCEPTED STILL.
  // On 2026-12-11 Front Relaxed ended with still:null (framing, legVis 0.03) and the
  // bundle still contained 17 files, so nothing in the filename or the JSON said a pose
  // was missing. The only trace was a *_STUCK.jpg with no partner. Derive the list rather
  // than trust a flag, so it stays correct if a pose is skipped for any other reason.
  const incomplete = (session.poses || [])
    .filter(p => !p.still)
    .map(p => ({
      pose: p.pose,
      label: p.label,
      reason: p.failureReason || (p.framing === false ? 'framing' : 'not-captured'),
      framing: p.framing === true ? true : (p.framing === false ? false : null),
      legVis: p.legVis,
      kneeAngle: p.kneeAngle,
      stuck_still: p.stuck_still || null,
    }));
  const manifest = {
    app: 'titan-pose v' + (window.APP_VERSION || 'unknown'),
    exported_at: new Date().toISOString(),
    photo_count: shots.length,
    pose_count: (session.poses || []).length,
    incomplete_poses: incomplete,
    session: session,
    shots: shots.map(s => ({ file: 'photos/' + s.name, pose: s.pose, label: s.label, taken_at: s.taken_at })),
    note: 'photos/NN_<pose_id>.jpg corresponds to session.poses[NN-1]. ' +
          'stale_geometry:true means the pose was marked complete without ever showing a ' +
          'red frame — the geometry may belong to the PREVIOUS pose. Do not treat as performed. ' +
          'incomplete_poses lists every pose that ended with NO accepted still; a reason of ' +
          '"framing" means the knees/feet were out of shot and is NOT a physique result — ' +
          'retake that pose rather than reading anything into it. ' +
          'v1.8.17: face_vote/face_score come from a BlazeFace head-crop read taken with the ' +
          'pose (median of the last 5 reads, threshold 0.50). A FRONT pose cannot lock while ' +
          'that vote says "back", and a BACK pose cannot lock while it says "front" — that is ' +
          'the 2026-12-22 fix for front_relaxed locking mid-turn. null = detector unavailable.',
  };
  files.push({ name: 'session.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
  const nm = `titan-pose_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.zip`;
  const file = new File([window.makeZip(files)], nm, { type: 'application/zip' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Titan Pose session + photos' }); return; } catch (e) {}
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = nm; a.click();
}

async function exportSession() {
  const json = JSON.stringify(session, null, 2);
  const name = `titan-pose_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  const file = new File([json], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Titan Pose session' }); return; } catch (e) {}
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; a.click();
}

// ── wire up ──────────────────────────────────────────────────────────────
elStart.addEventListener('click', async () => {
  try {
    if (speechOK) speechSynthesis.getVoices();   // warm the voice list on the gesture
    initLevel();                                  // needs this same gesture on iOS
    await startCamera();
    startSession();
  } catch (e) {
    elStart.disabled = false; elStart.textContent = 'START SESSION';
    elReady.textContent = 'CAMERA/MODEL FAILED — see console'; console.error(e);
  }
});
elStop.addEventListener('click', stopSession);
elFlip.addEventListener('click', flipCamera);
elPrev.addEventListener('click', prevPose);
elNext.addEventListener('click', nextPose);
elVoice.addEventListener('click', () => {
  voiceOn = !voiceOn;
  elVoice.textContent = voiceOn ? 'VOICE: ON' : 'VOICE: OFF';
  savePrefs({ voiceOn });
  if (speechOK) speechSynthesis.cancel();
  if (voiceOn) speak('Voice on.');
});
elExport.addEventListener('click', exportSession);
elBundle.addEventListener('click', exportBundle);
elCopy.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(elSummary.textContent); elCopy.textContent = 'COPIED'; }
  catch { elCopy.textContent = 'select + copy manually'; }
  setTimeout(() => elCopy.textContent = 'Copy summary', 1500);
});
elExport.disabled = true;
elVoice.textContent = voiceOn ? 'VOICE: ON' : 'VOICE: OFF';   // reflect the SAVED state
setCamLabel();

// ⭐ v1.8.13 — bring the level up at APP OPEN, not at START. See bootLevel().
// Kevin's 2026-11-03 request; without this the sensor was dead until he hit START,
// and the first pose could commit on a tilted body before he ever saw a reading.
bootLevel();
