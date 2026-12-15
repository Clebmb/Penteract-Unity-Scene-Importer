/**
 * Penteract Unity Scene Importer — the scene model.
 *
 * One shape stands between the two sources and the import: a Unity project's scene YAML and a built bundle both fill
 * the same model, so everything after this point (geometry, materials, colliders, lights, audio, the report) is written
 * once.
 *
 * The model keeps Unity's names and Unity's numbers. A transform is a position, a rotation and a scale in Unity
 * units; a world matrix is the product of the chain above it, computed the same way Unity does. Nothing is rescaled
 * here: the one rule, 1 Unity unit = 1 Penteract unit, is applied where the world is written.
 */

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];
export type Mat4 = readonly number[];

export interface SceneTransform {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

export const IDENTITY: SceneTransform = Object.freeze({
  position: [0, 0, 0] as Vec3,
  rotation: [0, 0, 0, 1] as Quat,
  scale: [1, 1, 1] as Vec3,
});

/** Unity's column-major 4×4 from a position, a rotation and a scale: `T * R * S`. */
export function matrixFromTransform(transform: SceneTransform): Mat4 {
  const [x, y, z, w] = transform.rotation;
  const [sx, sy, sz] = transform.scale;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * sx,
    2 * (xy + wz) * sx,
    2 * (xz - wy) * sx,
    0,
    2 * (xy - wz) * sy,
    (1 - 2 * (xx + zz)) * sy,
    2 * (yz + wx) * sy,
    0,
    2 * (xz + wy) * sz,
    2 * (yz - wx) * sz,
    (1 - 2 * (xx + yy)) * sz,
    0,
    transform.position[0],
    transform.position[1],
    transform.position[2],
    1,
  ];
}

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let index = 0; index < 4; index += 1) sum += a[index * 4 + row] * b[column * 4 + index];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

export function transformPoint(matrix: Mat4, point: Vec3): Vec3 {
  const [x, y, z] = point;
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
  ];
}

