/**
 * Penteract Unity Scene Importer — a bundle becomes a scene.
 *
 * The order here is the order a scene needs: open the container, read every SerializedFile in it, find the scene file,
 * decode its objects, then follow every reference the objects make — a mesh, a material, a texture in a `.resS`, a
 * script — and put the answer in a table. A reference that cannot be followed is not skipped: it goes into the
 * missing list with its full original path and one sentence, and the report counts it.
 *
 * The one rule that decides every number: 1 Unity unit is 1 Penteract unit. Nothing is rescaled here, so a 1.8-unit
 * person, a 3-unit door and a 900-unit skybox keep their sizes.
 */
import { describeMotion, type ClipCurve } from "./animation";
import {
  lightProbeCount,
  mergeEnvironment,
  readLightmapSettings,
  readReflectionProbe,
  readRenderSettings,
  type SceneEnvironment,
  type SceneReflectionProbe,
} from "./environment";
import { flattenUi, isUiLayoutAuxiliary, layoutGroupKind, textOf, uiRect, zRotationFromQuaternion, type UiDetail } from "./ui";
import { audioCompressionName, readAudioClip, readAudioClipHeader } from "./audio";
import { Cursor, UnityFormatError } from "./binary";
import { buildSceneGlbSteps, type GlbBuild } from "./glb";
import { readKnownObject } from "./layouts";
import { readMesh, type UnityMesh } from "./mesh";
import { readMaterial, type UnityMaterial } from "./materials";
import {
  UNITY_CLASS,
  className as classIdName,
  objectBytes,
  readSerializedFile,
  type SerializedFile,
  type SerializedObject,
} from "./serialized-file";
import {
  IDENTITY,
  matrixFromTransform,
  multiply,
  pathOf,
  quatFromEuler,
  transformPoint,
  type Mat4,
  type SceneAnimationClip,
  type SceneAnimator,
  type SceneAssets,
  type SceneAudioSource,
  type SceneCollider,
  type SceneLight,
  type SceneMeshInstance,
  type SceneObject,
  type SceneSkin,
  type SceneTexture,
  type SceneTransform,
  type SceneUiElement,
  type SceneUiLayoutGroup,
  type SceneUiRect,
  type UnityScene,
} from "./scene";
import { decodeTexture, readTextureHeader, textureFormatName } from "./texture";
import {
  arrayField,
  numberField,
  objectField,
  pointerField,
  readObjectByTree,
  stringField,
  type UnityObject,
} from "./type-tree";
import { openUnityFs, type UnityFsArchive, type UnityFsLzmaDecoder, type UnityFsNode } from "./unityfs";
import { buildReport, type UnityImportReport, type UnityMissing } from "./report";

export interface UnityImportOptions {
  /** The name the imported map gets; default is the scene object's own name or the bundle's file name. */
  readonly name?: string;
  readonly lzma?: UnityFsLzmaDecoder;
  readonly maxBytes?: number;
  /** The 32-byte UnityCN key for an encrypted Unity 6 / VRChat bundle. */
  readonly decryptionKey?: Uint8Array;
  readonly maxTriangles?: number;
  /** A node to read, when a bundle holds several scenes. Default: the node with the most GameObjects. */
  readonly node?: string;
  /**
   * Called as the import moves, so a wizard can show the work instead of freezing: `read` while the container opens,
   * `objects` for each object whose components are read, `mesh` while the GLB is built, `ready` at the end.
   */
  readonly onProgress?: (stage: string, done: number, total: number) => void;
}

/**
 * The options a sliced import takes on top of the plain ones: how many objects one slice reads, and what to do between
 * slices. The default pause waits one macrotask, which is enough for a browser to paint the progress line.
 */
export interface UnitySlicedOptions extends UnityImportOptions {
  readonly sliceSize?: number;
  readonly pause?: () => Promise<void>;
}

export interface UnityImportResult {
  readonly ok: true;
  readonly scene: UnityScene;
  readonly glb: GlbBuild;
  readonly report: UnityImportReport;
}

export type UnityImport = UnityImportResult | { readonly ok: false; readonly message: string };

/* -------------------------------------------------------------------------------------------------------------- */
/* The file set: the scene file and the externals it points into                                                   */
/* -------------------------------------------------------------------------------------------------------------- */

interface Located {
  readonly file: SerializedFile;
  readonly object: SerializedObject;
  readonly node: string;
}

class FileSet {
  readonly files: { file: SerializedFile; node: string }[] = [];
  readonly archive: UnityFsArchive | null;
  private readonly decoded = new Map<string, UnityObject | DecodeFailure>();

  constructor(archive: UnityFsArchive | null) {
    this.archive = archive;
  }

  add(file: SerializedFile, node: string): void {
    this.files.push({ file, node });
  }

  /** The file index a PPtr names: 0 is the first file (the scene), n is external n − 1, by its path's last segment. */
  fileFor(fileId: number, scene: number): { file: SerializedFile; node: string } | null {
    const from = this.files[scene];
    if (!from) return null;
    if (fileId === 0) return from;
    const external = from.file.externals[fileId - 1];
    if (!external) return null;
    const wanted = external.name.toLowerCase();
    const direct = this.files.find((entry) => entry.node.split(/[\\/]/).pop()?.toLowerCase() === wanted);
    if (direct) return direct;
    // A bundle names its nodes `CAB-<hash>` and an external `archive:/CAB-<hash>/CAB-<hash>.resS`; the node is the
    // last segment without the stream's extension.
    const base = wanted.replace(/\.(ress|resource)$/i, "");
    return this.files.find((entry) => (entry.node.split(/[\\/]/).pop() ?? "").toLowerCase() === base) ?? null;
  }

  find(fileId: number, pathId: number, scene: number): Located | null {
    const target = this.fileFor(fileId, scene);
    if (!target) return null;
    const object = target.file.objects.find((entry) => entry.pathId === pathId);
    return object ? { file: target.file, object, node: target.node } : null;
  }

  /** Decode one object, by its type tree when the file stores one and by the known layout otherwise. */
  decode(located: Located): UnityObject | DecodeFailure {
    const key = `${located.node}#${located.object.pathId}`;
    const cached = this.decoded.get(key);
    if (cached) return cached;
    let value: UnityObject | DecodeFailure;
    try {
      const bytes = objectBytes(located.file, located.object);
      if (located.object.type.tree) {
        const cursor = new Cursor(bytes, { littleEndian: located.file.header.endianness === "little" });
        value = readObjectByTree(cursor, located.object.type.tree);
      } else {
        value = readKnownObject(
          located.object.classId,
          located.file.header.version,
          bytes,
        );
      }
    } catch (error) {
      value = new DecodeFailure(error instanceof Error ? error.message : String(error));
    }
    this.decoded.set(key, value);
    return value;
  }

