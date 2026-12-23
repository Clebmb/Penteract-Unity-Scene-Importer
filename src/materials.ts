/**
 * Penteract Unity Scene Importer — materials and shaders.
 *
 * A Unity material is a shader plus a property table. Penteract has one lit surface model, so a shader is mapped onto
 * it: the albedo map and tint, the normal map, tiling and offset, transparency, cutout, cull mode, and emission where
 * the shader has it. The mapping is by shader family and property name, never by a guess about the effect.
 *
 * A shader this importer does not know is **not** replaced in silence: the material keeps its own albedo and tint (the
 * closest honest match is Penteract's lit material) and `mapped` is false with the shader's full name in `note`, which
 * the report lists. That is the difference between “we approximated this toon shader” and “the wall turned grey”.
 */
import { arrayField, numberField, objectField, pointerField, stringField, type UnityObject } from "./type-tree";

export type Transparency = "opaque" | "cutout" | "blend";
export type CullMode = "back" | "front" | "none";

export interface UnityMaterialProperty<T> {
  readonly value: T;
}

/** One material as the import holds it, before it becomes a Penteract material record. */
export interface UnityMaterial {
  readonly name: string;
  /** The shader's own name, e.g. `Standard`, `Universal Render Pipeline/Lit`, `VRChat/Mobile/Toon Standard`. */
  readonly shader: string;
  readonly color: readonly [number, number, number, number];
  /** The albedo texture's object reference (a path id), when the material names one. */
  readonly albedo: number | null;
  /** The PPtr file id that goes with the albedo path id, relative to the material's own file. */
  readonly albedoFileId?: number;
  /** The property the albedo came from, e.g. `_MainTex`. A report quotes it. */
  readonly albedoProperty: string;
  readonly normalMap: number | null;
  readonly normalMapFileId?: number;
  readonly emission: readonly [number, number, number] | null;
  readonly emissionMap: number | null;
  readonly emissionMapFileId?: number;
  readonly tiling: readonly [number, number];
  readonly offset: readonly [number, number];
  readonly transparency: Transparency;
  readonly cutoff: number;
  readonly cull: CullMode;
  readonly metallic: number;
  readonly smoothness: number;
  /** False when the shader family was not recognised; the note says which shader it was. */
  readonly mapped: boolean;
  readonly note: string;
}

const ALBEDO_PROPERTIES = ["_MainTex", "_BaseMap", "_BaseColorMap", "_Albedo", "_AlbedoMap", "_Diffuse", "_DiffuseMap", "_Tex"];
const NORMAL_PROPERTIES = ["_BumpMap", "_NormalMap", "_NormalTex"];
const EMISSION_MAP_PROPERTIES = ["_EmissionMap", "_EmissiveColorMap"];
const COLOR_PROPERTIES = ["_Color", "_BaseColor", "_TintColor", "_Tint", "_MainColor"];
const TILING_PROPERTIES = ["_MainTex_ST", "_BaseMap_ST", "_ST"];

function readColor(object: UnityObject | null, fallback: readonly [number, number, number, number]): [number, number, number, number] {
  if (!object) return [fallback[0], fallback[1], fallback[2], fallback[3]];
  // A property sheet wraps the value (`{ value: { r, g, b, a } }`); a bare Color writes the channels directly.
  const source = objectField(object, "value") ?? object;
  if (source !== object) return readColor(source, fallback);
  return [
    numberField(object, "r", fallback[0]),
    numberField(object, "g", fallback[1]),
    numberField(object, "b", fallback[2]),
    numberField(object, "a", fallback[3]),
  ];
}

/**
 * The `m_TexEnvs` / `m_Floats` / `m_Colors` entries, keyed by their property name.
 *
 * A stored type tree writes the name as a plain string (`first: string`), and Unity's YAML writes it as an object
 * (`first: {name: _MainTex}`). Both forms occur, so both are read; neither is guessed from the other.
 */
function propertyIndex(object: UnityObject, key: string, inner: string): Map<string, UnityObject> {
  const index = new Map<string, UnityObject>();
  for (const raw of arrayField(object, key)) {
    if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
    const entry = raw as UnityObject;
    const first = entry["first"];
    const name = typeof first === "string" ? first : stringField(objectField(entry, "first") ?? {}, "name");
    const second = objectField(entry, inner) ?? objectField(entry, "second");
    if (name && second) index.set(name, second);
  }
  return index;
}

interface TexEnv {
  readonly pointer: number | null;
  readonly fileId: number;
  readonly property: string;
  /** A texture entry carries its own scale and offset, which is where Unity keeps them for a shader property. */
  readonly tiling: readonly [number, number] | null;
  readonly offset: readonly [number, number] | null;
}

