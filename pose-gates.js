/* pose-gates.js — TITAN POSE — gate definitions
 *
 * ALL GATES ARE BODY-RELATIVE so they survive camera distance changes.
 *   torso        = |hipMidY - shoulderMidY|                  (vertical body unit)
 *   elbowAbove   = (shoulderMidY - elbowMidY) / torso         (+ = elbow ABOVE shoulder)
 *   elbowAngle   = mean of left/right elbow angles (deg)
 *   elbowAsym    = |leftElbowAngle - rightElbowAngle| (deg)
 *   shoulderTilt = degrees of shoulder-line tilt from horizontal
 *   spanTorso    = shoulderSpan / torso   (span aspect-corrected: x * W/H)
 *   kneeAngle    = mean hip-knee-ankle (deg)      | v1.8.6 leg block
 *   kneeAsym     = |leftKnee - rightKnee| (deg)   | v1.8.6 leg block
 *   legVis       = min(knee,ankle visibility)     | FRAMING check — see below
 *   ankleVis     = min ankle visibility           | side poses are judged on this
 *
 * ⚠️ LEG LOCK AND CALVES — AN HONEST LIMIT.
 * MediaPipe Pose returns 33 JOINT positions and has no muscle landmarks, so a
 * quad CONTRACTION cannot be seen at any resolution: a locked leg and a slack
 * leg can hold the same knee angle. Measured on the 2026-10-22 check-in his
 * front poses span 174.7-179.6 deg and his back poses 177.4-177.9 deg — i.e.
 * his leg lock is already CONSISTENT, and kneeAngle/kneeAsym are ADVISORY
 * readouts, not gates. What IS enforced is FRAMING: on that same set 4 of 11
 * photos had the knees or ankles out of frame, and one of them was Abs & Thigh.
 * A leg gate would have gone red on framing, not on his legs.
 *
 * CALIBRATION STATUS — shown in the UI, do not hide it.
 *   confirmed  = derived from real stage frames of Abarca / Zarif / Bembry (2026-10-21)
 *   estimated  = reasoned from the rulebook, NOT yet validated on your footage
 *   manual     = a judge-visible item landmarks cannot measure; you tick it yourself
 *
 * Session one is a CALIBRATION RUN. Expect to adjust the estimated bands.
 */

