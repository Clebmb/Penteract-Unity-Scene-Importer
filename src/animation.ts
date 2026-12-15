/**
 * Penteract Unity Scene Importer — the animation cases, translated into a Penteract motion.
 *
 * A Unity clip is a bag of curves on named properties. Penteract plays a moving platform, a rotating part and a toggled
 * object, so those three shapes are translated:
 *
 * * a move is one, two or three axes of one `m_LocalPosition` on one target, each one straight ramp;
 * * a rotate is one Euler axis, or the four channels of `m_LocalRotation` (a quaternion curve) on one target, each
 *   one straight ramp; the two ends are turned into one axis and angle, so a quaternion clip becomes the same kind of
 *   motion an Euler clip does;
 * * a toggle is one `m_IsActive` or `m_Enabled` flag.
 *
 * Anything else — two different properties, a curve that is not one straight ramp, a scale, an unknown property —
 * keeps its curves in the report and is listed by name, because a guess at a blend tree would move a wall through the
 * floor and nobody could tell why.
 *
 * A motion keeps its ends as well as its axis and distance, so `sampleMotion` gives the pose at any time: the same
 * length rule the report states (the clip's own length, or the last keyframe when the length is zero) and a straight
 * interpolation between the two ends.
 */
import type { SceneMotion } from "./scene";

/** One curve as the clip stores it: its property, its target path and its keyframes. */
export interface ClipCurve {
  /** The Unity property, such as `m_LocalPosition.x`, `localEulerAnglesRaw.y`, `m_LocalRotation.w` or `m_IsActive`. */
  readonly property: string;
  /** The transform path inside the clip's own object, `""` for the object itself. */
  readonly path: string;
  readonly times: readonly number[];
  readonly values: readonly number[];
}

export interface MotionRead {
  readonly motion: SceneMotion | null;
  /** One sentence, always filled: what was translated, or why nothing was. */
  readonly note: string;
}

/** The pose a motion gives at one time: a translation and a rotation from the object's rest pose. */
export interface MotionPose {
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
}

type CurveKind = "position" | "euler" | "quaternion" | "scale" | "active" | "other";

const AXES: Readonly<Record<string, number>> = Object.freeze({ x: 0, y: 1, z: 2 });

function shapeOf(property: string): { kind: CurveKind; axis: number } {
  if (property === "m_IsActive" || property === "m_Enabled") return { kind: "active", axis: 0 };
  const last = (property.split(".").pop() ?? "").toLowerCase();
  const isRotation = /rotation/i.test(property) && !/eulerangles/i.test(property);
  if (isRotation && (last === "x" || last === "y" || last === "z" || last === "w"))
    return { kind: "quaternion", axis: last === "w" ? 3 : AXES[last]! };
  if (/localeulerangles|eulerangles/i.test(property) || (/rotation/i.test(property) && AXES[last] !== undefined))
    return { kind: AXES[last] === undefined ? "other" : "euler", axis: AXES[last] ?? 0 };
  if (/localposition|position/i.test(property)) return AXES[last] === undefined ? { kind: "other", axis: 0 } : { kind: "position", axis: AXES[last]! };
  if (/localscale|scale/i.test(property)) return { kind: "scale", axis: AXES[last] ?? 0 };
  return { kind: "other", axis: 0 };
}

const round = (value: number, places = 3): number => Math.round(value * 10 ** places) / 10 ** places;

/** True when the curve is one straight ramp: every keyframe lies on the line from the first to the last. */
function isRamp(times: readonly number[], values: readonly number[]): boolean {
  if (times.length < 2 || times.length !== values.length) return false;
  const first = values[0]!;
  const last = values[values.length - 1]!;
  const span = times[times.length - 1]! - times[0]!;
  if (span <= 0) return false;
  for (let index = 1; index < values.length - 1; index += 1) {
    const expected = first + ((last - first) * (times[index]! - times[0]!)) / span;
    if (Math.abs(values[index]! - expected) > 0.02 * Math.max(1, Math.abs(last - first))) return false;
  }
  return true;
}

function isMoving(curve: ClipCurve): boolean {
  const first = curve.values[0];
  const last = curve.values[curve.values.length - 1];
  return curve.values.length >= 2 && first !== undefined && last !== undefined && Math.abs(last - first) > 1e-6;
}

