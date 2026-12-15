/**
 * Penteract Unity Scene Importer — a Unity project folder becomes a scene.
 *
 * A creator hands you a folder: `Assets/Scenes/World.unity`, and beside it `.meta` files that turn a GUID into a path,
 * `.mat` materials, `.png` textures, `.obj` and `.fbx` meshes. This reader takes a listing of that folder (paths and
 * bytes, from any source) and fills the same scene model the bundle reader fills, so the rest of the import is shared.
 *
 * Two things a project folder needs that a bundle does not:
 *
 * 1. **A GUID index.** Every reference in a `.unity` file is `{fileID, guid}`; the `.meta` beside each asset carries
 *    its GUID, so the index is built first and a reference that has none is a listed miss, not a guess.
 * 2. **A model reader.** `.obj` is read here. `.fbx` is handed to a resolver the caller supplies, because Penteract
 *    already has an FBX reader and two answers to one question is how they drift apart.
 */
import { UnityFormatError } from "./binary";
import { buildSceneGlbSteps, type GlbBuild } from "./glb";
import type { UnityMaterial } from "./materials";
import { describeMotion, type ClipCurve } from "./animation";
import { mergeEnvironment, type SceneEnvironment, type SceneReflectionProbe } from "./environment";
import type { Vec3 } from "./scene";
import { flattenUi, isUiLayoutAuxiliary, layoutGroupKind, uiRect, zRotationFromQuaternion } from "./ui";
import { readWav } from "./audio";
import { readObjMesh, pngSize, readTga } from "./models";
import type { UnityMesh } from "./mesh";
import { buildReport, type UnityImportReport, type UnityMissing } from "./report";
import {
  IDENTITY,
  matrixFromTransform,
  multiply,
  pathOf,
  type Mat4,
  type SceneAnimationClip,
  type SceneAnimator,
  type SceneAssets,
  type SceneAudioSource,
  type SceneCollider,
  type SceneLight,
  type SceneMeshInstance,
  type SceneObject,
  type SceneTexture,
  type SceneTransform,
  type SceneUiElement,
  type SceneUiLayoutGroup,
  type SceneUiRect,
  type UnityScene,
} from "./scene";
import { transformPoint } from "./scene";
import {
  readUnityYaml,
  yamlList,
  yamlNumber,
  yamlObject,
  yamlPointer,
  yamlString,
  type UnityYamlDocument,
  type YamlValue,
} from "./yaml";

export interface ProjectFile {
  /** A path inside the project folder, with forward slashes: `Assets/Scenes/World.unity`. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A model format the caller's own reader handles: bytes in, a mesh out, or `null` for “cannot read this”. */
export type ProjectModelResolver = (request: {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly name: string;
}) => UnityMesh | null;

export interface ProjectOptions {
  readonly name?: string;
  /** The scene file to read; default is the first `.unity` file that is not in `Packages/`. */
  readonly scene?: string;
  readonly model?: ProjectModelResolver;
  readonly maxTriangles?: number;
  /** Called as the import moves: `read`, `objects`, `mesh` and `ready`, the same stages a bundle reports. */
  readonly onProgress?: (stage: string, done: number, total: number) => void;
}

export interface ProjectImportResult {
  readonly ok: true;
  readonly scene: UnityScene;
  readonly glb: GlbBuild;
  readonly report: UnityImportReport;
}

export type ProjectImport = ProjectImportResult | { readonly ok: false; readonly message: string };

const decoder = new TextDecoder("utf-8", { fatal: false });

/** Unity's built-in resources are referenced by a GUID with no file in the project; that is a fact, not a failure. */
const BUILT_IN_GUIDS: Readonly<Record<string, string>> = Object.freeze({
  "0000000000000000f000000000000000": "Unity's built-in resources",
  "0000000000000000e000000000000000": "Unity's built-in extra resources",
  "0000000000000000d000000000000000": "Unity's default resources",
});

class Project {
  readonly files = new Map<string, Uint8Array>();
  readonly guids = new Map<string, string>();
  readonly documents = new Map<string, UnityYamlDocument[]>();
  readonly missing: UnityMissing[] = [];

