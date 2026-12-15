/**
 * Penteract Unity Scene Importer — known class layouts for files that strip their type trees.
 *
 * A bundle normally stores a type tree, and then no layout table is needed. A player's own files strip them, which is
 * the case the roadmap calls out: read the object both ways. This table covers the classes a scene needs, in the field
 * order Unity writes them, with the version gates that change that order.
 *
 * The table is deliberately small. A class whose layout changes with every quarter (Mesh) is **not** guessed: a Mesh
 * object with no tree is reported by name and left out, because a wrong vertex offset produces a mesh that looks real
 * and is wrong, which is worse than a line in the report.
 */
import { Cursor, UnityFormatError } from "./binary";
import type { UnityObject, UnityValue } from "./type-tree";
import { UNITY_CLASS } from "./serialized-file";

type Value = UnityValue;

interface Field {
  readonly name: string;
  readonly read: (cursor: Cursor, version: number) => Value;
}

const u8 = (name: string): Field => ({ name, read: (cursor) => cursor.u8(name) });
const i32 = (name: string): Field => ({ name, read: (cursor) => cursor.i32(name) });
const u32 = (name: string): Field => ({ name, read: (cursor) => cursor.u32(name) });
const f32 = (name: string): Field => ({ name, read: (cursor) => cursor.f32(name) });
const bool = (name: string): Field => ({ name, read: (cursor) => cursor.u8(name) !== 0 });
const text = (name: string): Field => ({ name, read: (cursor) => cursor.alignedString(name) });
const bytes = (name: string, count: number | ((version: number) => number)): Field => ({
  name,
  read: (cursor, version) => cursor.take(typeof count === "number" ? count : count(version), name).slice(),
});

const vector3 = (name: string): Field => ({
  name,
  read: (cursor) => ({ x: cursor.f32(), y: cursor.f32(), z: cursor.f32() }),
});
const quaternion = (name: string): Field => ({
  name,
  read: (cursor) => ({ x: cursor.f32(), y: cursor.f32(), z: cursor.f32(), w: cursor.f32() }),
});
const color = (name: string): Field => ({
  name,
  read: (cursor) => ({ r: cursor.f32(), g: cursor.f32(), b: cursor.f32(), a: cursor.f32() }),
});

/** A `PPtr`: an i32 file id and an i64 path id. */
const pptr = (name: string): Field => ({
  name,
  read: (cursor) => ({ m_FileID: cursor.i32(`${name} file`), m_PathID: cursor.i64(`${name} path`) }),
});

/** A `vector<T>`: an i32 count, then the entries. */
function vector(name: string, entry: (cursor: Cursor, index: number) => Value, version = 0): Field {
  void version;
  return {
    name,
    read: (cursor) => {
      const count = cursor.i32(`${name} count`);
      if (count < 0 || count > 1_000_000)
        throw new UnityFormatError(`${name} declares ${count} entries, which is not a count.`);
      const out: Value[] = [];
      for (let index = 0; index < count; index += 1) out.push(entry(cursor, index));
      return out;
    },
  };
}

const pptrVector = (name: string): Field => vector(name, (cursor) => ({ m_FileID: cursor.i32(), m_PathID: cursor.i64() }));

/** `m_Component`: a `vector<pair<unsigned int, PPtr<Component>>>` from Unity 5.5 on. */
const components: Field = {
  name: "m_Component",
  read: (cursor) => {
    const count = cursor.i32("component count");
    if (count < 0 || count > 65_536) throw new UnityFormatError(`A GameObject declares ${count} components.`);
    const out: Value[] = [];
    for (let index = 0; index < count; index += 1) {
      const classId = u32("component class").read(cursor, 0);
      cursor.align(4);
      out.push({ classId, pointer: { m_FileID: cursor.i32(), m_PathID: cursor.i64() } });
    }
    return out;
  },
};

const meshRenderer: readonly Field[] = [
  pptr("m_GameObject"),
  bool("m_Enabled"),
  bytes("m_CastShadows", 1),
  bytes("m_ReceiveShadows", 1),
  bytes("m_DynamicOccludee", 1),
  bytes("m_StaticShadowCaster", 1),
  bytes("m_MotionVectors", 1),
  bytes("m_LightProbeUsage", 1),
  bytes("m_ReflectionProbeUsage", 1),
  bytes("m_RayTracingMode", 1),
  bytes("m_RayTraceProcedural", 1),
  u32("m_RenderingLayerMask"),
  bytes("m_RendererPriority", 4),
  bytes("m_Materials", () => 0),
];