const listProperties = (curves: readonly ClipCurve[]): string =>
  curves
    .slice(0, 3)
    .map((curve) => curve.property)
    .join(", ") + (curves.length > 3 ? ", …" : "");

/* -------------------------------------------------------------------------------------------------------------- */
/* Quaternion arithmetic                                                                                           */
/* -------------------------------------------------------------------------------------------------------------- */

type Quat = [number, number, number, number];

function quatNormalize(q: Quat): Quat {
  const length = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

function quatMultiply(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** Unity's `Quaternion.Euler(x, y, z)` in degrees: Z first, then X, then Y, so the product is qy · qx · qz. */
function quatFromEuler(x: number, y: number, z: number): Quat {
  const half = Math.PI / 360;
  const cx = Math.cos(x * half), sx = Math.sin(x * half);
  const cy = Math.cos(y * half), sy = Math.sin(y * half);
  const cz = Math.cos(z * half), sz = Math.sin(z * half);
  const qx: Quat = [sx, 0, 0, cx];
  const qy: Quat = [0, sy, 0, cy];
  const qz: Quat = [0, 0, sz, cz];
  return quatMultiply(quatMultiply(qy, qx), qz);
}

function quatFromAxisAngle(axis: readonly number[], radians: number): Quat {
  const length = Math.hypot(axis[0] ?? 0, axis[1] ?? 0, axis[2] ?? 0) || 1;
  const s = Math.sin(radians / 2) / length;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(radians / 2)];
}

/** The axis and angle in degrees of a rotation quaternion, as an angle in [0, 360]. */
function quatAxisAngle(q: Quat): { axis: [number, number, number]; degrees: number } | null {
  const n = quatNormalize(q);
  const w = Math.max(-1, Math.min(1, n[3]));
  const degrees = (2 * Math.acos(w) * 180) / Math.PI;
  const s = Math.sqrt(Math.max(0, 1 - w * w));
  if (s < 1e-6) return null;
  return { axis: [n[0] / s, n[1] / s, n[2] / s], degrees };
}

/** Spherical interpolation from one unit quaternion to another; `t` in 0..1. */
function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  let end: Quat = b;
  if (dot < 0) {
    dot = -dot;
    end = [-b[0], -b[1], -b[2], -b[3]];
  }
  if (dot > 0.9995) {
    return quatNormalize([
      a[0] + (end[0] - a[0]) * t,
      a[1] + (end[1] - a[1]) * t,
      a[2] + (end[2] - a[2]) * t,
      a[3] + (end[3] - a[3]) * t,
    ]);
  }
  const theta = Math.acos(Math.min(1, dot));
  const sin = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sin;
  const wb = Math.sin(t * theta) / sin;
  return [
    a[0] * wa + end[0] * wb,
    a[1] * wa + end[1] * wb,
    a[2] * wa + end[2] * wb,
    a[3] * wa + end[3] * wb,
  ];
}

/* -------------------------------------------------------------------------------------------------------------- */
/* One clip's curves                                                                                               */
/* -------------------------------------------------------------------------------------------------------------- */

/**
 * Translate one clip's curves.
 *
 * The returned note always says which case applied, so a listed clip says why it is only listed.
 */
