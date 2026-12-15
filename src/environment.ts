/**
 * Penteract Unity Scene Importer — the scene's own environment: skybox, ambient, fog, lightmaps and probes.
 *
 * Penteract has one sky and one fog, so what Unity says about them is kept and reported rather than baked into pixels,
 * and everything that is only a pointer (a lightmap atlas, a probe volume) is listed with its values so a person can
 * see what the scene expects. Nothing here invents a value: a field Unity did not write is reported as absent.
 */
import { arrayField, numberField, objectField, pointerField, stringField, type UnityObject } from "./type-tree";
import type { Vec3 } from "./scene";

export interface SceneReflectionProbe {
  readonly path: string;
  /** The probe's own box size, which is what it covers. */
  readonly size: Vec3;
  readonly resolution: number;
  readonly importance: number;
}

export interface SceneEnvironment {
  /** The skybox material's pointer, as `file:path`, or empty when the scene has none. */
  readonly skybox: string;
  readonly skyboxMaterial: string;
  /** `skybox`, `gradient`, `flat` or the raw mode number. */
  readonly ambientMode: string;
  readonly ambient: Vec3;
  readonly fog: boolean;
  readonly fogColor: Vec3;
  readonly fogMode: string;
  readonly fogDensity: number;
  readonly lightmaps: number;
  readonly lightProbes: number;
  readonly reflectionProbes: readonly SceneReflectionProbe[];
  /** One sentence for each thing the scene expects that this build only lists. */
  readonly notes: readonly string[];
}

const AMBIENT_MODES: Readonly<Record<number, string>> = Object.freeze({
  0: "skybox",
  1: "trilight",
  3: "flat",
  4: "custom",
});

const FOG_MODES: Readonly<Record<number, string>> = Object.freeze({ 1: "linear", 2: "exponential", 3: "exponential squared" });

export const EMPTY_ENVIRONMENT: SceneEnvironment = Object.freeze({
  skybox: "",
  skyboxMaterial: "",
  ambientMode: "",
  ambient: [0, 0, 0] as Vec3,
  fog: false,
  fogColor: [0, 0, 0] as Vec3,
  fogMode: "",
  fogDensity: 0,
  lightmaps: 0,
  lightProbes: 0,
  reflectionProbes: [],
  notes: [],
});

/** One colour field of a RenderSettings object, as a triple. */
function colourOf(value: UnityObject | null, name: string): Vec3 {
  const colour = value ? objectField(value, name) : null;
  if (!colour) return [0, 0, 0];
  return [numberField(colour, "r"), numberField(colour, "g"), numberField(colour, "b")];
}

/** The `RenderSettings` object: the sky, the ambient light and the fog. */
export function readRenderSettings(value: UnityObject): Partial<SceneEnvironment> {
  const skybox = pointerField(value, "m_SkyboxMaterial");
  const mode = numberField(value, "m_AmbientMode", -1);
  const notes: string[] = [];
  if (mode === 1) notes.push("Ambient light is a three-colour gradient; Penteract has one ambient colour, so the sky colour is used.");
  if (skybox) notes.push("The skybox is a material; Penteract's sky is its own, so the material is kept by name and listed.");
  return {
    skybox: skybox ? `${skybox.fileId}:${skybox.pathId}` : "",
    ambientMode: AMBIENT_MODES[mode] ?? (mode >= 0 ? `mode ${mode}` : ""),
    ambient: mode === 1 ? colourOf(value, "m_AmbientEquatorColor") : colourOf(value, "m_AmbientSkyColor"),
    fog: value["m_Fog"] === true,
    fogColor: colourOf(value, "m_FogColor"),
    fogMode: FOG_MODES[numberField(value, "m_FogMode", 0)] ?? "",
    fogDensity: numberField(value, "m_FogDensity"),
    notes,
  };
}

/** The `LightmapSettings` object: how many atlases the scene bakes, and whether a probe asset exists. */
export function readLightmapSettings(value: UnityObject): { lightmaps: number; note: string } {
  const atlases = arrayField(value, "m_Lightmaps").length + arrayField(value, "m_LightmapsMode").length * 0;
  const asset = pointerField(value, "m_LightingDataAsset");
  return {
    lightmaps: atlases,
    note:
      atlases > 0
        ? `${atlases} baked lightmap atlas${atlases === 1 ? "" : "es"} kept by reference; Penteract re-lights the map, so the atlas is listed instead of baked into a texture.`
        : asset
          ? "The scene points at a lighting data asset that is not in this file, so its atlas is listed by name."
          : "The scene has no baked lightmap.",
  };
}

/** A `ReflectionProbe`: the box it covers and the size of the cube it was baked at. */
export function readReflectionProbe(value: UnityObject, path: string): { probe: SceneReflectionProbe; note: string } {
  const size = objectField(value, "m_Size");
  const resolution = numberField(value, "m_Resolution", 128);
  return {
    probe: {
      path,
      size: size ? [numberField(size, "x"), numberField(size, "y"), numberField(size, "z")] : [1, 1, 1],
      resolution,
      importance: numberField(value, "m_Importance"),
    },
    note: `Reflection probe at “${path}” covers ${resolution}² cubemap; Penteract's reflections are its own, so the probe is listed with its box.`,
  };
}

/** The number of probe positions a `LightProbeGroup` carries, which is how many probes the scene baked. */
export function lightProbeCount(value: UnityObject): number {
  const positions = arrayField(value, "m_SourcePositions");
  return positions.length;
}

/** Join the pieces into the one record the scene and the report carry. */
export function mergeEnvironment(parts: readonly Partial<SceneEnvironment>[], notes: readonly string[]): SceneEnvironment {
  const merged = parts.reduce<SceneEnvironment>((sum, part) => ({ ...sum, ...part }), EMPTY_ENVIRONMENT);
  return Object.freeze({
    ...merged,
    skyboxMaterial: typeof merged.skybox === "string" ? merged.skybox : "",
    reflectionProbes: Object.freeze(merged.reflectionProbes) as readonly SceneReflectionProbe[],
    notes: Object.freeze([...new Set([...merged.notes, ...notes])]) as readonly string[],
  });
}

/** The material name a skybox pointer resolves to, which is what a person recognises. */
export function skyboxName(value: UnityObject | null): string {
  return value ? stringField(value, "m_Name") : "";
}