const GATES = {
  // ── caliper-level, measured off real frames ─────────────────────────────
  elbowAbove: { kind: 'measured', unit: 'torso' },

  POSES: [
    {
      id: 'front_double_biceps',
      label: 'Front Double Biceps',
      facing: 'FRONT',
      order: 1,
      lower: 'LEGS — support leg straight, quad LOCKED; other leg 40-50 cm forward and OUT, foot turned out. Never let the quads go slack.',
      cues: [
        'One leg forward and out',
        'Elbows level with your shoulders',
        'Hands clenched, turned down',
      ],
      gates: [
        { id: 'elbow_height', measure: 'elbowAbove', min: -0.05, max: 0.10, status: 'confirmed',
          label: 'Elbows level with shoulders',
          cueLow: 'Drive BOTH elbows UP to shoulder height',
          cueHigh: 'Bring BOTH elbows DOWN to shoulder height' },
        { id: 'elbow_angle', measure: 'elbowAngle', min: 65, max: 110, status: 'confirmed',
          label: 'Elbows bent',
          cueLow: 'Bend your elbows more',
          cueHigh: 'Open your elbows slightly' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 4, status: 'confirmed', sideAware: true,
          label: 'Left and right even',
          cueHigh: 'Raise your {side} elbow to match' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'confirmed', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
      ],
    },

    {
      id: 'front_lat_spread',
      label: 'Front Lat Spread',
      facing: 'FRONT',
      order: 2,
      lower: 'LEGS — feet in line, knees STRAIGHT, both quads locked. The leg line is being judged in this pose.',
      cues: ['Hands on your waist', 'Elbows WIDE', 'Rib cage up'],
      gates: [
        { id: 'elbow_below', measure: 'elbowAbove', min: -1.0, max: -0.25, status: 'estimated',
          label: 'Elbows down at the waist',
          cueHigh: 'Hands ON your waist — elbows down' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 6, status: 'estimated', sideAware: true,
          label: 'Left and right even',
          cueHigh: 'Match your {side} elbow to the other side' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'estimated', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
      ],
    },

    {
      id: 'side_chest',
      label: 'Side Chest',
      facing: 'SIDE',
      order: 3,
      lower: 'LEGS — near leg BENT and resting on the TOES; press the toes down, that is what shows the calf. Far leg straight.',
      cues: ['Turn side-on', 'Near arm bent at 90°, far hand grabs the wrist', 'Chest up, arch the rib cage'],
      gates: [
        { id: 'side_on', measure: 'spanTorso', min: 0.35, max: 0.52, status: 'estimated',
          label: 'Turned side-on',
          cueHigh: 'Turn further side-on to the camera' },
        { id: 'manual_chest', measure: 'manual', status: 'manual',
          label: 'Rib cage expanded (your eyes)' },
      ],
    },

    {
      id: 'side_triceps',
      label: 'Side Triceps',
      facing: 'SIDE',
      order: 4,
      lower: 'LEGS — near leg set back on the TOE, calf pressed down. Stand TALL, do not sit into it.',
      cues: ['Turn side-on', 'Near arm driven BACK behind you', 'Abs drawn in and flexed'],
      gates: [
        { id: 'side_on', measure: 'spanTorso', min: 0.35, max: 0.52, status: 'estimated',
          label: 'Turned side-on',
          cueHigh: 'Turn further side-on to the camera' },
        { id: 'manual_abs', measure: 'manual', status: 'manual',
          label: 'Abs drawn in and flexed (your eyes)' },
      ],
    },

    {
      id: 'back_double_biceps',
      label: 'Back Double Biceps',
      facing: 'BACK',
      order: 5,
      lower: 'LEGS — one foot back on the TOES. Contract that thigh AND that calf.',
      cues: ['Back to the camera', 'One foot back on the toes', 'Arch — show the front delt from behind'],
      gates: [
        { id: 'back_facing', measure: 'facingIdx', min: 0.60, max: 1.20, status: 'estimated',
          label: 'Back square to the judges',
          cueLow: 'Turn your back fully to the camera',
          cueHigh: 'Turn your back fully to the camera' },
        { id: 'elbow_height', measure: 'elbowAbove', min: -0.05, max: 0.10, status: 'confirmed',
          label: 'Elbows level with shoulders',
          cueLow: 'Drive BOTH elbows UP to shoulder height',
          cueHigh: 'Bring BOTH elbows DOWN to shoulder height' },
        { id: 'elbow_angle', measure: 'elbowAngle', min: 65, max: 110, status: 'confirmed',
          label: 'Elbows bent',
          cueLow: 'Bend your elbows more',
          cueHigh: 'Open your elbows slightly' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 4, status: 'confirmed', sideAware: true,
          label: 'Left and right even',
          cueHigh: 'Raise your {side} elbow to match' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'confirmed', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
      ],
    },

    {
      id: 'back_lat_spread',
      label: 'Back Lat Spread',
      facing: 'BACK',
      order: 6,
      lower: 'LEGS — feet in line, up to 15 cm apart, knees straight. Show the OPPOSITE calf to the back double biceps.',
      cues: ['Back to the camera', 'Hands on your waist, elbows WIDE', 'Show the OPPOSITE calf from your back double'],
      gates: [
        { id: 'back_facing', measure: 'facingIdx', min: 0.60, max: 1.20, status: 'estimated',
          label: 'Back square to the judges',
          cueLow: 'Turn your back fully to the camera',
          cueHigh: 'Turn your back fully to the camera' },
        { id: 'elbow_below', measure: 'elbowAbove', min: -1.0, max: -0.25, status: 'estimated',
          label: 'Elbows down at the waist',
          cueHigh: 'Hands ON your waist — elbows down' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 6, status: 'estimated', sideAware: true,
          label: 'Left and right even',
          cueHigh: 'Match your {side} elbow to the other side' },
        { id: 'manual_trunks', measure: 'manual', status: 'manual',
          label: 'Trunks NOT pulled up (forbidden)' },
      ],
    },

    {
      id: 'abs_thigh',
      label: 'Abdominals & Thighs',
      facing: 'FRONT',
      order: 7,
      lower: 'LEGS — bent and split is CORRECT here. Front leg planted, quad flexed, and blow ALL your air out.',
      cues: ['Hands behind your head', 'Drive BOTH elbows UP toward your EARS, slightly forward', 'Blow ALL your air out'],
      // ⛔ 2026-10-23 — THIS POSE'S LANDMARKS ARE UNRELIABLE, NOT THE ATHLETE'S BODY.
      // Kevin's run returned elbowAbove = -0.524 (elbows half a torso BELOW the
      // shoulders, on a pose where they must be above) AND elbowAsym = 48.3 deg.
      // A human cannot hold 48 deg of elbow asymmetry. Hands clasped behind the
      // head occlude the wrist/elbow landmarks and the model guesses.
      // ⇒ elbow_high and symmetry are ADVISORY: still reported, never blocking,
      //   until this pose gets a measurement that survives occlusion.
      //
      // ⭐ 2026-10-30 — PARTIALLY REVERSED. Kevin: *"Abs and legs locks too fast,
      // didn't wait for elbows to be pointed at camera."* HE WAS RIGHT.
      // With every gate advisory the pose locked on FRAMING ALONE (legVis 0.84,
      // framing true ⇒ lock), so it fired with his arms not even behind his head.
      // The exposure on 10-30: elbow_angle 155.95 against a [40,62] band — 156 deg
      // is nearly STRAIGHT ARMS, i.e. a coherent reading of a real, wrong position,
      // NOT the model inventing values. symmetry also fell to 11.61 deg from the
      // impossible 48.3 of 10-23.
      // ⇒ elbow_high and elbow_angle are now BLOCKING. They describe arm position
      //   geometrically and a pose that will not lock when you are not in it is
      //   CORRECT behaviour. symmetry STAYS advisory — 11.6 deg is still ~3x the
      //   band and that is the measure most exposed to the occlusion problem.
      gates: [
        { id: 'elbow_high', measure: 'elbowAbove', min: 0.45, max: 1.2, status: 'estimated',
          label: 'Elbows driven high',
          cueLow: 'ELBOWS UP — drive them toward your EARS, not out to the sides' },
        { id: 'elbow_angle', measure: 'elbowAngle', min: 40, max: 62, status: 'estimated',
          label: 'Hands behind the head',
          cueLow: 'Bring your hands closer behind your head',
          cueHigh: 'Open your hands out from behind your head' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 4, status: 'estimated', sideAware: true, advisory: true,
          label: 'Left and right even',
          cueHigh: 'Raise your {side} elbow to match' },
      ],
    },

    // ── v1.7 ADDITIONS ───────────────────────────────────────────────────
    // Most Muscular is a FREE pose in the rulebook ("favourite most-muscular
    // pose, when requested") so it can NEVER be auto-detected — elbowAbove puts
    // it entirely inside the front-lat-spread band. The app DECLARES it, which
    // is why the athlete is told the variant to hit.
    {
      id: 'most_muscular',
      label: 'Most Muscular (hands clasped)',
      facing: 'FRONT',
      order: 8,
      lower: 'LEGS — feet planted, quads LOCKED. Do not let this turn into a squat.',
      cues: [
        'Hands CLASPED in front of your lower chest',
        'Drive both elbows OUT and slightly DOWN',
        'Push your chest TOWARD the camera',
      ],
      gates: [
        // Band from 6 placed stage athletes, two independent measurement
        // methods agreeing within 0.03 torso-lengths:
        //   Abarca (50+ HW) / Cooley (35+ SHW) / Taylor (50+ LW)
        //   Pearson / Garcia / Clarida (2026 Mr Olympia 212)
        { id: 'elbow_below', measure: 'elbowAbove', min: -0.61, max: -0.39, status: 'confirmed',
          label: 'Elbows below the shoulder line',
          cueLow: 'Elbows too LOW — drive them UP toward shoulder height',
          cueHigh: 'Elbows too HIGH — drive them DOWN and OUT' },
        { id: 'elbow_angle', measure: 'elbowAngle', min: 69, max: 101, status: 'confirmed',
          label: 'Elbows bent',
          cueLow: 'Bend your elbows more — bring the clasp closer in',
          cueHigh: 'Open the elbows out a little' },
        { id: 'symmetry', measure: 'elbowAsym', min: 0, max: 10, status: 'confirmed', sideAware: true,
          label: 'Left and right even',
          cueHigh: 'Match your {side} elbow to the other side' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'confirmed', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
        { id: 'manual_clasp', measure: 'manual', status: 'manual',
          label: 'Hands actually clasped, chest pushed forward (your eyes)' },
      ],
    },

    // Quarter turns are RELAXED symmetry-round poses, not mandatories.
    // Only the side-on gate is verified (side poses read spanTorso <=0.50 vs
    // >=0.90 front/back). Everything else here is ESTIMATED — session 1 tunes it.
    // NOTE: the app says which turn to make, so left vs right never has to be
    // inferred from landmarks.
    {
      id: 'quarter_turn_right',
      label: 'Quarter Turn — Right',
      facing: 'SIDE',
      order: 9,
      lower: 'LEGS — tall and standing, BOTH quads flexed. A quarter turn is scored, not a rest.',
      cues: ['Stand TALL and relaxed', 'Turn so your RIGHT side faces the camera', 'Arms hang, no flexing'],
      gates: [
        { id: 'side_on', measure: 'spanTorso', min: 0.0, max: 0.3, status: 'confirmed',
          label: 'Turned side-on',
          cueHigh: 'Turn further — you are still too square to the camera' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'estimated', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
        { id: 'manual_posture', measure: 'manual', status: 'manual',
          label: 'Tall, relaxed, standing leg set (your eyes)' },
      ],
    },
    {
      id: 'quarter_turn_left',
      label: 'Quarter Turn — Left',
      facing: 'SIDE',
      order: 10,
      lower: 'LEGS — tall and standing, BOTH quads flexed. A quarter turn is scored, not a rest.',
      cues: ['Stand TALL and relaxed', 'Turn so your LEFT side faces the camera', 'Arms hang, no flexing'],
      gates: [
        { id: 'side_on', measure: 'spanTorso', min: 0.0, max: 0.3, status: 'confirmed',
          label: 'Turned side-on',
          cueHigh: 'Turn further — you are still too square to the camera' },
        { id: 'shoulder_level', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'estimated', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
        { id: 'manual_posture', measure: 'manual', status: 'manual',
          label: 'Tall, relaxed, standing leg set (your eyes)' },
      ],
    },
    {
      id: 'front_relaxed',
      label: 'Front Relaxed',
      facing: 'FRONT',
      order: 10,
      lower: 'LEGS — straight legs, quads LOCKED. Soft knees shorten the leg line and flatten the quad sweep. Calf shows at the ANKLE, not the knee.',
      cues: [
        'Feet slightly apart, weight even',
        'Arms HANG — slightly away from the body, not flexed',
        'Lats spread wide · quads locked · abs in',
        'This is scored. It is NOT a rest position.',
      ],
      gates: [
        { id: 'relaxed_arms_front', measure: 'elbowAngle', min: 150, max: 180, status: 'estimated',
          advisory: true,
          label: 'Arms hanging, not flexed (advisory)',
          cueLow: 'Straighten your arms — this is the RELAXED pose',
          cueHigh: 'Straighten your arms — this is the RELAXED pose' },
        // ⭐⭐⭐ v1.8.15 — WAS spanTorso 0.50-0.66, WHICH COULD NEVER WORK.
        // spanTorso = shoulderSpan / torso. It encodes SQUARE-vs-SIDE and carries
        // ZERO front-vs-back information — its own provenance note in the 11-13
        // diagnosis says exactly that ("stop asking it the wrong question").
        // Measured on Kevin's 2026-11-13 stills, front_relaxed read 0.758 against
        // a 0.50-0.66 band: it FAILED every single time, square-on or not. v1.8.14
        // moved the three BACK gates to facingIdx and left this one behind, so
        // Front Relaxed was the last pose still holding an unpassable gate.
        // Kevin, 2026-12-11: "I rotated left and right to show reduced shoulder
        // width and it still did not like it." Exactly right — rotating to spread
        // the lats NARROWS spanTorso, so his correct adjustment moved the number
        // the wrong way. An instrument fault reported as a posing fault.
        //
        // NOW: facingLatched, the SIGNED span (front reads NEGATIVE), with the
        // latched sign so a lat-spread twist cannot collapse it. See app.js
        // latchFacing() for why the magnitude is floored rather than graded.
        // Band is the mirror of back_facing (0.60..1.20 / +0.190..+0.199) scaled
        // to the observed FRONT magnitude range (-0.1438..-0.1961 => -0.43..-1.24
        // at the same torsos). min -1.25 / max -0.40 covers it with margin.
        // ⚠️ ADVISORY on purpose: this band is DERIVED, not yet measured on his
        // own front stills post-fix. Per the gate-integrity rule a derived band
        // reports and speaks but does not hold him hostage. Promote to blocking
        // once the export confirms his front reads land inside it.
        { id: 'front_facing', measure: 'facingLatched', min: -1.25, max: -0.40, status: 'estimated',
          advisory: true,
          label: 'Square to the judges (advisory)',
          cueLow: 'Turn to face the camera square-on',
          cueHigh: 'Turn to face the camera square-on' },
        { id: 'shoulder_level_fr', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'estimated', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
        { id: 'manual_front_relaxed', measure: 'manual', status: 'manual',
          label: 'Lats spread, quads LOCKED, abs in — arms hanging (your eyes)' },
      ],
    },
    {
      id: 'back_relaxed',
      label: 'Back Relaxed',
      facing: 'BACK',
      order: 11,
      lower: 'LEGS — feet in line, knees STRAIGHT, quads locked. Arms hang; do not flare.',
      cues: [
        'Back to the judges, arms hanging slightly away',
        'Lats spread as wide as you can',
        'Calves flexed · glutes and hams tight',
      ],
      gates: [
        { id: 'relaxed_arms_back', measure: 'elbowAngle', min: 150, max: 180, status: 'estimated',
          advisory: true,
          label: 'Arms hanging, not flexed (advisory)',
          cueLow: 'Straighten your arms — this is the RELAXED pose',
          cueHigh: 'Straighten your arms — this is the RELAXED pose' },
        { id: 'back_facing', measure: 'facingIdx', min: 0.60, max: 1.20, status: 'estimated',
          label: 'Back square to the judges',
          cueLow: 'Turn your back fully to the camera',
          cueHigh: 'Turn your back fully to the camera' },
        { id: 'shoulder_level_br', measure: 'shoulderTiltPerp', min: -3, max: 3, status: 'estimated', sideAware: true, advisory: true,
          label: 'Shoulders level',
          cueLow: 'Drop your {side} shoulder — bring it DOWN level with the other',
          cueHigh: 'Drop your {side} shoulder — bring it DOWN level with the other' },
        { id: 'manual_back_relaxed', measure: 'manual', status: 'manual',
          label: 'Lats wide, calves FLEXED, glutes tight (your eyes)' },
      ],
    },
  ],
};

/* ══ SESSION MODES ══════════════════════════════════════════════════════════
 * Kevin, 2026-10-23: "I like the drop down with the 3 options mandies, Quarters
 * only, Full Check ins."
 *
 * QUARTERS exists separately because it is his weakest area and he should be
 * able to drill it without sitting through eight mandatories first.
 * Vacuums are deliberately NOT here yet — he is deferring which check-in poses
 * belong in the suite until real posers have tested the app.
 */
const MODES = {
  mandies: {
    label: 'MANDIES',
    poses: ['front_double_biceps', 'front_lat_spread', 'side_chest', 'side_triceps',
            'back_double_biceps', 'back_lat_spread', 'abs_thigh', 'most_muscular'],
  },
  quarters: {
    label: 'QUARTERS ONLY',
    poses: ['front_relaxed', 'quarter_turn_right', 'back_relaxed', 'quarter_turn_left'],
  },
  full: {
    label: 'FULL CHECK-IN',
    poses: ['front_double_biceps', 'front_lat_spread', 'side_chest', 'side_triceps',
            'back_double_biceps', 'back_lat_spread', 'abs_thigh', 'most_muscular',
            'front_relaxed', 'quarter_turn_right', 'back_relaxed', 'quarter_turn_left'],
  },
};

/* Which landmark angular convention the score compares against.
 * 'high' = bigger number is better; 'target' = a band; used only for display. */
const STATUS_LABEL = {
  confirmed: 'calibrated on stage frames',
  estimated: 'ESTIMATED — session 1 recalibrates this',
  manual: 'your eyes — landmarks cannot measure it',
};

/* Expose MODES on window so app.js (a module) and any harness can read it
 * unambiguously. A top-level `const` in a classic script is a global lexical
 * binding, which modules CAN see — but only via the bare name, which is exactly
 * the kind of thing that silently breaks. Be explicit. */
window.MODES = MODES;
window.GATES = GATES;
