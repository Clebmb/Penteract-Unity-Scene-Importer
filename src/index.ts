/**
 * Penteract Unity Scene Importer — the reading core.
 *
 * Two sources, one result: a Unity project folder or a built UnityFS bundle becomes a `UnityScene` at true size, one GLB
 * for its geometry, and a report that names everything that came in and everything that did not.
 *
 *     import { importUnityBundle, importUnityProject, reportText } from "./src/index";
 *     const result = importUnityBundle(bytes);
 *     if (result.ok) console.log(reportText(result.report), result.glb.bytes.length);
 *
 * The core is pure: no DOM, no fetch, no editor state. The host writes the world and the materials, which is what keeps
 * one answer to each question.
 */
export * from "./binary";
export * from "./unityfs";
export * from "./serialized-file";
export * from "./type-tree";
export * from "./mesh";
export * from "./texture";
export * from "./materials";
export * from "./scene";
export * from "./glb";
export * from "./report";
export * from "./import";
export * from "./project";
export * from "./models";
export * from "./yaml";
export { decompressLz4Block, decompressLz4Stream } from "./lz4";
export { encodePng, pngDataUrl, base64 } from "./png";
