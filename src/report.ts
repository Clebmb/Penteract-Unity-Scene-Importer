/**
 * Penteract Unity Scene Importer — one report for both sources.
 *
 * The report is the honest half of the import: what came in, what did not, and why. It is built once from the scene and
 * the GLB, so a bundle and a project folder are described by the same rows and a person can compare two imports.
 */
import type { GlbBuild } from "./glb";
import { unmappedShaders } from "./materials";
import { PERSON_HEIGHT_UNITS, sceneBounds, type UnityScene, type Vec3 } from "./scene";

/** One thing the import could not bring in, with its full path and one sentence. */
export interface UnityMissing {
  readonly path: string;
  readonly kind: "mesh" | "material" | "texture" | "audio" | "shader" | "script" | "collider" | "animation" | "ui" | "external";
  readonly reason: string;
}

export interface UnityImportReport {
  readonly source: string;
  readonly bundleFormat: number | null;
  readonly unityVersion: string;
  readonly serializedFiles: number;
  readonly objects: number;
  readonly gameObjects: number;
  readonly meshes: number;
  readonly triangles: number;
  readonly materials: number;
  readonly materialsMapped: number;
  readonly texturesDecoded: number;
  readonly texturesMissing: readonly string[];
  readonly colliders: number;
  readonly lights: number;
  readonly audioClips: number;
  readonly audioClipsDecoded: number;
  readonly audioSeconds: number;
  readonly audioSources: number;
  readonly clips: number;
  readonly animators: number;
  readonly ui: number;
  readonly scripts: readonly string[];
  readonly missing: readonly UnityMissing[];
  /** Things that came in but are worth one sentence, such as a texture clamped from HDR to eight bits. */
  readonly notes: readonly string[];
  readonly unmappedShaders: readonly { readonly material: string; readonly shader: string; readonly note: string }[];
  readonly scale: string;
  /** The scene's skybox, ambient, fog, lightmaps and probes, as it declares them. */
  readonly environment?: import("./environment").SceneEnvironment;
  readonly bounds: { readonly min: Vec3; readonly max: Vec3; readonly size: Vec3 };
  readonly drawnTriangles: number;
  readonly glbBytes: number;
}

export interface ReportMeta {
  readonly source: string;
  readonly bundleFormat: number | null;
  readonly serializedFiles: number;
  readonly objects: number;
  readonly scripts: readonly string[];
  readonly missing: readonly UnityMissing[];
  readonly notes: readonly string[];
}

const round = (value: number): string => `${Math.round(value * 100) / 100}`;

/** The scale sentence the wizard prints and the report keeps, so nobody has to guess what “true size” meant. */
export function scaleSentence(bounds: { size: Vec3 }): string {
  return `1 Unity unit is 1 Penteract unit: the scene measures ${round(bounds.size[0])} × ${round(bounds.size[1])} × ${round(bounds.size[2])} units, and a ${PERSON_HEIGHT_UNITS}-unit person stands in it at their real height.`;
}

export function buildReport(scene: UnityScene, glb: GlbBuild, meta: ReportMeta): UnityImportReport {
  const bounds = sceneBounds(scene);
  const materials = [...scene.assets.materials.values()];
  return {
    source: meta.source,
    bundleFormat: meta.bundleFormat,
    unityVersion: scene.unityVersion,
    serializedFiles: meta.serializedFiles,
    objects: meta.objects,
    gameObjects: scene.objects.length,
    meshes: scene.assets.meshes.size,
    triangles: [...scene.assets.meshes.values()].reduce((sum, mesh) => sum + mesh.triangles, 0),
    drawnTriangles: glb.report.triangles,
    glbBytes: glb.bytes.length,
    materials: materials.length,
    materialsMapped: materials.filter((material) => material.mapped).length,
    texturesDecoded: scene.assets.textures.size,
    texturesMissing: meta.missing.filter((entry) => entry.kind === "texture").map((entry) => entry.path),
    colliders: scene.colliders.length,
    lights: scene.lights.length,
    audioClips: new Set(scene.audio.map((source) => source.clip).filter(Boolean)).size,
    audioClipsDecoded: scene.audio.filter((source) => source.clipWav !== null).length,
    audioSeconds: scene.audio.reduce((sum, source) => sum + (source.clipWav ? source.clipSeconds : 0), 0),
    audioSources: scene.audio.length,
    clips: scene.clips.length,
    animators: scene.animators.length,
    ui: scene.ui.length,
    scripts: meta.scripts,
    missing: meta.missing,
    notes: meta.notes,
    unmappedShaders: unmappedShaders(materials).map((material) => ({
      material: material.name,
      shader: material.shader,
      note: material.note,
    })),
    scale: scaleSentence(bounds),
    environment: scene.environment,
    bounds,
  };
}

/** The report as plain text, which is what a person copies out of the dialog. */
export function reportText(report: UnityImportReport): string {
  const lines: string[] = [
    `Unity scene: ${report.source}`,
    `Unity version ${report.unityVersion}${report.bundleFormat === null ? "" : `, bundle format ${report.bundleFormat}`}`,
    `${report.gameObjects} objects, ${report.meshes} meshes, ${report.drawnTriangles} triangles drawn`,
    `${report.materials} materials (${report.materialsMapped} mapped), ${report.texturesDecoded} textures`,
    `${report.colliders} colliders, ${report.lights} lights, ${report.audioSources} audio sources (${report.audioClipsDecoded} with decoded samples, ${round(report.audioSeconds)} seconds), ${report.clips} clips, ${report.ui} UI elements`,
    report.scale,
  ];
  const environment = report.environment;
  if (environment) {
    const colour = (value: readonly [number, number, number]): string => value.map((part) => round(part)).join(", ");
    lines.push(
      `Environment: ambient ${environment.ambientMode || "not set"} (${colour(environment.ambient)}), fog ${
        environment.fog ? `on (${environment.fogMode || "mode not set"}, ${colour(environment.fogColor)}, density ${round(environment.fogDensity)})` : "off"
      }, skybox ${environment.skyboxMaterial || "none"}, ${environment.lightmaps} lightmap atlas(es), ${environment.lightProbes} light probe(s), ${environment.reflectionProbes.length} reflection probe(s).`,
    );
    for (const note of environment.notes) lines.push(`  ${note}`);
  }
  if (report.notes.length) {
    lines.push("", "Notes:");
    for (const note of report.notes) lines.push(`  ${note}`);
  }
  if (report.missing.length) {
    lines.push("", `Missing or listed (${report.missing.length}):`);
    for (const entry of report.missing) lines.push(`  ${entry.kind}: ${entry.path} — ${entry.reason}`);
  }
  if (report.unmappedShaders.length) {
    lines.push("", `Shaders without a mapping (${report.unmappedShaders.length}):`);
    for (const entry of report.unmappedShaders) lines.push(`  ${entry.material}: ${entry.shader} — ${entry.note}`);
  }
  return lines.join("\n");
}

/** A short one-line summary for a plugin panel or a status bar. */
export function reportLine(report: UnityImportReport): string {
  return `${report.gameObjects} objects, ${report.drawnTriangles.toLocaleString("en-US")} triangles, ${report.materials} materials, ${report.texturesDecoded} textures, ${report.missing.length} listed.`;
}