function texEnv(index: Map<string, UnityObject>, names: readonly string[]): TexEnv {
  for (const name of names) {
    const entry = index.get(name);
    if (!entry) continue;
    const pointer = pointerField(entry, "m_Texture");
    if (!pointer) continue;
    const scale = objectField(entry, "m_Scale");
    const offset = objectField(entry, "m_Offset");
    return {
      pointer: pointer.pathId,
      fileId: pointer.fileId,
      property: name,
      tiling: scale ? [numberField(scale, "x", 1), numberField(scale, "y", 1)] : null,
      offset: offset ? [numberField(offset, "x", 0), numberField(offset, "y", 0)] : null,
    };
  }
  return { pointer: null, fileId: 0, property: "", tiling: null, offset: null };
}

function floatValue(floats: Map<string, UnityObject>, names: readonly string[], fallback: number): number {
  for (const name of names) {
    const entry = floats.get(name);
    if (entry) return numberField(entry, "value", fallback);
  }
  return fallback;
}

function colourValue(colors: Map<string, UnityObject>, names: readonly string[]): [number, number, number, number] | null {
  for (const name of names) {
    const entry = colors.get(name);
    if (entry) return readColor(entry, [1, 1, 1, 1]);
  }
  return null;
}

function scaleOffset(floats: Map<string, UnityObject>): { tiling: [number, number]; offset: [number, number] } {
  for (const name of TILING_PROPERTIES) {
    const entry = floats.get(name);
    if (!entry) continue;
    const x = numberField(entry, "x", 1);
    const y = numberField(entry, "y", 1);
    const z = numberField(entry, "z", 0);
    const w = numberField(entry, "w", 0);
    // A Unity `_MainTex_ST` stores scale in x/y and offset in z/w.
    const looksLikeOffset = (value: number): boolean => Math.abs(value) < 1000 && value !== 0;
    if (looksLikeOffset(z) || looksLikeOffset(w)) return { tiling: [x, y], offset: [z, w] };
    return { tiling: [x, y], offset: [0, 0] };
  }
  return { tiling: [1, 1], offset: [0, 0] };
}

const TOON_HINTS = ["toon", "anime", "cel", "flatkit", "liltoon", "poiyomi", "vrchat/mobile/toon"];
const UNLIT_HINTS = ["unlit", "ui/", "sprites/", "skybox/", "particles/", "legacy shaders/transparent"];

/**
 * Recognise the shader family. The list is deliberately short and named: every recognised family is one this importer
 * was written against, and everything else is reported by its full name.
 */
export function shaderFamily(shader: string): { family: string; mapped: boolean; note: string } {
  const lower = shader.trim().toLowerCase();
  if (!lower) return { family: "unknown", mapped: false, note: "the material names no shader" };
  if (lower === "standard" || lower === "standard (specular setup)")
    return { family: "standard", mapped: true, note: "" };
  if (lower.includes("universal render pipeline/lit") || lower === "urp/lit" || lower.endsWith("urp lit"))
    return { family: "urp-lit", mapped: true, note: "" };
  if (lower.includes("universal render pipeline/simple lit") || lower.includes("universal render pipeline/unlit"))
    return { family: "urp-unlit", mapped: true, note: "" };
  if (lower.includes("hdrp/lit") || lower.includes("high definition render pipeline/lit"))
    return { family: "hdrp-lit", mapped: true, note: "" };
  if (lower.includes("hdrp/unlit")) return { family: "hdrp-unlit", mapped: true, note: "" };
  if (TOON_HINTS.some((hint) => lower.includes(hint))) return { family: "toon", mapped: true, note: "" };
  if (UNLIT_HINTS.some((hint) => lower.includes(hint))) return { family: "unlit", mapped: true, note: "" };
  return {
    family: "unknown",
    mapped: false,
    note: `the shader is “${shader.trim()}”, which this build has no mapping for; the material keeps its albedo and tint`,
  };
}

/**
 * Map one Unity Material object onto Penteract's lit surface.
 *
 * `shaderName` is resolved by the caller, which owns the Shader objects; a material whose shader cannot be resolved
 * passes `""` and is reported that way.
 */