export function describeMotion(curves: readonly ClipCurve[], length: number): MotionRead {
  if (curves.length === 0) return { motion: null, note: "This clip has no curve this importer reads." };
  const moving = curves.filter(isMoving);
  if (moving.length === 0) return { motion: null, note: "Every curve in this clip keeps its first value, so it moves nothing." };

  const shapes = moving.map((curve) => ({ curve, shape: shapeOf(curve.property) }));
  const kinds = new Set(shapes.map((entry) => entry.shape.kind));
  const paths = new Set(moving.map((curve) => curve.path));
  const span = (curve: ClipCurve): number => curve.times[curve.times.length - 1]! - curve.times[0]!;
  const secondsFor = (curve: ClipCurve): number => (length > 0 ? length : Math.max(0, span(curve)));
  const target = moving[0]!.path || "(the clip's own object)";

  // More than one moving curve is only translated when they are the channels of one property on one target: the axes
  // of a position, the axes of an Euler rotation, or the four components of a quaternion rotation.
  if (moving.length > 1) {
    const single = kinds.size === 1 ? [...kinds][0]! : null;
    const allowed = single === "position" || single === "euler" || single === "quaternion";
    if (!allowed || paths.size !== 1) {
      return {
        motion: null,
        note: `This clip animates ${moving.length} properties (${listProperties(moving)}); only one property — one position, one rotation or one flag — becomes a Penteract motion.`,
      };
    }
    if (shapes.some((entry) => !isRamp(entry.curve.times, entry.curve.values)))
      return {
        motion: null,
        note: `This clip animates ${listProperties(moving)} on keyframes that are not one straight ramp, so it is listed rather than guessed.`,
      };
    const firstTimes = shapes.map((entry) => entry.curve.times[0]!);
    const lastTimes = shapes.map((entry) => entry.curve.times[entry.curve.times.length - 1]!);
    if (Math.max(...firstTimes) - Math.min(...firstTimes) > 0.01 || Math.max(...lastTimes) - Math.min(...lastTimes) > 0.01)
      return {
        motion: null,
        note: `This clip's channels end at different times, so it is listed rather than guessed.`,
      };
    const seconds = secondsFor(moving[0]!);

    if (single === "position") {
      const axes = shapes.map((entry) => entry.shape.axis);
      if (new Set(axes).size !== axes.length) return { motion: null, note: `This clip animates one position axis twice, so it is listed rather than guessed.` };
      const start: [number, number, number] = [0, 0, 0];
      const end: [number, number, number] = [0, 0, 0];
      for (const entry of shapes) {
        start[entry.shape.axis] = entry.curve.values[0]!;
        end[entry.shape.axis] = entry.curve.values[entry.curve.values.length - 1]!;
      }
      const delta: [number, number, number] = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
      const distance = Math.hypot(delta[0], delta[1], delta[2]);
      const axis: [number, number, number] = [delta[0] / distance, delta[1] / distance, delta[2] / distance];
      return {
        motion: { kind: "move", targetPath: target, axis, degrees: 0, distance, seconds, start, end },
        note: `Translated as a moving platform: “${target}” travels ${round(distance)} units along ${round(axis[0])}, ${round(axis[1])}, ${round(axis[2])} in ${round(seconds)} seconds.`,
      };
    }

    // Rotation: build the start and end orientation from every channel on the target, then keep the change.
    const valueAt = (kind: CurveKind, axis: number, at: "first" | "last"): number => {
      const curve = curves.find((entry) => entry.path === moving[0]!.path && shapeOf(entry.property).kind === kind && shapeOf(entry.property).axis === axis);
      if (!curve || !curve.values.length) return kind === "quaternion" && axis === 3 ? 1 : 0;
      return at === "first" ? curve.values[0]! : curve.values[curve.values.length - 1]!;
    };
    const readQuat = (at: "first" | "last"): Quat =>
      single === "quaternion"
        ? quatNormalize([valueAt("quaternion", 0, at), valueAt("quaternion", 1, at), valueAt("quaternion", 2, at), valueAt("quaternion", 3, at)])
        : quatNormalize(quatFromEuler(valueAt("euler", 0, at), valueAt("euler", 1, at), valueAt("euler", 2, at)));
    const from = readQuat("first");
    const to = readQuat("last");
    const turn = quatNormalize(quatMultiply(to, quatConjugate(from)));
    const read = quatAxisAngle(turn);
    if (!read)
      return { motion: null, note: `This clip's rotation starts and ends at the same orientation, so it turns nothing.` };
    return {
      motion: {
        kind: "rotate",
        targetPath: target,
        axis: read.axis,
        degrees: read.degrees,
        distance: 0,
        seconds,
        turn,
      },
      note: `Translated as a rotating part: “${target}” turns ${round(read.degrees)} degrees about ${round(read.axis[0])}, ${round(read.axis[1])}, ${round(read.axis[2])} in ${round(seconds)} seconds.`,
    };
  }

  // One moving curve: the original single-axis cases.
  const curve = moving[0]!;
  const shape = shapeOf(curve.property);
  if (shape.kind === "other")
    return { motion: null, note: `This clip animates “${curve.property}”, which this importer does not translate.` };
  if (!isRamp(curve.times, curve.values))
    return {
      motion: null,
      note: `This clip animates “${curve.property}” on ${curve.times.length} keyframes that are not one straight ramp, so it is listed rather than guessed.`,
    };
  const seconds = secondsFor(curve);
  const first = curve.values[0]!;
  const last = curve.values[curve.values.length - 1]!;

  if (shape.kind === "active") {
    return {
      motion: { kind: "toggle", targetPath: target, axis: [0, 1, 0], degrees: 0, distance: 0, seconds },
      note: `Translated as a toggled object: “${target}” turns ${last > first ? "on" : "off"} over ${round(seconds)} seconds.`,
    };
  }
  if (shape.kind === "position") {
    const axis: [number, number, number] = [0, 0, 0];
    axis[shape.axis] = Math.sign(last - first);
    const start: [number, number, number] = [0, 0, 0];
    const end: [number, number, number] = [0, 0, 0];
    start[shape.axis] = first;
    end[shape.axis] = last;
    return {
      motion: { kind: "move", targetPath: target, axis, degrees: 0, distance: Math.abs(last - first), seconds, start, end },
      note: `Translated as a moving platform: “${target}” travels ${round(Math.abs(last - first))} units along ${"xyz"[shape.axis]} in ${round(seconds)} seconds.`,
    };
  }
  if (shape.kind === "euler") {
    const axis: [number, number, number] = [0, 0, 0];
    axis[shape.axis] = 1;
    return {
      motion: { kind: "rotate", targetPath: target, axis, degrees: Math.abs(last - first), distance: 0, seconds },
      note: `Translated as a rotating part: “${target}” turns ${round(Math.abs(last - first))} degrees about ${"xyz"[shape.axis]} in ${round(seconds)} seconds.`,
    };
  }
  if (shape.kind === "quaternion")
    return {
      motion: null,
      note: `This clip animates only “${curve.property}”; one component of a quaternion is not a rotation, so it is listed rather than guessed.`,
    };
  return {
    motion: null,
    note: `This clip scales “${target}”, and a scale animation is listed rather than translated.`,
  };
}