  /** A bundle node's bytes by its file name, which is how a `StreamingInfo` names its stream. */
  stream(name: string): Uint8Array | null {
    if (!this.archive) return null;
    const wanted = name.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";
    const node = this.archive.nodes.find((entry) => (entry.path.split(/[\\/]/).pop() ?? "").toLowerCase() === wanted);
    if (!node) return null;
    return this.archive.data.subarray(node.offset, node.offset + node.size);
  }
}

/** The environment classes, by the id Unity writes for them, so a listed one is named rather than numbered. */
function environmentClassName(classId: number): string {
  return classId === 104 ? "RenderSettings" : classId === 157 ? "LightmapSettings" : classId === 215 ? "ReflectionProbe" : "LightProbeGroup";
}

/** One curve's keyframes, as the clip stores them: a time and a value each. */
function keyframesOf(owner: UnityObject): { times: number[]; values: number[] } {
  const curve = objectField(owner, "curve");
  const times: number[] = [];
  const values: number[] = [];
  for (const raw of curve ? arrayField(curve, "m_Curve") : []) {
    if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
    const key = raw as UnityObject;
    times.push(numberField(key, "time"));
    values.push(numberField(key, "value"));
  }
  return { times, values };
}

/** The curves of a clip object, as the motion reader wants them. A quaternion curve is left out: four components at once. */
function clipCurvesFromObject(value: UnityObject): ClipCurve[] {
  const curves: ClipCurve[] = [];
  for (const raw of arrayField(value, "m_EditorCurves")) {
    if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
    const owner = raw as UnityObject;
    const frames = keyframesOf(owner);
    curves.push({ property: stringField(owner, "attribute"), path: stringField(owner, "path"), ...frames });
  }
  for (const [key, prefix] of [
    ["m_EulerCurves", "localEulerAnglesRaw"],
    ["m_PositionCurves", "m_LocalPosition"],
  ] as const) {
    for (const raw of arrayField(value, key)) {
      if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
      const owner = raw as UnityObject;
      const frames = keyframesOf(owner);
      curves.push({
        property: `${prefix}.${"xyz"[numberField(owner, "axis")] ?? "x"}`,
        path: stringField(owner, "path"),
        ...frames,
      });
    }
  }
  return curves;
}

/**
 * A decode that failed, kept in the cache so the same object is not decoded twice. It is a class, not an object with an
 * `error` key: a plain object is a `UnityObject` too, so a `value is UnityObject` check would narrow it away entirely.
 */
export class DecodeFailure {
  constructor(readonly error: string) {}
}

function isDecoded(value: UnityObject | DecodeFailure): value is UnityObject {
  return !(value instanceof DecodeFailure);
}