export function readMaterial(object: UnityObject, shaderName: string): UnityMaterial {
  const name = stringField(object, "m_Name");
  const saved = objectField(object, "m_SavedProperties") ?? object;
  const texEnvs = propertyIndex(saved, "m_TexEnvs", "second");
  const floats = propertyIndex(saved, "m_Floats", "second");
  const colors = propertyIndex(saved, "m_Colors", "second");
  const family = shaderFamily(shaderName);
  const albedo = texEnv(texEnvs, family.family === "urp-lit" || family.family === "hdrp-lit" ? [...ALBEDO_PROPERTIES] : ALBEDO_PROPERTIES);
  const normal = texEnv(texEnvs, NORMAL_PROPERTIES);
  const emissionMap = texEnv(texEnvs, EMISSION_MAP_PROPERTIES);
  const color = colourValue(colors, COLOR_PROPERTIES) ?? [1, 1, 1, 1];
  const emissionColor = colourValue(colors, ["_EmissionColor", "_EmissiveColor"]);
  const mode = floatValue(floats, ["_Mode"], -1);
  const surface = floatValue(floats, ["_Surface"], -1);
  const alphaClip = floatValue(floats, ["_AlphaClip"], 0);
  const blend = floatValue(floats, ["_Blend"], -1);
  let transparency: Transparency = "opaque";
  if (family.family === "standard") {
    // Standard's `_Mode`: 0 opaque, 1 cutout, 2 fade, 3 transparent.
    if (mode === 1) transparency = "cutout";
    else if (mode === 2 || mode === 3) transparency = "blend";
  } else if (surface >= 0) {
    // URP and HDRP: `_Surface` 0 opaque, 1 transparent; `_AlphaClip` turns a transparent one into cutout.
    transparency = surface >= 1 ? "blend" : alphaClip >= 0.5 ? "cutout" : "opaque";
  } else if (blend === 1 || blend === 2 || blend === 3) transparency = "blend";
  const cullValue = floatValue(floats, ["_Cull", "_CullMode"], 2);
  // Unity's `_Cull`: 0 off (draw both), 1 front, 2 back.
  const cull: CullMode = cullValue === 0 ? "none" : cullValue === 1 ? "front" : "back";
  // The albedo entry's own scale and offset win; a material that stores them as `_MainTex_ST` still reads them there.
  const fromFloats = scaleOffset(floats);
  const tiling = albedo.tiling ?? fromFloats.tiling;
  const offset = albedo.offset ?? fromFloats.offset;
  const metallic = floatValue(floats, ["_Metallic"], 0);
  const smoothness = floatValue(floats, ["_Smoothness", "_Glossiness"], family.family === "standard" ? 0.5 : 0.5);
  const cutoff = floatValue(floats, ["_Cutoff", "_AlphaCutoff"], 0.5);
  const cutout = family.mapped && transparency === "opaque" && alphaClip >= 0.5;
  return {
    name,
    shader: shaderName,
    color,
    albedo: albedo.pointer,
    albedoFileId: albedo.fileId,
    albedoProperty: albedo.property,
    normalMap: normal.pointer,
    normalMapFileId: normal.fileId,
    emission: emissionColor && (emissionColor[0] > 0 || emissionColor[1] > 0 || emissionColor[2] > 0) ? [emissionColor[0], emissionColor[1], emissionColor[2]] : null,
    emissionMap: emissionMap.pointer,
    emissionMapFileId: emissionMap.fileId,
    tiling,
    offset,
    transparency: cutout ? "cutout" : transparency,
    cutoff,
    cull,
    metallic: Math.min(1, Math.max(0, metallic)),
    smoothness: Math.min(1, Math.max(0, smoothness)),
    mapped: family.mapped,
    note: family.note,
  };
}

/** The Penteract material a Unity material becomes, as the host's material library describes one. */
export interface PenteractMaterialSpec {
  readonly name: string;
  readonly source: { readonly shader: string; readonly mapped: boolean; readonly note: string };
  readonly baseColor: readonly [number, number, number];
  readonly opacity: number;
  readonly doubleSided: boolean;
  readonly alphaCutoff: number | null;
  readonly tiling: readonly [number, number];
  readonly roughness: number;
  readonly metalness: number;
  readonly emissive: readonly [number, number, number] | null;
}

export function penteractMaterial(material: UnityMaterial): PenteractMaterialSpec {
  return {
    name: material.name || "Material",
    source: { shader: material.shader, mapped: material.mapped, note: material.note },
    baseColor: [material.color[0], material.color[1], material.color[2]],
    opacity: material.cull === "none" ? 1 : material.color[3],
    doubleSided: material.cull === "none",
    alphaCutoff: material.transparency === "cutout" ? material.cutoff : null,
    tiling: [material.tiling[0] || 1, material.tiling[1] || 1],
    roughness: 1 - material.smoothness,
    metalness: material.metallic,
    emissive: material.emission,
  };
}

/** Every material the scene uses, with the ones that were approximated named in the report. */
export function unmappedShaders(materials: readonly UnityMaterial[]): UnityMaterial[] {
  return materials.filter((material) => !material.mapped);
}