  constructor(files: readonly ProjectFile[]) {
    for (const file of files) {
      const path = file.path.replace(/\\/g, "/").replace(/^\.\//, "");
      this.files.set(path, file.bytes);
      if (path.endsWith(".meta")) {
        const meta = decoder.decode(file.bytes);
        const guid = meta.match(/^guid:\s*([0-9a-f]{32})/m);
        if (guid) this.guids.set(guid[1], path.slice(0, -5));
      }
    }
  }

  text(path: string): string {
    const bytes = this.files.get(path);
    return bytes ? decoder.decode(bytes) : "";
  }

  documentsOf(path: string): UnityYamlDocument[] {
    const known = this.documents.get(path);
    if (known) return known;
    const documents = this.files.has(path) ? readUnityYaml(this.text(path)) : [];
    this.documents.set(path, documents);
    return documents;
  }

  /** The path a GUID names, or `null` when the project does not hold it. */
  pathOf(guid: string): string | null {
    return this.guids.get(guid.toLowerCase()) ?? null;
  }
}

interface RawNode {
  readonly name: string;
  readonly fileId: number;
  readonly active: boolean;
  readonly layer: number;
  readonly tag: string;
  readonly isStatic: boolean;
  readonly transform: SceneTransform;
  readonly parent: number | null;
  readonly children: number[];
  readonly components: { classId: number; fileId: number }[];
}

function transformFrom(document: UnityYamlDocument | undefined): SceneTransform {
  if (!document) return IDENTITY;
  const body = document.body;
  const position = yamlObject(body["m_LocalPosition"]);
  const rotation = yamlObject(body["m_LocalRotation"]);
  const scale = yamlObject(body["m_LocalScale"]);
  if (!position || !rotation || !scale) return IDENTITY;
  return {
    position: [yamlNumber(position["x"]), yamlNumber(position["y"]), yamlNumber(position["z"])],
    rotation: [yamlNumber(rotation["x"]), yamlNumber(rotation["y"]), yamlNumber(rotation["z"]), yamlNumber(rotation["w"], 1)],
    scale: [yamlNumber(scale["x"], 1), yamlNumber(scale["y"], 1), yamlNumber(scale["z"], 1)],
  };
}

const yamlVec2 = (value: YamlValue | undefined, fallback: readonly [number, number]): readonly [number, number] => {
  const object = yamlObject(value);
  if (!object) return fallback;
  return [yamlNumber(object["x"], fallback[0]), yamlNumber(object["y"], fallback[1])];
};

const yamlFlag = (value: YamlValue | undefined, fallback: boolean): boolean => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return fallback;
};

/** A RectTransform's anchors, pivot, offsets, sizeDelta, rotation and scale, from its scene YAML document. */
function rectFromYaml(body: Record<string, YamlValue>): SceneUiRect {
  const rotation = yamlObject(body["m_LocalRotation"]);
  const scale = yamlObject(body["m_LocalScale"]);
  return uiRect({
    anchorMin: yamlVec2(body["m_AnchorMin"], [0, 0]),
    anchorMax: yamlVec2(body["m_AnchorMax"], [0, 0]),
    pivot: yamlVec2(body["m_Pivot"], [0.5, 0.5]),
    anchoredPosition: yamlVec2(body["m_AnchoredPosition"], [0, 0]),
    sizeDelta: yamlVec2(body["m_SizeDelta"], [0, 0]),
    ...(yamlObject(body["m_OffsetMin"]) ? { offsetMin: yamlVec2(body["m_OffsetMin"], [0, 0]) } : {}),
    ...(yamlObject(body["m_OffsetMax"]) ? { offsetMax: yamlVec2(body["m_OffsetMax"], [0, 0]) } : {}),
    rotation: rotation
      ? zRotationFromQuaternion(
          yamlNumber(rotation["x"]),
          yamlNumber(rotation["y"]),
          yamlNumber(rotation["z"]),
          yamlNumber(rotation["w"], 1),
        )
      : 0,
    scale: scale ? [yamlNumber(scale["x"], 1), yamlNumber(scale["y"], 1)] : [1, 1],
  });
}

/** The class name of a MonoBehaviour in a project scene: its script file, or the editor class identifier. */
function projectMonoName(document: UnityYamlDocument, project: Project): string {
  const body = document.body;
  const script = yamlPointer(body["m_Script"]);
  if (script?.guid) {
    const path = project.pathOf(script.guid);
    if (path) {
      const base = path.replace(/^.*\//, "").replace(/\.cs$/i, "");
      if (base) return base;
    }
  }
  const identifier = yamlString(body["m_EditorClassIdentifier"]);
  if (identifier) {
    const tail = identifier.includes("::") ? identifier.slice(identifier.lastIndexOf("::") + 2) : identifier;
    return tail.replace(/^.*\./, "");
  }
  return "";
}

/** A Horizontal, Vertical or Grid layout group from its scene YAML document. */
function layoutFromYaml(kind: "horizontal" | "vertical" | "grid", body: Record<string, YamlValue>): SceneUiLayoutGroup {
  const paddingObject = yamlObject(body["m_Padding"]);
  const padding = {
    left: yamlNumber(paddingObject?.["m_Left"]),
    right: yamlNumber(paddingObject?.["m_Right"]),
    top: yamlNumber(paddingObject?.["m_Top"]),
    bottom: yamlNumber(paddingObject?.["m_Bottom"]),
  };
  const alignment = yamlNumber(body["m_ChildAlignment"]);
  if (kind === "grid") {
    return {
      kind,
      padding,
      alignment,
      spacing: yamlVec2(body["m_Spacing"], [0, 0]),
      cellSize: yamlVec2(body["m_CellSize"], [100, 100]),
      startCorner: yamlNumber(body["m_StartCorner"]),
      startAxis: yamlNumber(body["m_StartAxis"]),
      constraint: yamlNumber(body["m_Constraint"]),
      constraintCount: yamlNumber(body["m_ConstraintCount"], 2),
    };
  }
  return {
    kind,
    padding,
    alignment,
    spacing: yamlNumber(body["m_Spacing"]),
    childControl: [yamlFlag(body["m_ChildControlWidth"], true), yamlFlag(body["m_ChildControlHeight"], true)],
    childForceExpand: [yamlFlag(body["m_ChildForceExpandWidth"], true), yamlFlag(body["m_ChildForceExpandHeight"], true)],
    reverseArrangement: yamlFlag(body["m_ReverseArrangement"], false),
  };
}

function hierarchy(scene: readonly UnityYamlDocument[]): Map<number, RawNode> {
  const transforms = new Map<number, UnityYamlDocument>();
  const nodes = new Map<number, RawNode>();
  for (const document of scene) {
    if (document.classId === 4 || document.classId === 224) transforms.set(document.fileId, document);
  }
  // A Transform names its father and children as Transforms, while a node is a GameObject, so both are mapped back.
  const ownerOfTransform = new Map<number, number>();
  for (const [fileId, document] of transforms) {
    const owner = yamlPointer(document.body["m_GameObject"]);
    if (owner) ownerOfTransform.set(fileId, owner.fileId);
  }
  for (const document of scene) {
    if (document.classId !== 1) continue;
    const body = document.body;
    const transform = [...transforms.values()].find((entry) => {
      const owner = yamlPointer(entry.body["m_GameObject"]);
      return owner?.fileId === document.fileId;
    });
    const components: { classId: number; fileId: number }[] = [];
    for (const entry of yamlList(body["m_Component"])) {
      const component = yamlObject(entry)?.["component"];
      const pointer = yamlPointer(component);
      if (pointer) components.push({ classId: 0, fileId: pointer.fileId });
    }
    const father = transform ? yamlPointer(transform.body["m_Father"]) : null;
    const children = transform
      ? yamlList(transform.body["m_Children"])
          .map((entry) => ownerOfTransform.get(yamlPointer(entry)?.fileId ?? 0) ?? 0)
          .filter((id) => id !== 0)
      : [];
    nodes.set(document.fileId, {
      name: yamlString(body["m_Name"]) || `GameObject ${document.fileId}`,
      fileId: document.fileId,
      active: body["m_IsActive"] === 1 || body["m_IsActive"] === "1" || body["m_IsActive"] === undefined,
      layer: yamlNumber(body["m_Layer"]),
      tag: yamlString(body["m_TagString"], "Untagged"),
      isStatic: yamlNumber(body["m_StaticEditorFlags"]) !== 0,
      transform: transformFrom(transform),
      parent: father ? (ownerOfTransform.get(father.fileId) ?? null) : null,
      children,
      components,
    });
  }
  return nodes;
}

/** The curves of an `.anim` document: each float curve names its attribute, its path and its keyframes. */
function clipCurvesFromYaml(body: Record<string, YamlValue>): ClipCurve[] {
  const curves: ClipCurve[] = [];
  for (const entry of yamlList(body["m_FloatCurves"])) {
    const curve = yamlObject(entry);
    if (!curve) continue;
    const frames = yamlObject(curve["curve"]);
    const times: number[] = [];
    const values: number[] = [];
    for (const raw of yamlList(frames?.["m_Curve"])) {
      const frame = yamlObject(raw);
      if (!frame) continue;
      times.push(yamlNumber(frame["time"]));
      values.push(yamlNumber(frame["value"]));
    }
    curves.push({ property: yamlString(curve["attribute"]), path: yamlString(curve["path"]), times, values });
  }
  return curves;
}

function classOfDocument(scene: readonly UnityYamlDocument[], fileId: number): number {
  return scene.find((document) => document.fileId === fileId)?.classId ?? 0;
}

/** Read one `.mat` asset (or a material inside the scene) into the shared material shape. */
function readProjectMaterial(path: string, document: UnityYamlDocument, project: Project): UnityMaterial {
  const body = document.body;
  const shaderPointer = yamlPointer(body["m_Shader"]);
  let shaderName = "";
  if (shaderPointer?.guid) shaderName = BUILT_IN_GUIDS[shaderPointer.guid] ? "" : project.pathOf(shaderPointer.guid)?.replace(/^.*\//, "").replace(/\.shader$/i, "").replace(/\.shadergraph$/i, "") ?? "";
  const saved = yamlObject(body["m_SavedProperties"]) ?? body;
  const texEnvs = new Map<string, { texture: string; scale: [number, number]; offset: [number, number] }>();
  for (const entry of yamlList(saved["m_TexEnvs"])) {
    const pair = yamlObject(entry);
    const name = yamlString(pair?.["first"]?.["name" as never] ?? yamlObject(pair?.["first"])?.["name"]);
    const second = yamlObject(pair?.["second"]) ?? {};
    const texture = yamlPointer(second["m_Texture"]);
    const scale = yamlObject(second["m_Scale"]);
    const offset = yamlObject(second["m_Offset"]);
    if (!name) continue;
    texEnvs.set(name, {
      texture: texture?.guid ?? "",
      scale: [yamlNumber(scale?.["x"], 1), yamlNumber(scale?.["y"], 1)],
      offset: [yamlNumber(offset?.["x"], 0), yamlNumber(offset?.["y"], 0)],
    });
  }
  const floats = new Map<string, number>();
  for (const entry of yamlList(saved["m_Floats"])) {
    const pair = yamlObject(entry);
    const name = yamlString(yamlObject(pair?.["first"])?.["name"]);
    if (name) floats.set(name, yamlNumber(yamlObject(pair?.["second"])?.["value"]));
  }
  const colours = new Map<string, [number, number, number, number]>();
  for (const entry of yamlList(saved["m_Colors"])) {
    const pair = yamlObject(entry);
    const name = yamlString(yamlObject(pair?.["first"])?.["name"]);
    const value = yamlObject(pair?.["second"]);
    if (name && value)
      colours.set(name, [yamlNumber(value["r"], 1), yamlNumber(value["g"], 1), yamlNumber(value["b"], 1), yamlNumber(value["a"], 1)]);
  }
  const albedo = [...texEnvs.entries()].find(([name]) => ["_MainTex", "_BaseMap", "_BaseColorMap", "_Albedo"].includes(name));
  const normal = [...texEnvs.entries()].find(([name]) => ["_BumpMap", "_NormalMap"].includes(name));
  const colour = colours.get("_Color") ?? colours.get("_BaseColor") ?? [1, 1, 1, 1];
  const mode = floats.get("_Mode") ?? -1;
  const surface = floats.get("_Surface") ?? -1;
  const alphaClip = floats.get("_AlphaClip") ?? 0;
  const transparency = mode === 1 ? "cutout" : mode === 2 || mode === 3 ? "blend" : surface >= 1 ? "blend" : alphaClip >= 0.5 ? "cutout" : "opaque";
  const cull = floats.get("_Cull") ?? floats.get("_CullMode") ?? 2;
  const family = shaderName.toLowerCase();
  const mapped =
    !shaderName ||
    family === "standard" ||
    family.includes("lit") ||
    family.includes("unlit") ||
    family.includes("toon");
  return {
    name: yamlString(body["m_Name"]) || path.replace(/^.*\//, "").replace(/\.mat$/i, ""),
    shader: shaderName || "Standard",
    color: colour,
    albedo: null,
    albedoProperty: albedo?.[0] ?? "",
    normalMap: null,
    emission: null,
    emissionMap: null,
    tiling: albedo?.[1].scale ?? [1, 1],
    offset: albedo?.[1].offset ?? [0, 0],
    transparency: transparency as UnityMaterial["transparency"],
    cutoff: floats.get("_Cutoff") ?? floats.get("_AlphaCutoff") ?? 0.5,
    cull: cull === 0 ? "none" : cull === 1 ? "front" : "back",
    metallic: floats.get("_Metallic") ?? 0,
    smoothness: floats.get("_Smoothness") ?? floats.get("_Glossiness") ?? 0.5,
    mapped,
    note: mapped ? "" : `the shader “${shaderName}” has no mapping; the material keeps its albedo and tint`,
    _albedoGuid: albedo?.[1].texture ?? "",
    _normalGuid: normal?.[1].texture ?? "",
  } as UnityMaterial;
}

/**
 * Read a project folder into the scene model, as steps.
 *
 * Yield points sit before the object loop, every `sliceSize` objects inside it, and inside the GLB build, so a driver
 * either runs the whole read at once or waits between slices and lets the editor paint.
 */
function* importUnityProjectSteps(
  files: readonly ProjectFile[],
  options: ProjectOptions,
  sliceSize: number,
): Generator<void, ProjectImport, void> {
  try {
    const project = new Project(files);
    const scenes = [...project.files.keys()].filter((path) => path.toLowerCase().endsWith(".unity"));
    const scenePath = options.scene ?? scenes.find((path) => !path.startsWith("Packages/")) ?? scenes[0];
    if (!scenePath)
      return { ok: false, message: "This folder holds no .unity scene. Choose the folder that contains Assets/." };
    const scene = project.documentsOf(scenePath);
    if (!scene.length)
      return { ok: false, message: `${scenePath} has no Unity documents in it; the file may be binary or empty.` };
    const raw = hierarchy(scene);
    if (!raw.size)
      return { ok: false, message: `${scenePath} holds no GameObject; the scene may keep its objects in a prefab.` };
    // The folder's scene is parsed; the objects stage below walks what it holds.
    options.onProgress?.("read", project.files.size, project.files.size);

    // World transforms, from the same chain the bundle path uses.
    const world = new Map<number, Mat4>();
    const resolve = (id: number, seen = new Set<number>()): Mat4 => {
      const known = world.get(id);
      if (known) return known;
      const node = raw.get(id);
      if (!node || seen.has(id)) return matrixFromTransform(IDENTITY);
      seen.add(id);
      const local = matrixFromTransform(node.transform);
      const parent = node.parent === null ? null : resolve(node.parent, seen);
      const matrix = parent ? multiply(parent, local) : local;
      world.set(id, matrix);
      return matrix;
    };
    for (const id of raw.keys()) resolve(id);
    const pathById = new Map<number, string>();
    const pathFor = (id: number): string => {
      const known = pathById.get(id);
      if (known) return known;
      const node = raw.get(id);
      if (!node) return "";
      const path = node.parent === null ? node.name : pathOf(pathFor(node.parent), node.name);
      pathById.set(id, path);
      return path;
    };
    const objects: SceneObject[] = [...raw.values()].map((node) => ({
      id: node.fileId,
      name: node.name,
      path: pathFor(node.fileId),
      parent: node.parent,
      children: node.children,
      transform: node.transform,
      world: world.get(node.fileId) ?? matrixFromTransform(IDENTITY),
      active: node.active,
      layer: node.layer,
      tag: node.tag,
      isStatic: node.isStatic,
      components: node.components.map((component) => {
        const classId = classOfDocument(scene, component.fileId);
        return `Class ${classId}`;
      }),
    }));

    const meshes = new Map<string, UnityMesh>();
    const meshByGuid = new Map<string, string>();
    const materials = new Map<string, UnityMaterial>();
    const materialTextures = new Map<string, { albedo: string | null; normal: string | null; emission: string | null }>();
    const textures = new Map<string, SceneTexture>();
    const instances: SceneMeshInstance[] = [];
    const colliders: SceneCollider[] = [];
    const lights: SceneLight[] = [];
    const audio: SceneAudioSource[] = [];
    const clips: SceneAnimationClip[] = [];
    const animators: SceneAnimator[] = [];
    const uiElements: SceneUiElement[] = [];
    const uiLayouts = new Map<number, SceneUiLayoutGroup>();
    const missing = project.missing;

    const textureByGuid = (guid: string): string | null => {
      if (!guid) return null;
      const known = [...textures.entries()].find(([, value]) => value.name === guid)?.[0];
      if (known) return known;
      const path = project.pathOf(guid);
      if (!path) {
        if (BUILT_IN_GUIDS[guid]) return null;
        missing.push({ path: guid, kind: "texture", reason: "The material names a texture GUID that no .meta in this folder declares." });
        return null;
      }
      const bytes = project.files.get(path);
      if (!bytes) return null;
      if (path.toLowerCase().endsWith(".png")) {
        const size = pngSize(bytes);
        if (!size) {
          missing.push({ path, kind: "texture", reason: "This file starts with no PNG header." });
          return null;
        }
        const key = path;
        textures.set(key, { key, name: path.replace(/^.*\//, ""), path, png: bytes.slice(), width: size.width, height: size.height, format: "PNG (as authored)" });
        return key;
      }
      if (path.toLowerCase().endsWith(".tga")) {
        const read = readTga(bytes);
        if ("error" in read) {
          missing.push({ path, kind: "texture", reason: read.error });
          return null;
        }
        const key = path;
        textures.set(key, { key, name: path.replace(/^.*\//, ""), path, png: read.png, width: read.width, height: read.height, format: "TGA" });
        return key;
      }
      if (path.toLowerCase().endsWith(".psd")) {
        missing.push({ path, kind: "texture", reason: "The source artwork is a .psd; Unity builds a platform copy that is not in this folder." });
        return null;
      }
      missing.push({ path, kind: "texture", reason: "This build reads PNG and TGA textures in a project folder." });
      return null;
    };

    const materialByPath = (path: string): string | null => {
      const known = materials.get(path);
      if (known && materialTextures.has(path)) return path;
      const document = project.documentsOf(path).find((entry) => entry.classId === 21);
      if (!document) {
        missing.push({ path, kind: "material", reason: "This file holds no Material document." });
        return null;
      }
      const material = readProjectMaterial(path, document, project);
      const albedoGuid = (material as unknown as { _albedoGuid?: string })._albedoGuid ?? "";
      const normalGuid = (material as unknown as { _normalGuid?: string })._normalGuid ?? "";
      const albedo = textureByGuid(albedoGuid);
      const normal = textureByGuid(normalGuid);
      materials.set(path, material);
      materialTextures.set(path, { albedo, normal, emission: null });
      return path;
    };

    const meshByPath = (path: string, nameHint: string): { key: string; mesh: UnityMesh } | null => {
      const known = meshByGuid.get(path);
      if (known) {
        const mesh = meshes.get(known);
        return mesh ? { key: known, mesh } : null;
      }
      const bytes = project.files.get(path);
      if (!bytes) return null;
      const lower = path.toLowerCase();
      let mesh: UnityMesh | null = null;
      if (lower.endsWith(".obj")) {
        try {
          mesh = readObjMesh(decoder.decode(bytes), nameHint);
        } catch (error) {
          missing.push({ path, kind: "mesh", reason: error instanceof Error ? error.message : String(error) });
          return null;
        }
      } else if (lower.endsWith(".fbx") || lower.endsWith(".glb") || lower.endsWith(".gltf") || lower.endsWith(".dae")) {
        if (!options.model) {
          missing.push({
            path,
            kind: "mesh",
            reason: "This model needs the editor's own model reader; the import was called without one.",
          });
          return null;
        }
        mesh = options.model({ path, bytes, name: nameHint });
        if (!mesh) {
          missing.push({ path, kind: "mesh", reason: "The editor's model reader could not read this file." });
          return null;
        }
      } else {
        missing.push({ path, kind: "mesh", reason: "This build reads .obj itself and .fbx/.glb through the editor's model reader." });
        return null;
      }
      meshByGuid.set(path, path);
      meshes.set(path, mesh);
      return { key: path, mesh };
    };

    yield;
    let objectsDone = 0;
    for (const [id, node] of raw) {
      objectsDone += 1;
      if (objectsDone % 64 === 0 || objectsDone === raw.size) options.onProgress?.("objects", objectsDone, raw.size);
      if (sliceSize > 0 && objectsDone % sliceSize === 0) yield;
      if (!node.active) continue;
      const objectPath = pathFor(id);
      const matrix = world.get(id) ?? matrixFromTransform(IDENTITY);
      const renderer = node.components.find((component) => [23, 25, 137].includes(classOfDocument(scene, component.fileId)));
      const filter = node.components.find((component) => classOfDocument(scene, component.fileId) === 33);
      if (renderer && filter) {
        const filterDocument = scene.find((document) => document.fileId === filter.fileId);
        const meshPointer = yamlPointer(filterDocument?.body["m_Mesh"]);
        const rendererDocument = scene.find((document) => document.fileId === renderer.fileId);
        const materialKeys: string[] = [];
        for (const entry of yamlList(rendererDocument?.body["m_Materials"])) {
          const pointer = yamlPointer(entry);
          if (!pointer) {
            materialKeys.push("");
            continue;
          }
          const path = pointer.guid ? project.pathOf(pointer.guid) : null;
          if (!path) {
            missing.push({
              path: `${objectPath} → material ${pointer.guid || pointer.fileId}`,
              kind: "material",
              reason: BUILT_IN_GUIDS[pointer.guid] ? `The material is one of ${BUILT_IN_GUIDS[pointer.guid]}, which a project does not contain.` : "No .meta in this folder declares this material.",
            });
            materialKeys.push("");
            continue;
          }
          materialKeys.push(materialByPath(path) ?? "");
        }
        if (meshPointer) {
          const path = meshPointer.guid ? project.pathOf(meshPointer.guid) : null;
          if (!path) {
            missing.push({
              path: `${objectPath} → mesh`,
              kind: "mesh",
              reason: BUILT_IN_GUIDS[meshPointer.guid]
                ? `The mesh is one of ${BUILT_IN_GUIDS[meshPointer.guid]}, which a project does not contain.`
                : `No .meta in this folder declares mesh GUID ${meshPointer.guid || meshPointer.fileId}.`,
            });
          } else {
            const resolved = meshByPath(path, node.name);
            if (resolved)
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
          }
        }
      }
      for (const component of node.components) {
        const classId = classOfDocument(scene, component.fileId);
        const document = scene.find((entry) => entry.fileId === component.fileId);
        if (!document) continue;
        const body = document.body;
        if ([65, 135, 136, 64, 154].includes(classId)) {
          const center = yamlObject(body["m_Center"]);
          const size = yamlObject(body["m_Size"]);
          const meshPointer = yamlPointer(body["m_Mesh"]);
          const meshPath = meshPointer?.guid ? project.pathOf(meshPointer.guid) : null;
          colliders.push({
            kind: classId === 65 ? "box" : classId === 135 ? "sphere" : classId === 136 ? "capsule" : classId === 154 ? "terrain" : "mesh",
            object: id,
            objectPath,
            center: [yamlNumber(center?.["x"]), yamlNumber(center?.["y"]), yamlNumber(center?.["z"])],
            size: [yamlNumber(size?.["x"], 1), yamlNumber(size?.["y"], 1), yamlNumber(size?.["z"], 1)],
            radius: yamlNumber(body["m_Radius"], 0.5),
            height: yamlNumber(body["m_Height"], 2),
            direction: yamlNumber(body["m_Direction"], 1),
            mesh: meshPath ? (meshByPath(meshPath, node.name)?.key ?? null) : null,
            convex: body["m_Convex"] === 1,
            enabled: body["m_Enabled"] !== 0,
          });
        } else if (classId === 108) {
          const colour = yamlObject(body["m_Color"]);
          const position = transformPoint(matrix, [0, 0, 0]);
          const forward = transformPoint(matrix, [0, 0, 1]);
          const type = yamlNumber(body["m_Type"], 1);
          lights.push({
            kind: type === 1 ? "directional" : type === 2 ? "point" : type === 0 ? "spot" : "unknown",
            object: id,
            objectPath,
            color: [yamlNumber(colour?.["r"], 1), yamlNumber(colour?.["g"], 1), yamlNumber(colour?.["b"], 1)],
            intensity: yamlNumber(body["m_Intensity"], 1),
            range: yamlNumber(body["m_Range"], 10),
            spotAngle: yamlNumber(body["m_SpotAngle"], 30),
            innerSpotAngle: yamlNumber(body["m_InnerSpotAngle"], 21.8),
            shadows: `${yamlNumber(body["m_Shadows"], 0)}`,
            worldPosition: position,
            worldForward: [forward[0] - position[0], forward[1] - position[1], forward[2] - position[2]],
          });
        } else if (classId === 82) {
          const clipPointer = yamlPointer(body["m_audioClip"] ?? body["m_AudioClip"]);
          const clipPath = clipPointer?.guid ? project.pathOf(clipPointer.guid) : null;
          // A project folder holds the source `.wav`, so the clip is decoded here and keeps its own samples.
          let clipWav: Uint8Array | null = null;
          let clipSeconds = 0;
          let clipFormat = "";
          if (clipPath) {
            const clipBytes = project.files.get(clipPath);
            if (clipBytes && clipPath.toLowerCase().endsWith(".wav")) {
              const read = readWav(clipBytes);
              if (read.ok) {
                clipWav = read.audio.wav;
                clipSeconds = read.audio.seconds;
                clipFormat = read.audio.format;
              } else {
                clipFormat = "not decoded";
                missing.push({ path: clipPath, kind: "audio", reason: read.reason });
              }
            } else {
              clipFormat = clipPath.replace(/^.*\./, "").toUpperCase() || "not decoded";
              missing.push({
                path: clipPath,
                kind: "audio",
                reason: "This build decodes .wav clips in a project folder; this clip is listed by name.",
              });
            }
          }
          audio.push({
            object: id,
            objectPath,
            clip: clipPath ? clipPath.replace(/^.*\//, "") : "",
            clipWav,
            clipSeconds,
            clipFormat,
            volume: yamlNumber(body["m_Volume"], 1),
            pitch: yamlNumber(body["m_Pitch"], 1),
            loop: body["m_Loop"] === 1,
            playOnAwake: body["m_PlayOnAwake"] !== 0,
            minDistance: yamlNumber(body["m_MinDistance"], 1),
            maxDistance: yamlNumber(body["m_MaxDistance"], 500),
            spatial: body["m_Spatialize"] !== 0,
            worldPosition: transformPoint(matrix, [0, 0, 0]),
          });
        } else if (classId === 95) {
          animators.push({ object: id, objectPath, controller: yamlString(yamlPointer(body["m_Controller"])?.guid ?? ""), clips: [], parameters: [] });
        }
      }
    }

    // UI: one element per RectTransform or Canvas object, with its anchors, pivot, scale and rotation, and the layout
    // group on it when one of the three solved kinds is present.
    for (const [id, node] of raw) {
      if (!node.active) continue;
      const objectPath = pathFor(id);
      const documents = node.components
        .map((component) => scene.find((entry) => entry.fileId === component.fileId))
        .filter((document): document is UnityYamlDocument => document !== undefined);
      const canvasDocument = documents.find((document) => document.classId === 223);
      const rectDocument = documents.find((document) => document.classId === 224);
      if (!canvasDocument && !rectDocument) continue;
      const rect = rectDocument ? rectFromYaml(rectDocument.body) : undefined;
      const sizeDelta = rect?.sizeDelta ?? ([0, 0] as const);
      const anchoredPosition = rect?.anchoredPosition ?? ([0, 0] as const);
      uiElements.push({
        kind: canvasDocument ? "canvas" : "panel",
        object: id,
        objectPath,
        text: "",
        size: [sizeDelta[0], sizeDelta[1]],
        position: [anchoredPosition[0], anchoredPosition[1]],
        texture: "",
        note: canvasDocument
          ? `Canvas, render mode ${yamlNumber(canvasDocument.body["m_RenderMode"], 0)}; its layout is solved, its drawing is not reproduced`
          : "RectTransform layout",
        ...(rect ? { rect } : {}),
      });
      for (const document of documents) {
        if (document.classId !== 114) continue;
        const name = projectMonoName(document, project);
        if (!name) continue;
        const groupKind = layoutGroupKind(name);
        if (groupKind) {
          if (rect) uiLayouts.set(id, layoutFromYaml(groupKind, document.body));
          else
            missing.push({
              path: `${objectPath} → ${name}`,
              kind: "ui",
              reason: `The ${name} sits on an object with no RectTransform, so its children are not laid out.`,
            });
        } else if (isUiLayoutAuxiliary(name)) {
          missing.push({
            path: `${objectPath} → ${name}`,
            kind: "ui",
            reason: `${name} is not applied; only RectTransform anchors, pivots and the Horizontal, Vertical and Grid layout groups are solved.`,
          });
        }
      }
    }

    // Animation clips are `.anim` assets or a clip inside the scene; both are listed by name.
    for (const path of project.files.keys()) {
      if (!path.toLowerCase().endsWith(".anim")) continue;
      const document = project.documentsOf(path).find((entry) => entry.classId === 74);
      if (!document) continue;
      const curves = clipCurvesFromYaml(document.body);
      const motion = describeMotion(curves, 0);
      clips.push({
        key: path,
        name: yamlString(document.body["m_Name"]) || path.replace(/^.*\//, ""),
        length: 0,
        sampleRate: yamlNumber(document.body["m_SampleRate"], 60),
        curves: yamlList(document.body["m_FloatCurves"]).length,
        motion: motion.motion,
        note: motion.note,
      });
    }

    // The scene's own environment: RenderSettings, LightmapSettings and the probes, read from their documents.
    const environmentParts: Partial<SceneEnvironment>[] = [];
    const environmentNotes: string[] = [];
    const probeList: SceneReflectionProbe[] = [];
    let probePositions = 0;
    for (const document of scene) {
      const body = document.body;
      const colour = (name: string): Vec3 => {
        const value = yamlObject(body[name]);
        return [yamlNumber(value?.["r"]), yamlNumber(value?.["g"]), yamlNumber(value?.["b"])];
      };
      if (document.classId === 104) {
        const skyboxGuid = yamlPointer(body["m_SkyboxMaterial"])?.guid ?? "";
        const mode = yamlNumber(body["m_AmbientMode"], -1);
        const fogMode = yamlNumber(body["m_FogMode"], 0);
        environmentParts.push({
          skyboxMaterial: skyboxGuid ? project.pathOf(skyboxGuid) ?? skyboxGuid : "",
          ambientMode: mode === 0 ? "skybox" : mode === 1 ? "trilight" : mode === 3 ? "flat" : mode >= 0 ? `mode ${mode}` : "",
          ambient: colour("m_AmbientSkyColor"),
          fog: body["m_Fog"] === 1,
          fogColor: colour("m_FogColor"),
          fogMode: fogMode === 1 ? "linear" : fogMode === 2 ? "exponential" : fogMode === 3 ? "exponential squared" : "",
          fogDensity: yamlNumber(body["m_FogDensity"]),
        });
        if (mode === 1) environmentNotes.push("Ambient light is a three-colour gradient; Penteract has one ambient colour, so the sky colour is used.");
        if (skyboxGuid) environmentNotes.push("The skybox is a material; Penteract's sky is its own, so the material is kept by path and listed.");
      } else if (document.classId === 157) {
        const atlases = yamlList(body["m_Lightmaps"]).length;
        environmentParts.push({ lightmaps: atlases });
        environmentNotes.push(atlases ? `${atlases} baked lightmap atlas(es) listed; Penteract re-lights the map instead of baking the atlas.` : "The scene has no baked lightmap.");
      } else if (document.classId === 215) {
        const size = yamlObject(body["m_Size"]);
        probeList.push({
          path: `${scenePath}`,
          size: [yamlNumber(size?.["x"], 1), yamlNumber(size?.["y"], 1), yamlNumber(size?.["z"], 1)],
          resolution: yamlNumber(body["m_Resolution"], 128),
          importance: yamlNumber(body["m_Importance"]),
        });
        environmentNotes.push("A reflection probe is listed with its box; Penteract's reflections are its own.");
      } else if (document.classId === 220) {
        probePositions += Math.floor(yamlList(body["m_SourcePositions"]).length / 3);
      }
    }
    environmentParts.push({ reflectionProbes: probeList, lightProbes: probePositions });
    if (probePositions) environmentNotes.push(`${probePositions} light probe position(s) kept by count; Penteract has no probe volume, so the count is listed.`);

    const assets: SceneAssets = { meshes, materials, textures, materialTextures };
    const name = options.name || raw.values().next().value?.name || scenePath.replace(/^.*\//, "").replace(/\.unity$/, "");
    const built: UnityScene = {
      name,
      unityVersion: "",
      source: scenePath,
      objects,
      instances,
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
        new Map(),
        {
          childrenOf: (objectId) => raw.get(objectId)?.children ?? null,
          onIssue: (issue) => missing.push({ path: issue.path, kind: "ui", reason: issue.reason }),
        },
      ),
      environment: mergeEnvironment(environmentParts, environmentNotes),
      assets,
    };
    options.onProgress?.("mesh", 0, Math.max(1, built.instances.length));
    const glb = yield* buildSceneGlbSteps(built, { name, maxTriangles: options.maxTriangles });
    options.onProgress?.("mesh", Math.max(1, built.instances.length), Math.max(1, built.instances.length));
    options.onProgress?.("ready", 1, 1);
    const scripts = [...project.files.keys()]
      .filter((path) => path.toLowerCase().endsWith(".cs"))
      .map((path) => path.replace(/^.*\//, "").replace(/\.cs$/i, ""));
    const report = buildReport(built, glb, {
      source: scenePath,
      bundleFormat: null,
      serializedFiles: 0,
      objects: scene.length,
      scripts,
      missing,
      // A project folder has no packed texture to clamp, so there is nothing to note here yet.
      notes: [],
    });
    return { ok: true, scene: built, glb, report };
  } catch (error) {
    if (error instanceof UnityFormatError) return { ok: false, message: error.message };
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The options a sliced project read takes on top of the plain ones. */
export interface ProjectSlicedOptions extends ProjectOptions {
  readonly sliceSize?: number;
  readonly pause?: () => Promise<void>;
}

function projectFailure(error: unknown): ProjectImport {
  if (error instanceof UnityFormatError) return { ok: false, message: error.message };
  return { ok: false, message: error instanceof Error ? error.message : String(error) };
}

/** Read a project folder without pausing between steps. */
export function importUnityProject(files: readonly ProjectFile[], options: ProjectOptions = {}): ProjectImport {
  try {
    const steps = importUnityProjectSteps(files, options, 0);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  } catch (error) {
    return projectFailure(error);
  }
}

/**
 * The same read in slices: after every slice the caller gets a turn, so a big project moves its progress line through
 * `read`, `objects`, `mesh` and `ready` without holding one frame for the whole bake. A slice that throws is a failed
 * import with that throw's message, and nothing is applied, because the caller only sees a finished scene or a failure.
 */
export async function importUnityProjectSliced(
  files: readonly ProjectFile[],
  options: ProjectSlicedOptions = {},
): Promise<ProjectImport> {
  const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  try {
    const steps = importUnityProjectSteps(files, options, Math.max(1, Math.round(options.sliceSize ?? 256)));
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await pause();
    }
  } catch (error) {
    return projectFailure(error);
  }
}

/** A listing of a folder's files, for a caller that has a `FileList` or a recursive directory read. */
export function projectFiles(entries: readonly { path: string; bytes: Uint8Array }[]): ProjectFile[] {
  return entries.map((entry) => ({ path: entry.path.replace(/\\/g, "/"), bytes: entry.bytes }));
}

export type { YamlValue };