/** A normal ignores translation and is divided by the scale on each axis, so a squashed object's normal stays square. */
export function transformNormal(matrix: Mat4, normal: Vec3): Vec3 {
  const x = matrix[0] * normal[0] + matrix[4] * normal[1] + matrix[8] * normal[2];
  const y = matrix[1] * normal[0] + matrix[5] * normal[1] + matrix[9] * normal[2];
  const z = matrix[2] * normal[0] + matrix[6] * normal[1] + matrix[10] * normal[2];
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

export function quatFromEuler(euler: Vec3): Quat {
  // Unity's Euler order is Z, then X, then Y over the full turn.
  const [x, y, z] = euler.map((value) => (value * Math.PI) / 360) as [number, number, number];
  const cx = Math.cos(x);
  const cy = Math.cos(y);
  const cz = Math.cos(z);
  const sx = Math.sin(x);
  const sy = Math.sin(y);
  const sz = Math.sin(z);
  return [sx * cy * cz + cx * sy * sz, cx * sy * cz - sx * cy * sz, cx * cy * sz - sx * sy * cz, cx * cy * cz + sx * sy * sz];
}

export interface SceneObject {
  /** Unity's file id, or a synthetic one for a project scene, which stays stable inside one import. */
  readonly id: number;
  readonly name: string;
  /** The full path, from the scene root: `Environment/Bridge/Plank.001`. This is what a report and a missing list use. */
  readonly path: string;
  readonly parent: number | null;
  readonly children: readonly number[];
  readonly transform: SceneTransform;
  /** The world matrix, computed once from the chain above this object. */
  readonly world: Mat4;
  readonly active: boolean;
  readonly layer: number;
  readonly tag: string;
  readonly isStatic: boolean;
  /** Which Unity component classes are attached, by name, in Unity's own order. */
  readonly components: readonly string[];
}

export interface SceneMeshInstance {
  /** The object that carries the renderer. */
  readonly object: number;
  readonly objectPath: string;
  /** The mesh's key in the scene's mesh table. */
  readonly mesh: string;
  /** The mesh's own name, for a report. */
  readonly meshName: string;
  /** One material key per submesh slot, in slot order; an empty string when the slot has no material. */
  readonly materials: readonly string[];
  readonly castShadows: boolean;
  readonly receiveShadows: boolean;
  readonly enabled: boolean;
}

/**
 * One skinned mesh: a renderer whose vertices carry bone indices and weights, and the bones they name.
 *
 * A skin is what lets an avatar bend. The bind poses come from the mesh, and each is already the inverse of that bone's
 * world matrix at the moment the skin was bound, which is exactly what a GLB's `inverseBindMatrices` holds.
 */
export interface SceneSkin {
  /** The object that carries the SkinnedMeshRenderer. */
  readonly object: number;
  readonly objectPath: string;
  readonly mesh: string;
  /** The bone objects, in the mesh's own order, so a bind pose lines up with its bone. */
  readonly bones: readonly number[];
  readonly rootBone: number | null;
  /** 16 numbers per bone, row-major, from the mesh's own bind poses; empty when the mesh had none. */
  readonly bindPoses: readonly number[];
}

export type ColliderKind = "box" | "sphere" | "capsule" | "mesh" | "terrain";

export interface SceneCollider {
  readonly kind: ColliderKind;
  readonly object: number;
  readonly objectPath: string;
  readonly center: Vec3;
  readonly size: Vec3;
  readonly radius: number;
  readonly height: number;
  readonly direction: number;
  /** The mesh a mesh collider uses, as a key in the mesh table. */
  readonly mesh: string | null;
  readonly convex: boolean;
  readonly enabled: boolean;
}

export type LightKind = "directional" | "point" | "spot" | "area" | "unknown";

export interface SceneLight {
  readonly kind: LightKind;
  readonly object: number;
  readonly objectPath: string;
  readonly color: Vec3;
  readonly intensity: number;
  readonly range: number;
  readonly spotAngle: number;
  readonly innerSpotAngle: number;
  readonly shadows: string;
  readonly worldPosition: Vec3;
  readonly worldForward: Vec3;
}

export interface SceneAudioSource {
  readonly object: number;
  readonly objectPath: string;
  readonly clip: string;
  readonly volume: number;
  readonly pitch: number;
  readonly loop: boolean;
  readonly playOnAwake: boolean;
  readonly minDistance: number;
  readonly maxDistance: number;
  readonly spatial: boolean;
  readonly worldPosition: Vec3;
  /** The clip's samples as a WAV, when this build decoded them; null when the clip is only named. */
  readonly clipWav: Uint8Array | null;
  readonly clipSeconds: number;
  /** The clip's own format, in this importer's words: `PCM 16-bit`, `Vorbis`, `not decoded`. */
  readonly clipFormat: string;
}

export interface SceneAnimationClip {
  readonly key: string;
  readonly name: string;
  readonly length: number;
  readonly sampleRate: number;
  readonly curves: number;
  /** A simple case this importer can express in Penteract, or empty when none applies. */
  readonly motion: SceneMotion | null;
  readonly note: string;
  /** True for the clip this import picks to play: the one an Animator names, not merely the first in the file. */
  readonly selected?: boolean;
}

export interface SceneMotion {
  readonly kind: "rotate" | "move" | "toggle";
  readonly targetPath: string;
  readonly axis: Vec3;
  readonly degrees: number;
  readonly distance: number;
  readonly seconds: number;
  /** A move's start and end positions, so a sampler can interpolate the real path; absent for older motions. */
  readonly start?: Vec3;
  readonly end?: Vec3;
  /** A rotate's total turn as a quaternion (x, y, z, w), when it came from a quaternion or multi-axis clip. */
  readonly turn?: readonly [number, number, number, number];
}

export interface SceneAnimator {
  readonly object: number;
  readonly objectPath: string;
  readonly controller: string;
  readonly clips: readonly string[];
  readonly parameters: readonly string[];
}

/**
 * A RectTransform's own layout numbers, in Unity's UI units (x right, y up).
 *
 * `anchoredPosition` and `sizeDelta` are the fields Unity stores; `offsetMin` and `offsetMax` are their other
 * expression: lower-left relative to the lower-left anchor and upper-right relative to the upper-right anchor. A
 * source that carries either pair is solved the same way.
 */
export interface SceneUiRect {
  readonly anchorMin: readonly [number, number];
  readonly anchorMax: readonly [number, number];
  readonly pivot: readonly [number, number];
  readonly anchoredPosition?: readonly [number, number];
  readonly sizeDelta?: readonly [number, number];
  readonly offsetMin?: readonly [number, number];
  readonly offsetMax?: readonly [number, number];
  /** Local rotation around the Z axis, in degrees. */
  readonly rotation?: number;
  /** Local scale on X and Y. */
  readonly scale?: readonly [number, number];
}

export interface SceneUiPadding {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * One of the three Unity layout groups this importer solves: children in hierarchy order, with Unity's spacing and
 * alignment. A layout group that is not one of these is listed by name, never guessed.
 */
export interface SceneUiLayoutGroup {
  readonly kind: "horizontal" | "vertical" | "grid";
  readonly padding: SceneUiPadding;
  /** Unity's TextAnchor: 0 upper-left, 1 upper-centre, 2 upper-right, 3 middle-left … 8 lower-right. */
  readonly alignment: number;
  /** Primary spacing for a horizontal or vertical group; [x, y] for a grid. */
  readonly spacing: number | readonly [number, number];
  /** Horizontal or vertical only: whether the group sets each child's width and height from preferred size. */
  readonly childControl?: readonly [boolean, boolean];
  readonly childForceExpand?: readonly [boolean, boolean];
  readonly reverseArrangement?: boolean;
  /** Grid only: cell size, start corner (0..3), start axis (0 horizontal, 1 vertical), constraint (0 flexible, 1 fixed columns, 2 fixed rows) and its count. */
  readonly cellSize?: readonly [number, number];
  readonly startCorner?: number;
  readonly startAxis?: number;
  readonly constraint?: number;
  readonly constraintCount?: number;
}

export interface SceneUiElement {
  readonly kind: "canvas" | "panel" | "image" | "text" | "button";
  readonly object: number;
  readonly objectPath: string;
  readonly text: string;
  readonly size: readonly [number, number];
  readonly position: readonly [number, number];
  readonly texture: string;
  readonly note: string;
  /** The RectTransform's numbers, when the source carried them; the solver places the element with them. */
  readonly rect?: SceneUiRect;
  /** A layout group on this object that places its children. */
  readonly layout?: SceneUiLayoutGroup;
  /** Solved rotation around Z, in degrees, when the solver placed a rect. */
  readonly rotation?: number;
  /** Solved cumulative scale on X and Y, when the solver placed a rect. */
  readonly scale?: readonly [number, number];
}

export interface SceneTexture {
  readonly key: string;
  readonly name: string;
  /** The full original path: the bundle node plus the asset's own name. */
  readonly path: string;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  /**
   * The biggest value an HDR texture held before it was clamped to eight bits. Present only when it held more than 1.0,
   * which is what BC6H lightmaps and emissive masks do. `import.ts` carries it into the material that uses the texture.
   */
  readonly emissionStrength?: number;
}

/** The asset table a scene's object references point into, keyed by a stable string. */
export interface SceneAssets {
  readonly meshes: ReadonlyMap<string, import("./mesh").UnityMesh>;
  readonly materials: ReadonlyMap<string, import("./materials").UnityMaterial>;
  readonly textures: ReadonlyMap<string, SceneTexture>;
  /** Material key → the texture key each map uses, when it has one. */
  readonly materialTextures: ReadonlyMap<string, { albedo: string | null; normal: string | null; emission: string | null }>;
}

export interface UnityScene {
  readonly name: string;
  readonly unityVersion: string;
  /** The source description the report quotes: a bundle node name or a project folder path. */
  readonly source: string;
  readonly objects: readonly SceneObject[];
  readonly instances: readonly SceneMeshInstance[];
  /** Skinned meshes, whose bones and bind poses the GLB writer turns into a `skin`. */
  readonly skins?: readonly SceneSkin[];
  readonly colliders: readonly SceneCollider[];
  readonly lights: readonly SceneLight[];
  readonly audio: readonly SceneAudioSource[];
  readonly clips: readonly SceneAnimationClip[];
  readonly animators: readonly SceneAnimator[];
  readonly ui: readonly SceneUiElement[];
  /** Skybox, ambient, fog, lightmaps and probes, as the scene declares them. */
  readonly environment?: import("./environment").SceneEnvironment;
  readonly assets: SceneAssets;
}

/** One object's full path from the scene root, with Unity's own separator. */
export function pathOf(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** The bounds of every instance, in world units, which is the map a wizard shows before the import starts. */
export function sceneBounds(scene: UnityScene): { min: Vec3; max: Vec3; size: Vec3 } {
  const min: [number, number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max: [number, number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const byId = new Map(scene.objects.map((object) => [object.id, object]));
  for (const instance of scene.instances) {
    const mesh = scene.assets.meshes.get(instance.mesh);
    const object = byId.get(instance.object);
    if (!mesh || !object) continue;
    for (let index = 0; index < mesh.vertexCount; index += 1) {
      const point = transformPoint(object.world, [mesh.positions[index * 3], mesh.positions[index * 3 + 1], mesh.positions[index * 3 + 2]]);
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  return { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** A person is 1.8 Unity units tall (Unity's own default character height is 1.8 to 2.0); the report says so. */
export const PERSON_HEIGHT_UNITS = 1.8;

/** The scale rule this importer applies, in one sentence the wizard prints. */
export function scaleSentence(bounds: { size: Vec3 }): string {
  const round = (value: number): string => `${Math.round(value * 100) / 100}`;
  return `1 Unity unit is 1 Penteract unit: the scene measures ${round(bounds.size[0])} × ${round(bounds.size[1])} × ${round(bounds.size[2])} units, and a ${PERSON_HEIGHT_UNITS}-unit person stands in it at their real height.`;
}