function decodeOr(fileSet: FileSet, located: Located | null, missing: UnityMissing[], path: string, kind: UnityMissing["kind"]): UnityObject | null {
  if (!located) {
    missing.push({ path, kind, reason: "The object is named but is not in this bundle or in the files it points at." });
    return null;
  }
  const value = fileSet.decode(located);
  if (!isDecoded(value)) {
    missing.push({ path, kind, reason: value.error });
    return null;
  }
  return value;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* Textures                                                                                                        */
/* -------------------------------------------------------------------------------------------------------------- */

function textureKey(node: string, name: string, pathId: number): string {
  return `${node}#texture:${name || pathId}`;
}

function decodeTextureObject(
  fileSet: FileSet,
  located: Located,
  object: UnityObject,
  missing: UnityMissing[],
  notes: string[],
): SceneTexture | null {
  const header = readTextureHeader(object);
  const path = `${located.node}/${header.name || `Texture2D ${located.object.pathId}`}`;
  let streamBytes: Uint8Array | undefined;
  if (header.stream && header.stream.size > 0) {
    const stream = fileSet.stream(header.stream.path);
    if (!stream) {
      missing.push({ path, kind: "texture", reason: `The pixels are in ${header.stream.path}, which this bundle does not hold.` });
      return null;
    }
    const end = header.stream.offset + header.stream.size;
    if (end > stream.length) {
      missing.push({ path, kind: "texture", reason: `The pixels need bytes ${header.stream.offset} to ${end} of ${header.stream.path}, which holds ${stream.length}.` });
      return null;
    }
    streamBytes = stream.subarray(header.stream.offset, end);
  }
  const decoded = decodeTexture(header, { streamBytes });
  if (!decoded.ok) {
    missing.push({ path, kind: "texture", reason: `${decoded.reason} (format ${textureFormatName(header.format)}).` });
    return null;
  }
  // A texture that held more than 1.0 is said once, by name, so a bright surface is explained rather than suspected of
  // being over-exposed. The peak itself travels on the texture and becomes the material's emission strength.
  if (decoded.peak !== undefined)
    notes.push(
      `The texture “${path}” is ${decoded.formatName} and holds values up to ${decoded.peak.toFixed(2)}. The picture clamps them to white, and ${decoded.peak.toFixed(2)} is kept as the emission strength of the material that uses it.`,
    );
  return {
    key: textureKey(located.node, header.name, located.object.pathId),
    name: header.name,
    path,
    png: decoded.png,
    width: decoded.image.width,
    height: decoded.image.height,
    format: decoded.formatName,
    ...(decoded.peak === undefined ? {} : { emissionStrength: decoded.peak }),
  };
}

/* -------------------------------------------------------------------------------------------------------------- */
/* The scene                                                                                                       */
/* -------------------------------------------------------------------------------------------------------------- */

function transformOf(object: UnityObject): SceneTransform {
  const position = objectField(object, "m_LocalPosition");
  const rotation = objectField(object, "m_LocalRotation");
  const scale = objectField(object, "m_LocalScale");
  if (!position || !rotation || !scale) return IDENTITY;
  return {
    position: [numberField(position, "x"), numberField(position, "y"), numberField(position, "z")],
    rotation: [
      numberField(rotation, "x"),
      numberField(rotation, "y"),
      numberField(rotation, "z", 0),
      numberField(rotation, "w", 1),
    ],
    scale: [numberField(scale, "x", 1), numberField(scale, "y", 1), numberField(scale, "z", 1)],
  };
}

/** A Vector2 field of a decoded object, or the fallback when it is absent. */
function vector2Field(object: UnityObject | null, name: string, fallback: readonly [number, number]): readonly [number, number] {
  const value = object ? objectField(object, name) : null;
  if (!value) return fallback;
  return [numberField(value, "x", fallback[0]), numberField(value, "y", fallback[1])];
}

function boolField(object: UnityObject, name: string, fallback: boolean): boolean {
  const value = object[name];
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  return fallback;
}

/** A RectTransform's anchors, pivot, offsets, sizeDelta, rotation and scale, from a decoded bundle object. */
function rectFromUnityObject(value: UnityObject): SceneUiRect {
  const rotation = objectField(value, "m_LocalRotation");
  const scale = objectField(value, "m_LocalScale");
  return uiRect({
    anchorMin: vector2Field(value, "m_AnchorMin", [0, 0]),
    anchorMax: vector2Field(value, "m_AnchorMax", [0, 0]),
    pivot: vector2Field(value, "m_Pivot", [0.5, 0.5]),
    anchoredPosition: vector2Field(value, "m_AnchoredPosition", [0, 0]),
    sizeDelta: vector2Field(value, "m_SizeDelta", [0, 0]),
    ...(objectField(value, "m_OffsetMin") ? { offsetMin: vector2Field(value, "m_OffsetMin", [0, 0]) } : {}),
    ...(objectField(value, "m_OffsetMax") ? { offsetMax: vector2Field(value, "m_OffsetMax", [0, 0]) } : {}),
    rotation: rotation
      ? zRotationFromQuaternion(
          numberField(rotation, "x"),
          numberField(rotation, "y"),
          numberField(rotation, "z"),
          numberField(rotation, "w", 1),
        )
      : 0,
    scale: scale ? [numberField(scale, "x", 1), numberField(scale, "y", 1)] : [1, 1],
  });
}

/** A Horizontal, Vertical or Grid layout group from a decoded MonoBehaviour body. */
function layoutFromUnityObject(kind: "horizontal" | "vertical" | "grid", value: UnityObject): SceneUiLayoutGroup {
  const paddingObject = objectField(value, "m_Padding");
  const padding = {
    left: numberField(paddingObject ?? {}, "m_Left"),
    right: numberField(paddingObject ?? {}, "m_Right"),
    top: numberField(paddingObject ?? {}, "m_Top"),
    bottom: numberField(paddingObject ?? {}, "m_Bottom"),
  };
  const alignment = numberField(value, "m_ChildAlignment");
  if (kind === "grid") {
    return {
      kind,
      padding,
      alignment,
      spacing: vector2Field(value, "m_Spacing", [0, 0]),
      cellSize: vector2Field(value, "m_CellSize", [100, 100]),
      startCorner: numberField(value, "m_StartCorner"),
      startAxis: numberField(value, "m_StartAxis"),
      constraint: numberField(value, "m_Constraint"),
      constraintCount: numberField(value, "m_ConstraintCount", 2),
    };
  }
  return {
    kind,
    padding,
    alignment,
    spacing: numberField(value, "m_Spacing"),
    childControl: [boolField(value, "m_ChildControlWidth", true), boolField(value, "m_ChildControlHeight", true)],
    childForceExpand: [boolField(value, "m_ChildForceExpandWidth", true), boolField(value, "m_ChildForceExpandHeight", true)],
    reverseArrangement: boolField(value, "m_ReverseArrangement", false),
  };
}

/** One GameObject with its Transform's numbers and its component classes, as Unity's own objects describe them. */
interface RawObject {
  readonly gameObject: number;
  readonly name: string;
  readonly active: boolean;
  readonly layer: number;
  readonly tag: string;
  readonly isStatic: boolean;
  readonly transform: SceneTransform | null;
  readonly parent: number | null;
  readonly children: readonly number[];
  readonly components: readonly { classId: number; fileId: number; pathId: number }[];
}

function readGameObjects(fileSet: FileSet, sceneIndex: number, file: SerializedFile, node: string, missing: UnityMissing[]): Map<number, RawObject> {
  const byTransform = new Map<number, RawObject>();
  const gameObjects = file.objects.filter((object) => object.classId === UNITY_CLASS.gameObject);
  const transforms = file.objects.filter((object) => object.classId === UNITY_CLASS.transform || object.classId === UNITY_CLASS.rectTransform);
  const transformByGameObject = new Map<number, { transform: UnityObject; pathId: number }>();
  const gameObjectByTransform = new Map<number, number>();
  for (const transform of transforms) {
    const located = fileSet.find(sceneIndex, transform.pathId, sceneIndex) ?? { file, object: transform, node };
    const value = fileSet.decode(located);
    if (!isDecoded(value)) {
      missing.push({ path: `${node}/Transform ${transform.pathId}`, kind: "script", reason: value.error });
      continue;
    }
    const owner = pointerField(value, "m_GameObject");
    if (!owner) continue;
    transformByGameObject.set(owner.pathId, { transform: value, pathId: transform.pathId });
    gameObjectByTransform.set(transform.pathId, owner.pathId);
  }
  for (const object of gameObjects) {
    const located: Located = { file, object, node };
    const value = fileSet.decode(located);
    if (!isDecoded(value)) {
      missing.push({ path: `${node}/GameObject ${object.pathId}`, kind: "script", reason: value.error });
      continue;
    }
    const name = stringField(value, "m_Name") || `GameObject ${object.pathId}`;
    const entry = transformByGameObject.get(object.pathId);
    const components: { classId: number; fileId: number; pathId: number }[] = [];
    for (const raw of arrayField(value, "m_Component")) {
      if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
      const pair = raw as UnityObject;
      // A stored tree writes `{ first: classId, second: PPtr }`; Unity's own layout reader writes `{ pointer }`.
      const pointer = objectField(pair, "second") ?? objectField(pair, "component") ?? objectField(pair, "pointer") ?? pair;
      const pathId = numberField(pointer, "m_PathID");
      if (!pathId) continue;
      const fileId = numberField(pointer, "m_FileID");
      const declaredClass = numberField(pair, "classId", numberField(pair, "first"));
      // Real bundles store only the pointer in `m_Component`; the class id comes from the object it names.
      const classId = declaredClass || fileSet.find(fileId, pathId, sceneIndex)?.object.classId || 0;
      components.push({ classId, fileId, pathId });
    }
    const transform = entry?.transform ?? null;
    const father = transform ? pointerField(transform, "m_Father") : null;
    // A Transform's children are Transforms; the hierarchy is keyed by GameObject, so each child is mapped to its owner.
    const children = transform
      ? arrayField(transform, "m_Children")
          .map((child) => gameObjectByTransform.get(numberField(child as UnityObject, "m_PathID")) ?? 0)
          .filter((id) => id !== 0)
      : [];
    byTransform.set(object.pathId, {
      gameObject: object.pathId,
      name,
      active: value["m_IsActive"] !== false,
      layer: numberField(value, "m_Layer"),
      tag: stringField(value, "m_TagString", "Untagged"),
      isStatic: numberField(value, "m_StaticEditorFlags") !== 0,
      transform: transform ? transformOf(transform) : null,
      // A father is a Transform, and the hierarchy here is keyed by GameObject, so the father's owner is looked up.
      parent: father ? (gameObjectByTransform.get(father.pathId) ?? null) : null,
      children,
      components,
    });
  }
  return byTransform;
}

function worldTransforms(raw: Map<number, RawObject>): Map<number, Mat4> {
  const world = new Map<number, Mat4>();
  const visiting = new Set<number>();
  const resolve = (id: number): Mat4 => {
    const known = world.get(id);
    if (known) return known;
    const object = raw.get(id);
    if (!object) return IDENTITY_MATRIX;
    if (visiting.has(id)) return IDENTITY_MATRIX; // a cycle in the file; Unity does not write one
    visiting.add(id);
    const local = matrixFromTransform(object.transform ?? IDENTITY);
    const parent = object.parent === null ? null : resolve(object.parent);
    visiting.delete(id);
    const matrix = parent ? multiply(parent, local) : local;
    world.set(id, matrix);
    return matrix;
  };
  for (const id of raw.keys()) resolve(id);
  return world;
}

const IDENTITY_MATRIX: Mat4 = matrixFromTransform(IDENTITY);

/** Build the scene's object list with full paths, in the order Unity stores them. */
function buildObjects(raw: Map<number, RawObject>, world: Map<number, Mat4>): SceneObject[] {
  const pathCache = new Map<number, string>();
  const pathFor = (id: number): string => {
    const cached = pathCache.get(id);
    if (cached) return cached;
    const object = raw.get(id);
    if (!object) return "";
    const path = object.parent === null ? object.name : pathOf(pathFor(object.parent), object.name);
    pathCache.set(id, path);
    return path;
  };
  const objects: SceneObject[] = [];
  for (const [id, object] of raw) {
    objects.push({
      id,
      name: object.name,
      path: pathFor(id),
      parent: object.parent,
      children: object.children,
      transform: object.transform ?? IDENTITY,
      world: world.get(id) ?? IDENTITY_MATRIX,
      active: object.active,
      layer: object.layer,
      tag: object.tag,
      isStatic: object.isStatic,
      components: object.components.map((component) => classIdName(component.classId)),
    });
  }
  return objects;
}

/** A component of one object, by class id, only when the GameObject's own list names it. */
function componentIds(object: RawObject, classId: number): number[] {
  return object.components.filter((component) => component.classId === classId).map((component) => component.pathId);
}

/** Unity's light types: 1 directional, 2 point, 0 spot, 3 area, 4 rectangle, and the rest unknown. */
function lightKind(type: number): SceneLight["kind"] {
  if (type === 1) return "directional";
  if (type === 2) return "point";
  if (type === 0) return "spot";
  if (type === 3) return "area";
  return "unknown";
}

/**
 * Read a bundle into a scene: its objects, meshes, materials, textures, colliders, lights, audio, animation and UI.
 *
 * Every step appends to `missing` rather than stopping, so one broken texture does not lose a map.
 */
/**
 * Read a bundle as steps: yield points sit between stage boundaries, inside the per-object loop every `sliceSize`
 * objects, and inside the GLB build. A driver either runs every step at once or waits between them.
 */
function* readBundleSteps(bytes: Uint8Array, options: UnityImportOptions, sliceSize: number): Generator<void, UnityImport, void> {
  const missing: UnityMissing[] = [];
  // What came in but deserves one sentence: a clamped HDR texture, and anything else the reader must not pass silently.
  const notes: string[] = [];
  options.onProgress?.("read", 0, 1);
  const archive = openUnityFs(bytes, { lzma: options.lzma, maxBytes: options.maxBytes, decryptionKey: options.decryptionKey });
  const fileSet = new FileSet(archive);
  options.onProgress?.("read", 1, 1);
  for (const node of archive.nodes) {
    yield;
    if (!node.serialized) continue;
    const nodeData = archive.data.subarray(node.offset, node.offset + node.size);
    try {
      fileSet.add(readSerializedFile(nodeData), node.path);
    } catch (error) {
      missing.push({
        path: node.path,
        kind: "external",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!fileSet.files.length)
    return {
      ok: false,
      message: `This bundle holds no readable SerializedFile (${archive.nodes.length} file${archive.nodes.length === 1 ? "" : "s"} listed).`,
    };
  // The scene is the file with the most GameObjects; a bundle's other files hold assets.
  let sceneIndex = 0;
  let best = -1;
  for (const [index, entry] of fileSet.files.entries()) {
    if (options.node && !entry.node.toLowerCase().includes(options.node.toLowerCase())) continue;
    const count = entry.file.objects.filter((object) => object.classId === UNITY_CLASS.gameObject).length;
    if (count > best) {
      best = count;
      sceneIndex = index;
    }
  }
  const sceneFile = fileSet.files[sceneIndex];
  if (best <= 0)
    return {
      ok: false,
      message: `No GameObject is in this bundle's ${fileSet.files.length} file${fileSet.files.length === 1 ? "" : "s"}; the scene may be in another bundle.`,
    };
  const raw = readGameObjects(fileSet, sceneIndex, sceneFile.file, sceneFile.node, missing);
  const world = worldTransforms(raw);
  const objects = buildObjects(raw, world);
  const byId = new Map(raw);
  // A bone is a Transform, and the scene's objects are GameObjects: this map turns one into the other, so a bone
  // pointer can be found in the object table the GLB needs names and world matrices from.
  const ownerOfTransform = new Map<number, number>();
  for (const [id, object] of byId) {
    const transform = componentIds(object, UNITY_CLASS.transform)[0];
    if (transform) ownerOfTransform.set(transform, id);
  }
  const pathById = new Map(objects.map((object) => [object.id, object.path]));

  const meshes = new Map<string, UnityMesh>();
  const meshByKey = new Map<string, string>();
  const instances: SceneMeshInstance[] = [];
  const skins: SceneSkin[] = [];
  const materials = new Map<string, UnityMaterial>();
  const materialTextures = new Map<string, { albedo: string | null; normal: string | null; emission: string | null }>();
  const textures = new Map<string, SceneTexture>();
  const colliders: SceneCollider[] = [];
  const lights: SceneLight[] = [];
  const audio: SceneAudioSource[] = [];
  const clips: SceneAnimationClip[] = [];
  const animators: SceneAnimator[] = [];
  const scripts = new Set<string>();
  let triangles = 0;

  const resolveMesh = (fileId: number, pathId: number, ownerPath: string): { key: string; mesh: UnityMesh } | null => {
    const pointerKey = `${fileId}:${pathId}`;
    const known = meshByKey.get(pointerKey);
    if (known) {
      const mesh = meshes.get(known);
      return mesh ? { key: known, mesh } : null;
    }
    const located = fileSet.find(fileId, pathId, sceneIndex);
    if (!located) {
      missing.push({ path: `${ownerPath} → mesh ${fileId}:${pathId}`, kind: "mesh", reason: "The mesh is not in this bundle or in the files it points at." });
      return null;
    }
    const value = decodeOr(fileSet, located, missing, `${located.node}/Mesh ${pathId}`, "mesh");
    if (!value) return null;
    const read = readMesh(value);
    if (!read.ok) {
      missing.push({ path: `${located.node}/${stringField(value, "m_Name") || `Mesh ${pathId}`}`, kind: "mesh", reason: read.reason });
      return null;
    }
    const meshKey = `${located.node}/${read.mesh.name || `Mesh ${pathId}`}`;
    meshes.set(meshKey, read.mesh);
    meshByKey.set(pointerKey, meshKey);
    triangles += read.mesh.triangles;
    return { key: meshKey, mesh: read.mesh };
  };

  const resolveTexture = (fileId: number, pathId: number, owner: string, base = sceneIndex): string | null => {
    const located = fileSet.find(fileId, pathId, base);
    if (!located) {
      missing.push({ path: `${owner} → texture ${fileId}:${pathId}`, kind: "texture", reason: "The texture is not in this bundle or in the files it points at." });
      return null;
    }
    const value = decodeOr(fileSet, located, missing, `${located.node}/Texture2D ${pathId}`, "texture");
    if (!value) return null;
    const decoded = decodeTextureObject(fileSet, located, value, missing, notes);
    if (!decoded) return null;
    textures.set(decoded.key, decoded);
    return decoded.key;
  };

  const resolveMaterial = (fileId: number, pathId: number, owner: string): string | null => {
    const located = fileSet.find(fileId, pathId, sceneIndex);
    if (!located) {
      missing.push({ path: `${owner} → material ${fileId}:${pathId}`, kind: "material", reason: "The material is not in this bundle or in the files it points at." });
      return null;
    }
    const path = `${located.node}/Material ${pathId}`;
    const value = decodeOr(fileSet, located, missing, path, "material");
    if (!value) return null;
    const name = stringField(value, "m_Name") || `Material ${pathId}`;
    const key = `${located.node}/${name}`;
    if (materials.has(key)) return key;
    // A material in an external file points to its shader and textures relative to that same file.
    const base = fileSet.files.findIndex((entry) => entry.file === located.file);
    const materialBase = base >= 0 ? base : sceneIndex;
    // A shader's own name is what decides the mapping, so it is resolved before the material is read.
    let shaderName = "";
    const shaderPointer = pointerField(value, "m_Shader");
    if (shaderPointer) {
      const shader = fileSet.find(shaderPointer.fileId, shaderPointer.pathId, materialBase);
      const shaderValue = shader ? decodeOr(fileSet, shader, missing, `${shader.node}/Shader ${shaderPointer.pathId}`, "shader") : null;
      if (shaderValue) {
        const parsed = objectField(shaderValue, "m_ParsedForm");
        shaderName = parsed ? stringField(parsed, "m_Name") : stringField(shaderValue, "m_Name");
      }
    }
    const material = readMaterial(value, shaderName);
    materials.set(key, material);
    materialTextures.set(key, {
      albedo: material.albedo === null ? null : resolveTexture(material.albedoFileId ?? 0, material.albedo, key, materialBase),
      normal: material.normalMap === null ? null : resolveTexture(material.normalMapFileId ?? 0, material.normalMap, key, materialBase),
      emission: material.emissionMap === null ? null : resolveTexture(material.emissionMapFileId ?? 0, material.emissionMap, key, materialBase),
    });
    // An emission map that held more than 1.0 keeps that peak as emission strength: the base colour times the peak, which
    // is what makes a sign or a lamp read as lit rather than merely pale.
    const emissionKey = materialTextures.get(key)?.emission ?? null;
    const strength = emissionKey ? (textures.get(emissionKey)?.emissionStrength ?? 0) : 0;
    if (strength > 1) {
      const base = material.emission ?? [1, 1, 1];
      materials.set(key, { ...material, emission: [base[0]! * strength, base[1]! * strength, base[2]! * strength] });
    }
    return key;
  };

  const rawCount = byId.size;
  let componentDone = 0;
  yield;
  for (const [id, object] of byId) {
    componentDone += 1;
    if (sliceSize > 0 && componentDone % sliceSize === 0) yield;
    if (componentDone % 64 === 0 || componentDone === rawCount) options.onProgress?.("objects", componentDone, rawCount);
    const objectPath = pathById.get(id) ?? object.name;
    if (!object.active) continue;
    const matrix = world.get(id) ?? IDENTITY_MATRIX;
    // Renderers: a MeshFilter names the mesh, and the renderer names one material per submesh. A skinned mesh names its
    // own mesh and its bones, so it has no MeshFilter.
    const meshFilter = componentIds(object, UNITY_CLASS.meshFilter)[0];
    const skinnedRendererId = componentIds(object, UNITY_CLASS.skinnedMeshRenderer)[0];
    const rendererId = componentIds(object, UNITY_CLASS.meshRenderer)[0] ?? componentIds(object, UNITY_CLASS.renderer)[0] ?? skinnedRendererId;
    if ((meshFilter || skinnedRendererId) && rendererId) {
      const filter = meshFilter ? decodeOr(fileSet, fileSet.find(0, meshFilter, sceneIndex), missing, `${objectPath} → MeshFilter`, "mesh") : null;
      const rendererEarly = skinnedRendererId ? decodeOr(fileSet, fileSet.find(0, skinnedRendererId, sceneIndex), missing, `${objectPath} → SkinnedMeshRenderer`, "mesh") : null;
      const meshPointer = filter ? pointerField(filter, "m_Mesh") : rendererEarly ? pointerField(rendererEarly, "m_Mesh") : null;
      const renderer = decodeOr(fileSet, fileSet.find(0, rendererId, sceneIndex), missing, `${objectPath} → Renderer`, "material");
      if (meshPointer && renderer) {
        const resolved = resolveMesh(meshPointer.fileId, meshPointer.pathId, objectPath);
        const materialKeys: string[] = [];
        for (const raw of arrayField(renderer, "m_Materials")) {
          const pointer = raw && typeof raw === "object" && !(raw instanceof Uint8Array) ? (raw as UnityObject) : null;
          const pathId = pointer ? numberField(pointer, "m_PathID") : 0;
          if (!pathId) {
            materialKeys.push("");
            continue;
          }
          materialKeys.push(resolveMaterial(numberField(pointer ?? {}, "m_FileID"), pathId, objectPath) ?? "");
        }
        if (resolved) {
          instances.push({
            object: id,
            objectPath,
            mesh: resolved.key,
            meshName: resolved.mesh.name,
            materials: materialKeys,
            castShadows: true,
            receiveShadows: true,
            enabled: true,
          });
          if (skinnedRendererId && rendererEarly) {
            const bones: number[] = [];
            for (const raw of arrayField(rendererEarly, "m_Bones")) {
              const pointer = raw && typeof raw === "object" && !(raw instanceof Uint8Array) ? (raw as UnityObject) : null;
              const pathId = pointer ? numberField(pointer, "m_PathID") : 0;
              const owner = pathId ? ownerOfTransform.get(pathId) : undefined;
              if (owner) bones.push(owner);
            }
            const rootPointer = pointerField(rendererEarly, "m_RootBone");
            const rootOwner = rootPointer ? ownerOfTransform.get(rootPointer.pathId) : undefined;
            skins.push({
              object: id,
              objectPath,
              mesh: resolved.key,
              bones,
              rootBone: rootOwner ?? null,
              bindPoses: [...resolved.mesh.bindPoses],
            });
            // A skin that cannot bend is said out loud here rather than drawn as if it were a statue.
            if (!bones.length)
              missing.push({
                path: `${objectPath} → SkinnedMeshRenderer`,
                kind: "mesh",
                reason: "The skinned renderer names no bone this scene contains, so its mesh is drawn in its bind pose without bending.",
              });
            else if (!resolved.mesh.skinWeights || !resolved.mesh.skinJoints)
              missing.push({
                path: `${objectPath} → SkinnedMeshRenderer`,
                kind: "mesh",
                reason: "The mesh carries no bone weights (its vertex data is compressed, or has no skin channels), so it is drawn in its bind pose without bending.",
              });
          }
        }
      }
    }
    // Colliders, in the size and rotation Unity gives them.
    for (const colliderId of [
      ...componentIds(object, UNITY_CLASS.boxCollider),
      ...componentIds(object, UNITY_CLASS.sphereCollider),
      ...componentIds(object, UNITY_CLASS.capsuleCollider),
      ...componentIds(object, UNITY_CLASS.meshCollider),
    ]) {
      const located = fileSet.find(0, colliderId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → Collider`, "collider") : null;
      if (!value) continue;
      const classId = located?.object.classId ?? 0;
      const center = objectField(value, "m_Center");
      const size = objectField(value, "m_Size");
      const meshPointer = pointerField(value, "m_Mesh");
      const kind: SceneCollider["kind"] =
        classId === UNITY_CLASS.boxCollider ? "box" : classId === UNITY_CLASS.sphereCollider ? "sphere" : classId === UNITY_CLASS.capsuleCollider ? "capsule" : "mesh";
      colliders.push({
        kind,
        object: id,
        objectPath,
        center: center ? [numberField(center, "x"), numberField(center, "y"), numberField(center, "z")] : [0, 0, 0],
        size: size ? [numberField(size, "x", 1), numberField(size, "y", 1), numberField(size, "z", 1)] : [1, 1, 1],
        radius: numberField(value, "m_Radius", 0.5),
        height: numberField(value, "m_Height", 2),
        direction: numberField(value, "m_Direction", 1),
        mesh: meshPointer ? (resolveMesh(meshPointer.fileId, meshPointer.pathId, objectPath)?.key ?? null) : null,
        convex: value["m_Convex"] === true,
        enabled: value["m_Enabled"] !== false,
      });
    }
    // Lights.
    for (const lightId of componentIds(object, UNITY_CLASS.light)) {
      const located = fileSet.find(0, lightId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → Light`, "script") : null;
      if (!value) continue;
      const colour = objectField(value, "m_Color");
      const position = transformPoint(matrix, [0, 0, 0]);
      const forward = transformPoint(matrix, [0, 0, 1]);
      lights.push({
        kind: lightKind(numberField(value, "m_Type", 1)),
        object: id,
        objectPath,
        color: colour ? [numberField(colour, "r", 1), numberField(colour, "g", 1), numberField(colour, "b", 1)] : [1, 1, 1],
        intensity: numberField(value, "m_Intensity", 1),
        range: numberField(value, "m_Range", 10),
        spotAngle: numberField(value, "m_SpotAngle", 30),
        innerSpotAngle: numberField(value, "m_InnerSpotAngle", 21.8),
        shadows: `${numberField(value, "m_Shadows", 0)}`,
        worldPosition: position,
        worldForward: [forward[0] - position[0], forward[1] - position[1], forward[2] - position[2]],
      });
    }
    // Audio sources.
    for (const sourceId of componentIds(object, UNITY_CLASS.audioSource)) {
      const located = fileSet.find(0, sourceId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → AudioSource`, "audio") : null;
      if (!value) continue;
      const clipPointer = pointerField(value, "m_AudioClip");
      let clipName = "";
      let clipWav: Uint8Array | null = null;
      let clipSeconds = 0;
      let clipFormat = "";
      if (clipPointer) {
        const clipLocated = fileSet.find(clipPointer.fileId, clipPointer.pathId, sceneIndex);
        const clipPath = `${objectPath} → AudioClip ${clipPointer.fileId}:${clipPointer.pathId}`;
        const clipValue = clipLocated ? decodeOr(fileSet, clipLocated, missing, clipPath, "audio") : null;
        clipName = clipValue ? stringField(clipValue, "m_Name") : "";
        if (clipValue) {
          // The samples live in the clip's own stream: `m_Resource` names the file, an offset and a size.
          const header = readAudioClipHeader(clipValue, clipPath);
          const resource = objectField(clipValue, "m_Resource");
          const source = resource ? stringField(resource, "m_Source") : "";
          const offset = resource ? numberField(resource, "m_Offset") : 0;
          const size = resource ? numberField(resource, "m_Size") : 0;
          const stream = source ? fileSet.stream(source) : null;
          const sliced = stream ? stream.subarray(offset, size > 0 ? offset + size : stream.length) : null;
          const read = readAudioClip(header, sliced);
          if (read.ok) {
            clipWav = read.audio.wav;
            clipSeconds = read.audio.seconds;
            clipFormat = read.audio.format;
          } else {
            clipFormat = audioCompressionName(header.compression);
            missing.push({ path: `${clipPath} (${header.name})`, kind: "audio", reason: read.reason });
          }
        }
      }
      audio.push({
        object: id,
        objectPath,
        clip: clipName,
        clipWav,
        clipSeconds,
        clipFormat,
        volume: numberField(value, "m_Volume", 1),
        pitch: numberField(value, "m_Pitch", 1),
        loop: value["m_Loop"] === true,
        playOnAwake: value["m_PlayOnAwake"] !== false,
        minDistance: numberField(value, "m_MinDistance", 1),
        maxDistance: numberField(value, "m_MaxDistance", 500),
        spatial: value["m_Spatialize"] !== false,
        worldPosition: transformPoint(matrix, [0, 0, 0]),
      });
    }
    // Animators, and the clips they name.
    for (const animatorId of componentIds(object, UNITY_CLASS.animator)) {
      const located = fileSet.find(0, animatorId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → Animator`, "animation") : null;
      if (!value) continue;
      const controller = pointerField(value, "m_Controller");
      animators.push({
        object: id,
        objectPath,
        controller: controller ? `${controller.fileId}:${controller.pathId}` : "",
        clips: arrayField(value, "m_ClipNames").map((entry) => String(entry)),
        parameters: arrayField(value, "m_Values").length ? ["(stored values)"] : [],
      });
    }
  }

  // Animation clips in the scene file itself: their names, lengths and whether they are a simple motion.
  for (const object of sceneFile.file.objects.filter((entry) => entry.classId === UNITY_CLASS.animationClip)) {
    const value = decodeOr(fileSet, { file: sceneFile.file, object, node: sceneFile.node }, missing, `${sceneFile.node}/AnimationClip ${object.pathId}`, "animation");
    if (!value) continue;
    const settings = objectField(value, "m_AnimationClipSettings");
    const length = settings ? numberField(settings, "m_StopTime", numberField(settings, "m_StartTime")) : numberField(value, "m_SampleRate") * 0;
    const floatCurves = arrayField(value, "m_FloatCurves").length + arrayField(value, "m_PositionCurves").length + arrayField(value, "m_EulerCurves").length + arrayField(value, "m_RotationCurves").length;
    // A clip becomes a Penteract motion only when it is one property on one axis, as one straight ramp.
    const read = describeMotion(clipCurvesFromObject(value), length);
    clips.push({
      key: `${sceneFile.node}/${stringField(value, "m_Name") || `Clip ${object.pathId}`}`,
      name: stringField(value, "m_Name") || `Clip ${object.pathId}`,
      length,
      sampleRate: numberField(value, "m_SampleRate", 60),
      curves: floatCurves,
      motion: read.motion,
      note: read.note,
    });
  }

  // Pick the clip this import plays: the one an Animator names (in its own order), else the first clip that has a
  // motion, else the first clip in the file — so a scene whose first clip is a still idle still plays the moving one.
  {
    const named = animators.flatMap((animator) => animator.clips);
    let chosen = -1;
    for (const name of named) {
      const found = clips.findIndex((clip) => clip.name === name || clip.name === name.replace(/^.*\//, ""));
      if (found >= 0) {
        chosen = found;
        break;
      }
    }
    if (chosen < 0) chosen = clips.findIndex((clip) => clip.motion !== null);
    if (chosen < 0 && clips.length) chosen = 0;
    for (let index = 0; index < clips.length; index += 1) {
      if (index === chosen) clips[index] = { ...clips[index]!, selected: true };
    }
  }

  // UI: one element per Canvas or RectTransform object, with the RectTransform's own numbers, the layout group on it
  // when one of the three solved kinds is present, and its text/image script when one resolves.
  const uiDetail = new Map<number, UiDetail>();
  const uiElements: SceneUiElement[] = [];
  const uiLayouts = new Map<number, SceneUiLayoutGroup>();
  for (const [id, object] of byId) {
    if (!object.active) continue;
    const objectPath = pathById.get(id) ?? object.name;
    const hasCanvas = object.components.some((component) => component.classId === UNITY_CLASS.canvas);
    const rectId = componentIds(object, UNITY_CLASS.rectTransform)[0];
    let rect: SceneUiRect | undefined;
    let size: readonly [number, number] = [0, 0];
    let position: readonly [number, number] = [0, 0];
    let canvasNote = "";
    for (const canvasId of componentIds(object, UNITY_CLASS.canvas)) {
      const located = fileSet.find(0, canvasId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → Canvas`, "script") : null;
      if (!value) continue;
      canvasNote = `Canvas, render mode ${numberField(value, "m_RenderMode", 0)}; its layout is solved, its drawing is not reproduced`;
    }
    if (rectId) {
      const located = fileSet.find(0, rectId, sceneIndex);
      const value = located ? decodeOr(fileSet, located, missing, `${objectPath} → RectTransform`, "script") : null;
      if (value) {
        rect = rectFromUnityObject(value);
        const rectData = objectField(value, "m_SizeDelta");
        const anchoredData = objectField(value, "m_AnchoredPosition");
        size = [numberField(rectData ?? {}, "x"), numberField(rectData ?? {}, "y")];
        position = [numberField(anchoredData ?? {}, "x"), numberField(anchoredData ?? {}, "y")];
      }
    }
    if (hasCanvas || rectId) {
      uiElements.push({
        kind: hasCanvas ? "canvas" : "panel",
        object: id,
        objectPath,
        text: "",
        size,
        position,
        texture: "",
        note: canvasNote || "RectTransform layout",
        ...(rect ? { rect } : {}),
      });
    }
    // A UI script (Text, Image, Button, or a layout group) is a MonoBehaviour; its class name is the script it points at.
    for (const monoId of componentIds(object, UNITY_CLASS.monoBehaviour)) {
      const located = fileSet.find(0, monoId, sceneIndex);
      if (!located) continue;
      const scriptIndex = located.object.type.scriptTypeIndex;
      if (scriptIndex < 0) continue;
      const scriptType = located.file.scriptTypes[scriptIndex];
      if (!scriptType) continue;
      const script = fileSet.find(scriptType.fileIndex, scriptType.pathId, sceneIndex);
      const scriptValue = script ? decodeOr(fileSet, script, missing, `${objectPath} → MonoScript`, "script") : null;
      const name = scriptValue ? stringField(scriptValue, "m_ClassName") || stringField(scriptValue, "m_Name") : "";
      if (!name) continue;
      scripts.add(name);
      const groupKind = layoutGroupKind(name);
      if (groupKind) {
        if (rectId) {
          const body = decodeOr(fileSet, located, missing, `${objectPath} → ${name}`, "script");
          if (body) uiLayouts.set(id, layoutFromUnityObject(groupKind, body));
        } else {
          missing.push({
            path: `${objectPath} → ${name}`,
            kind: "ui",
            reason: `The ${name} sits on an object with no RectTransform, so its children are not laid out.`,
          });
        }
      } else if (isUiLayoutAuxiliary(name) && rectId) {
        missing.push({
          path: `${objectPath} → ${name}`,
          kind: "ui",
          reason: `${name} is not applied; only RectTransform anchors, pivots and the Horizontal, Vertical and Grid layout groups are solved.`,
        });
      } else if (rectId && ["Text", "Image", "Button", "RawImage", "TMP_Text"].includes(name)) {
        const kind: SceneUiElement["kind"] = name === "Text" || name === "TMP_Text" ? "text" : name === "Button" ? "button" : "image";
        // The component's own body is what carries the string and the picture, when the file stores a type tree for it.
        const body = decodeOr(fileSet, located, missing, `${objectPath} → ${name}`, "script");
        const text = body ? textOf(body) : "";
        let texture = "";
        const picture = body ? pointerField(body, "m_Texture") ?? pointerField(body, "m_Sprite") : null;
        if (picture) {
          const key = resolveTexture(0, picture.pathId, objectPath);
          if (key) texture = key;
        }
        if (!picture && body && (kind === "image" || kind === "button"))
          missing.push({
            path: `${objectPath} → ${name}`,
            kind: "texture",
            reason: "This UI element names no texture this importer can resolve, so it is drawn as an empty panel.",
          });
        uiDetail.set(id, { kind, text, texture });
      }
    }
  }

  // The scene's own environment: one RenderSettings, one LightmapSettings, and a probe group per set of probes.
  const environmentParts: Partial<SceneEnvironment>[] = [];
  const environmentNotes: string[] = [];
  const probesList: SceneReflectionProbe[] = [];
  let probes = 0;
  for (const object of sceneFile.file.objects) {
    if (![104, 157, 215, 220].includes(object.classId)) continue;
    const located = { file: sceneFile.file, object, node: sceneFile.node };
    const value = fileSet.decode(located);
    if (!isDecoded(value)) {
      missing.push({
        path: `${sceneFile.node}/${environmentClassName(object.classId)}`,
        kind: "external",
        reason: `The scene's ${environmentClassName(object.classId)} has no type tree and no known layout in this build, so it is listed by class rather than guessed.`,
      });
      continue;
    }
    if (object.classId === 104) environmentParts.push(readRenderSettings(value));
    else if (object.classId === 157) {
      const lightmaps = readLightmapSettings(value);
      environmentParts.push({ lightmaps: lightmaps.lightmaps });
      environmentNotes.push(lightmaps.note);
    } else if (object.classId === 215) {
      const probe = readReflectionProbe(value, `${sceneFile.node}/ReflectionProbe ${object.pathId}`);
      probesList.push(probe.probe);
      environmentNotes.push(probe.note);
    } else probes += lightProbeCount(value);
  }
  environmentParts.push({ reflectionProbes: probesList, lightProbes: probes });
  const environmentFinal = mergeEnvironment(environmentParts, [
    ...environmentNotes,
    ...(probes ? [`${probes} light probe position(s) kept by count; Penteract has no probe volume, so the count is listed.`] : []),
  ]);

  const assets: SceneAssets = { meshes, materials, textures, materialTextures };
  const sceneName = options.name || objects.find((object) => object.parent === null)?.name || sceneFile.node;
  const name = sceneName || "Unity scene";
  const scene: UnityScene = {
    name,
    unityVersion: sceneFile.file.unityVersion,
    source: options.node ?? sceneFile.node,
    objects,
    instances,
    skins,
    colliders,
    lights,
    audio,
    clips,
    animators,
    ui: flattenUi(
      uiElements.map((element) => {
        const layout = uiLayouts.get(element.object);
        return layout ? { ...element, layout } : element;
      }),
      (objectId) => raw.get(objectId)?.parent ?? null,
      uiDetail,
      {
        childrenOf: (objectId) => raw.get(objectId)?.children ?? null,
        onIssue: (issue) => missing.push({ path: issue.path, kind: "ui", reason: issue.reason }),
      },
    ),
    environment: environmentFinal,
    assets,
  };
  options.onProgress?.("mesh", 0, Math.max(1, instances.length));
  const glb = yield* buildSceneGlbSteps(scene, { name, maxTriangles: options.maxTriangles });
  options.onProgress?.("mesh", Math.max(1, instances.length), Math.max(1, instances.length));
  options.onProgress?.("ready", 1, 1);
  // `triangles` counts what the scene's meshes hold; the report's `drawnTriangles` counts what the GLB draws. A mesh
  // nobody references is in the first number and not in the second, which is a fact worth keeping visible.
  void triangles;
  const report = buildReport(scene, glb, {
    source: scene.source,
    bundleFormat: archive.header.format,
    serializedFiles: fileSet.files.length,
    objects: sceneFile.file.objects.length,
    scripts: [...scripts].sort(),
    missing,
    notes,
  });
  return { ok: true, scene, glb, report };
}

function unityFailure(error: unknown): UnityImport {
  if (error instanceof UnityFormatError) return { ok: false, message: error.message };
  return { ok: false, message: error instanceof Error ? error.message : String(error) };
}

/** Runs every step of an import without pausing. */
function runSteps(steps: Generator<void, UnityImport, void>): UnityImport {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Top-level entry: a bundle's bytes become a scene, a GLB and a report. */
export function importUnityBundle(bytes: Uint8Array, options: UnityImportOptions = {}): UnityImport {
  try {
    return runSteps(readBundleSteps(bytes, options, 0));
  } catch (error) {
    return unityFailure(error);
  }
}

/**
 * The same import as `importUnityBundle`, in slices: after every slice the caller gets a turn, so a big scene moves the
 * progress line through `read`, `objects`, `mesh` and `ready` without holding one frame for the whole bake.
 *
 * A slice that throws is a failed import with the throw's message — nothing half-applied, because the caller only ever
 * sees a finished scene or a failure.
 */
export async function importUnityBundleSliced(bytes: Uint8Array, options: UnitySlicedOptions = {}): Promise<UnityImport> {
  const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  try {
    const steps = readBundleSteps(bytes, options, Math.max(1, Math.round(options.sliceSize ?? 256)));
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await pause();
    }
  } catch (error) {
    return unityFailure(error);
  }
}

/** The scene name a bundle would report, without decoding its assets. Used by a chooser list. */
export function unityBundleSummary(bytes: Uint8Array, options: UnityImportOptions = {}): {
  readonly format: number;
  readonly engineVersion: string;
  readonly nodes: readonly UnityFsNode[];
  readonly sceneNode: string | null;
  readonly unityVersion: string | null;
  readonly gameObjects: number;
} {
  const archive = openUnityFs(bytes, { lzma: options.lzma, maxBytes: options.maxBytes, decryptionKey: options.decryptionKey });
  let sceneNode: string | null = null;
  let unityVersion: string | null = null;
  let gameObjects = 0;
  for (const node of archive.nodes) {
    if (!node.serialized) continue;
    try {
      const file = readSerializedFile(archive.data.subarray(node.offset, node.offset + node.size));
      const count = file.objects.filter((object) => object.classId === UNITY_CLASS.gameObject).length;
      if (count > gameObjects) {
        gameObjects = count;
        sceneNode = node.path;
        unityVersion = file.unityVersion;
      }
    } catch {
      // A node that is not a SerializedFile is listed and left for the import's own report to name.
    }
  }
  return { format: archive.header.format, engineVersion: archive.header.engineVersion, nodes: archive.nodes, sceneNode, unityVersion, gameObjects };
}

export { classIdName, quatFromEuler };