/**
 * The pose a motion reaches at `atSeconds`.
 *
 * A move interpolates the translation straight from its start to its end; a rotate interpolates the rotation by the
 * shortest path between its two ends (a single axis turns about that axis, a quaternion clip slerps between the two
 * orientations); a toggle keeps the rest pose. Time is clamped to the motion's own length, so a sampler that runs past
 * the end holds the final pose instead of jumping back.
 */
export function sampleMotion(motion: SceneMotion, atSeconds: number): MotionPose {
  const length = motion.seconds > 0 ? motion.seconds : 1;
  const t = Math.max(0, Math.min(1, atSeconds / length));
  if (motion.kind === "move") {
    const start = motion.start ?? [0, 0, 0];
    const end = motion.end ?? [start[0] + motion.axis[0] * motion.distance, start[1] + motion.axis[1] * motion.distance, start[2] + motion.axis[2] * motion.distance];
    return {
      position: [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t, start[2] + (end[2] - start[2]) * t],
      rotation: [0, 0, 0, 1],
    };
  }
  if (motion.kind === "rotate") {
    const turn: Quat = motion.turn ? [motion.turn[0], motion.turn[1], motion.turn[2], motion.turn[3]] : quatFromAxisAngle(motion.axis, (motion.degrees * Math.PI) / 180);
    return { position: [0, 0, 0], rotation: quatSlerp([0, 0, 0, 1], turn, t) };
  }
  return { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
}

/** The curves of a Unity `AnimationClip` object, from the bindings this importer reads. */
export function curvesFromClipObject(clip: {
  readonly editorCurves?: readonly { property: string; path: string; times: readonly number[]; values: readonly number[] }[];
  readonly eulerCurves?: readonly { axis: number; path: string; times: readonly number[]; values: readonly number[] }[];
  readonly positionCurves?: readonly { axis: number; path: string; times: readonly number[]; values: readonly number[] }[];
}): ClipCurve[] {
  const curves: ClipCurve[] = [];
  for (const curve of clip.editorCurves ?? []) curves.push({ property: curve.property, path: curve.path, times: curve.times, values: curve.values });
  for (const curve of clip.eulerCurves ?? [])
    curves.push({ property: `localEulerAnglesRaw.${"xyz"[curve.axis]}`, path: curve.path, times: curve.times, values: curve.values });
  for (const curve of clip.positionCurves ?? [])
    curves.push({ property: `m_LocalPosition.${"xyz"[curve.axis]}`, path: curve.path, times: curve.times, values: curve.values });
  return curves;
}