/** A fallback renderer read: the standard Renderer header, then the material list. */
function readRenderer(cursor: Cursor, version: number): UnityObject {
  const object: UnityObject = {};
  for (const field of meshRenderer.slice(0, -1)) object[field.name] = field.read(cursor, version);
  const count = cursor.i32("material count");
  if (count < 0 || count > 65_536) throw new UnityFormatError(`A renderer declares ${count} materials.`);
  const materials: Value[] = [];
  for (let index = 0; index < count; index += 1)
    materials.push({ m_FileID: cursor.i32(), m_PathID: cursor.i64() });
  object["m_Materials"] = materials;
  return object;
}

const LAYOUTS: Readonly<Record<number, { readonly name: string; readonly read: (cursor: Cursor, version: number) => UnityObject }>> = {
  [UNITY_CLASS.gameObject]: {
    name: "GameObject",
    read: (cursor, version) => {
      const object: UnityObject = {};
      object["m_Component"] = components.read(cursor, version);
      object["m_Layer"] = u32("layer").read(cursor, version);
      object["m_Name"] = text("name").read(cursor, version);
      object["m_TagString"] = text("tag").read(cursor, version);
      object["m_Icon"] = pptr("icon").read(cursor, version);
      object["m_NavMeshLayer"] = i32("navmesh layer").read(cursor, version);
      object["m_StaticEditorFlags"] = u32("static flags").read(cursor, version);
      object["m_IsActive"] = u8("active").read(cursor, version) !== 0;
      return object;
    },
  },
  [UNITY_CLASS.transform]: {
    name: "Transform",
    read: (cursor, version) => {
      const object: UnityObject = {};
      object["m_GameObject"] = pptr("game object").read(cursor, version);
      object["m_LocalRotation"] = quaternion("rotation").read(cursor, version);
      object["m_LocalPosition"] = vector3("position").read(cursor, version);
      object["m_LocalScale"] = vector3("scale").read(cursor, version);
      object["m_Children"] = pptrVector("children").read(cursor, version);
      object["m_Father"] = pptr("father").read(cursor, version);
      return object;
    },
  },
  [UNITY_CLASS.meshFilter]: {
    name: "MeshFilter",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Mesh: pptr("mesh").read(cursor, version),
    }),
  },
  [UNITY_CLASS.meshRenderer]: { name: "MeshRenderer", read: readRenderer },
  [UNITY_CLASS.renderer]: { name: "Renderer", read: readRenderer },
  [UNITY_CLASS.boxCollider]: {
    name: "BoxCollider",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Material: pptr("physics material").read(cursor, version),
      m_IncludeLayers: u32("include layers").read(cursor, version),
      m_ExcludeLayers: u32("exclude layers").read(cursor, version),
      m_LayerOverridePriority: i32("layer priority").read(cursor, version),
      m_IsTrigger: bool("trigger").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_Size: vector3("size").read(cursor, version),
      m_Center: vector3("center").read(cursor, version),
    }),
  },
  [UNITY_CLASS.sphereCollider]: {
    name: "SphereCollider",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Material: pptr("physics material").read(cursor, version),
      m_IncludeLayers: u32("include layers").read(cursor, version),
      m_ExcludeLayers: u32("exclude layers").read(cursor, version),
      m_LayerOverridePriority: i32("layer priority").read(cursor, version),
      m_IsTrigger: bool("trigger").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_Radius: f32("radius").read(cursor, version),
      m_Center: vector3("center").read(cursor, version),
    }),
  },
  [UNITY_CLASS.capsuleCollider]: {
    name: "CapsuleCollider",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Material: pptr("physics material").read(cursor, version),
      m_IncludeLayers: u32("include layers").read(cursor, version),
      m_ExcludeLayers: u32("exclude layers").read(cursor, version),
      m_LayerOverridePriority: i32("layer priority").read(cursor, version),
      m_IsTrigger: bool("trigger").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_Radius: f32("radius").read(cursor, version),
      m_Height: f32("height").read(cursor, version),
      m_Direction: i32("direction").read(cursor, version),
      m_Center: vector3("center").read(cursor, version),
    }),
  },
  [UNITY_CLASS.meshCollider]: {
    name: "MeshCollider",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Material: pptr("physics material").read(cursor, version),
      m_IsTrigger: bool("trigger").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_Convex: bool("convex").read(cursor, version),
      m_Mesh: pptr("mesh").read(cursor, version),
    }),
  },
  [UNITY_CLASS.light]: {
    name: "Light",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_Type: i32("type").read(cursor, version),
      m_Color: color("colour").read(cursor, version),
      m_Intensity: f32("intensity").read(cursor, version),
      m_Range: f32("range").read(cursor, version),
      m_SpotAngle: f32("spot angle").read(cursor, version),
      m_InnerSpotAngle: f32("inner spot angle").read(cursor, version),
      m_Shadows: u8("shadows").read(cursor, version),
    }),
  },
  [UNITY_CLASS.audioSource]: {
    name: "AudioSource",
    read: (cursor, version) => ({
      m_GameObject: pptr("game object").read(cursor, version),
      m_Enabled: bool("enabled").read(cursor, version),
      m_AudioClip: pptr("audio clip").read(cursor, version),
      m_PlayOnAwake: bool("play on awake").read(cursor, version),
      m_Volume: f32("volume").read(cursor, version),
      m_Pitch: f32("pitch").read(cursor, version),
      m_Loop: bool("loop").read(cursor, version),
      m_MinDistance: f32("min distance").read(cursor, version),
      m_MaxDistance: f32("max distance").read(cursor, version),
      m_Spatialize: bool("spatial").read(cursor, version),
    }),
  },
  [UNITY_CLASS.monoScript]: {
    name: "MonoScript",
    read: (cursor, version) => ({
      m_Name: text("name").read(cursor, version),
      m_ClassName: text("class").read(cursor, version),
      m_Namespace: text("namespace").read(cursor, version),
      m_AssemblyName: text("assembly").read(cursor, version),
    }),
  },
  [UNITY_CLASS.texture2D]: {
    name: "Texture2D",
    read: (cursor, version) => {
      const object: UnityObject = { m_Name: text("name").read(cursor, version) };
      object["m_ForcedFallbackFormat"] = i32("fallback format").read(cursor, version);
      object["m_DownscaleFallback"] = bool("downscale fallback").read(cursor, version);
      object["m_Width"] = i32("width").read(cursor, version);
      object["m_Height"] = i32("height").read(cursor, version);
      object["m_CompleteImageSize"] = i32("image size").read(cursor, version);
      object["m_TextureFormat"] = i32("format").read(cursor, version);
      object["m_MipCount"] = i32("mip count").read(cursor, version);
      object["m_IsReadable"] = bool("readable").read(cursor, version);
      cursor.skip(1); // m_IsPreProcessed
      object["m_StreamData"] = {
        offset: cursor.u32("stream offset"),
        size: cursor.u32("stream size"),
        path: cursor.alignedString("stream path"),
      };
      object["image data"] = cursor.take(cursor.remaining, "image data").slice();
      return object;
    },
  },
  [UNITY_CLASS.material]: {
    name: "Material",
    read: (cursor, version) => {
      const object: UnityObject = { m_Name: text("name").read(cursor, version) };
      object["m_Shader"] = pptr("shader").read(cursor, version);
      cursor.skip(12); // m_ShaderKeywords[3]
      object["m_LightmapFlags"] = u32("lightmap flags").read(cursor, version);
      object["m_EnableInstancingVariants"] = bool("instancing").read(cursor, version);
      object["m_DoubleSidedGI"] = bool("double sided GI").read(cursor, version);
      object["m_CustomRenderQueue"] = i32("render queue").read(cursor, version);
      return object;
    },
  },
};

export interface KnownLayout {
  readonly className: string;
  readonly read: (cursor: Cursor, version: number) => UnityObject;
}

/** The layout for a class id, or `null` when this table does not cover it. */
export function knownLayout(classId: number): KnownLayout | null {
  const entry = LAYOUTS[classId];
  return entry ? { className: entry.name, read: entry.read } : null;
}

/** The classes this table covers, for a report that says what a stripped file can and cannot give. */
export function coveredClasses(): string[] {
  return Object.values(LAYOUTS).map((entry) => entry.name).sort();
}

/** Read one object by its known layout, refusing a layout that does not consume the object's own size. */
export function readKnownObject(classId: number, version: number, bytes: Uint8Array): UnityObject {
  const layout = knownLayout(classId);
  if (!layout)
    throw new UnityFormatError(
      `This file has no type tree, and Class ${classId} has no known layout in this build (${coveredClasses().join(", ")} do). The object is listed rather than guessed.`,
    );
  const cursor = new Cursor(bytes, { littleEndian: true });
  const object = layout.read(cursor, version);
  // A layout that leaves more than a few padding bytes means the version differs where this table did not expect it.
  if (cursor.remaining > 8)
    throw new UnityFormatError(
      `The known layout for ${layout.className} left ${cursor.remaining} unread bytes of a ${bytes.length}-byte object, so the field order differs in this Unity version. The object is listed rather than decoded into wrong numbers.`,
    );
  return object;
}
