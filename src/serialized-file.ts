/**
 * Penteract Unity Scene Importer — the SerializedFile container.
 *
 * A SerializedFile is the header, the metadata (types, objects, script types, externals) and the object bytes. Field
 * layout, as measured by the format notes this importer was written against:
 *
 * ```
 * versions 17 to 21, header 20 bytes, all big-endian:
 *   u32 metadata size | u32 file size | u32 version | u32 data offset | u8 endian | u8[3] reserved
 * version 22, header 48 bytes, all big-endian:
 *   u32 0 | u32 0 | u32 version | u32 0 | u8 endian | u8[3] | u32 metadata size | u64 file size | u64 data offset | u64 0
 * ```
 *
 * The metadata after the header is in the file's own byte order (little in every file measured). It is: the Unity
 * version, the target platform, the has-type-tree byte, the type table, the object table, the script types, the
 * external files, the reference types (version 20 and later) and a user string.
 *
 * Two consequences are deliberate here. The header is read big-endian even though the metadata may be little-endian,
 * because that is the format. And an object's layout comes from its type tree when the file stores one; a file that
 * strips its trees is read through the known-layout table in `layouts.ts`, and a class that table does not cover is
 * reported by name instead of decoded into wrong numbers.
 */
import { Cursor, UNITY_READ_LIMITS, UnityFormatError } from "./binary";
import { readReferenceStrings, readTypeTree, type TypeTree } from "./type-tree";

export const SERIALIZED_FILE_VERSIONS = [17, 18, 19, 20, 21, 22] as const;

/** Unity's class ids, as far as this importer names them. */
export const UNITY_CLASS = Object.freeze({
  object: 0,
  gameObject: 1,
  component: 2,
  levelGameManager: 3,
  transform: 4,
  timeManager: 5,
  material: 21,
  meshRenderer: 23,
  skinnedMeshRenderer: 137,
  texture: 28,
  texture2D: 28,
  shader: 48,
  textAsset: 49,
  animationClip: 74,
  renderer: 25,
  meshFilter: 33,
  mesh: 43,
  audioClip: 83,
  audioSource: 82,
  monoBehaviour: 114,
  monoScript: 115,
  animator: 95,
  sprite: 213,
  meshCollider: 64,
  boxCollider: 65,
  sphereCollider: 135,
  capsuleCollider: 136,
  light: 108,
  canvas: 223,
  canvasRenderer: 222,
  rectTransform: 224,
  terrainCollider: 154,
  reflectionProbe: 215,
  lightProbeGroup: 220,
  audioListener: 81,
  camera: 20,
  occlusionCullingSettings: 29,
  renderSettings: 104,
  lightmapSettings: 157,
  navMeshSettings: 196,
  prefabInstance: 1001,
  prefab: 1002,
  characterController: 143,
  cloth: 183,
  joint: 162,
  rigidbody: 54,
  skybox: 108,
} as const);

export type UnityClassId = (typeof UNITY_CLASS)[keyof typeof UNITY_CLASS];

export interface SerializedFileHeader {
  readonly version: number;
  readonly metadataSize: number;
  readonly fileSize: number;
  readonly dataOffset: number;
  readonly endianness: "little" | "big";
  /** Where the metadata starts: 20 for versions up to 21, 48 for version 22. */
  readonly metadataStart: number;
}

export interface SerializedType {
  readonly index: number;
  readonly classId: number;
  readonly stripped: boolean;
  readonly scriptTypeIndex: number;
  /** The 16-byte script hash a MonoBehaviour type carries. */
  readonly scriptId: Uint8Array;
  readonly oldTypeHash: Uint8Array;
  readonly tree: TypeTree | null;
  readonly dependencies: readonly number[];
}

export interface SerializedObject {
  /** The object's identity inside its file. */
  readonly pathId: number;
  /** Offset from the data offset. */
  readonly start: number;
  readonly size: number;
  readonly typeIndex: number;
  readonly classId: number;
  readonly type: SerializedType;
}

export interface SerializedScriptType {
  readonly fileIndex: number;
  readonly pathId: number;
}

export interface SerializedExternal {
  readonly path: string;
  readonly guid: Uint8Array;
  readonly type: number;
  /** The file name a bundle node would carry: the last path segment. */
  readonly name: string;
}

export interface SerializedFile {
  readonly header: SerializedFileHeader;
  readonly unityVersion: string;
  readonly targetPlatform: number;
  readonly hasTypeTree: boolean;
  readonly types: readonly SerializedType[];
  readonly objects: readonly SerializedObject[];
  readonly scriptTypes: readonly SerializedScriptType[];
  readonly externals: readonly SerializedExternal[];
  readonly referenceTypes: readonly SerializedType[];
  readonly userInformation: string;
  readonly bytes: Uint8Array;
}

/** Read the header only. The header is big-endian whatever the file's own endianness byte says. */
export function readSerializedHeader(bytes: Uint8Array): SerializedFileHeader {
  if (bytes.length < 20) throw new UnityFormatError(`A SerializedFile needs at least 48 bytes; this one is ${bytes.length}.`);
  const cursor = new Cursor(bytes);
  const legacyMetadataSize = cursor.u32("metadata size");
  const legacyFileSize = cursor.u32("file size");
  const version = cursor.u32("version");
  const legacyDataOffset = cursor.u32("data offset");
  const endianByte = cursor.u8("endianness");
  cursor.skip(3);
  if (version < 17 || version > 22)
    throw new UnityFormatError(
      `This SerializedFile is version ${version}. This build reads versions 17 to 22, whose layouts it was checked against.`,
    );
  const endianness = endianByte === 0 ? "little" : "big";
  let metadataSize = legacyMetadataSize;
  let fileSize = legacyFileSize;
  let dataOffset = legacyDataOffset;
  let metadataStart = 20;
  if (version >= 22) {
    if (bytes.length < 48) throw new UnityFormatError(`A version 22 SerializedFile needs a 48-byte header; this one is ${bytes.length}.`);
    metadataSize = cursor.u32("metadata size");
    fileSize = cursor.u64("file size");
    dataOffset = cursor.u64("data offset");
    cursor.skip(8); // reserved, zero in every file measured
    metadataStart = 48;
  }
  if (metadataSize === 0 || metadataSize > bytes.length)
    throw new UnityFormatError(
      `This SerializedFile says its metadata is ${metadataSize} bytes, which cannot be inside ${bytes.length} bytes.`,
    );
  if (fileSize !== 0 && fileSize > bytes.length)
    throw new UnityFormatError(
      `This SerializedFile says it is ${fileSize} bytes, but only ${bytes.length} are here. The file is truncated.`,
    );
  if (dataOffset < metadataStart || dataOffset > bytes.length)
    throw new UnityFormatError(
      `This SerializedFile's data starts at ${dataOffset}, outside its own ${bytes.length} bytes.`,
    );
  if (metadataStart + metadataSize > dataOffset + 16 && dataOffset !== 0)
    throw new UnityFormatError(
      `This SerializedFile's metadata (${metadataSize} bytes) overruns its data offset ${dataOffset}.`,
    );
  return { version, metadataSize, fileSize, dataOffset, endianness, metadataStart };
}

function readBytes16(cursor: Cursor): Uint8Array {
  return cursor.take(16, "a hash").slice();
}

/**
 * Unity writes metadata strings as NUL-terminated text padded to 4 bytes; the test fixtures and some older tools
 * write a 32-bit length first. A length is 0–16 MiB (so its high byte is zero), while real text starts with a
 * printable byte, so the two forms are distinguishable without guessing.
 */
function isLengthPrefixedMetadataString(cursor: Cursor): boolean {
  const probe = cursor.position + 4 <= cursor.end ? cursor.view.getInt32(cursor.position, cursor.littleEndian) : -1;
  return probe >= 0 && probe <= 16 * 1024 * 1024;
}

function readMetadataString(cursor: Cursor, what: string): string {
  if (isLengthPrefixedMetadataString(cursor)) return cursor.alignedString(what);
  return cursor.cstring(what, 65536);
}

function withAlignMode(type: SerializedType, alignBefore: boolean): SerializedType {
  return alignBefore && type.tree ? { ...type, tree: { ...type.tree, alignBefore: true } } : type;
}

function readTypeEntry(
  cursor: Cursor,
  version: number,
  hasTypeTree: boolean,
  index: number,
  isReference: boolean,
): SerializedType {
  const classId = cursor.i32(`type ${index} class id`);
  const stripped = cursor.u8(`type ${index} stripped byte`) !== 0;
  const scriptTypeIndex = cursor.i16(`type ${index} script index`);
  let scriptId = new Uint8Array(0);
  // Measured: a type entry is 23 bytes for a class other than MonoBehaviour and 39 for MonoBehaviour, which means the
  // 16-byte script id is present exactly when the class id is MonoBehaviour (or a negative script class id).
  if (classId < 0 || classId === UNITY_CLASS.monoBehaviour) scriptId = readBytes16(cursor) as Uint8Array<ArrayBuffer>;
  const oldTypeHash: Uint8Array = version >= 17 ? (readBytes16(cursor) as Uint8Array<ArrayBuffer>) : new Uint8Array(0);
  let tree: TypeTree | null = null;
  let dependencies: readonly number[] = [];
  if (hasTypeTree) {
    tree = readTypeTree(cursor, version, isReference);
    dependencies = tree.dependencies;
  }
  if (isReference) {
    // A reference type's three names follow its tree; the entry's caller keeps them with the reference table.
    readReferenceStrings(cursor);
  }
  return { index, classId, stripped, scriptTypeIndex, scriptId, oldTypeHash, tree, dependencies };
}

/**
 * Read one SerializedFile.
 *
 * Every count is bounded before it is used, every string is bounded by its own length field, and every object's byte
 * range is checked against the file, so a corrupt table is a sentence that names the object.
 */
export function readSerializedFile(bytes: Uint8Array): SerializedFile {
  if (bytes.length > UNITY_READ_LIMITS.bytes)
    throw new UnityFormatError(
      `This SerializedFile is ${bytes.length} bytes; this import reads up to ${UNITY_READ_LIMITS.bytes}.`,
    );
  const header = readSerializedHeader(bytes);
  const littleEndian = header.endianness === "little";
  const cursor = new Cursor(bytes, {
    littleEndian,
    start: header.metadataStart,
    end: header.metadataStart + header.metadataSize,
  });
  // The older length-prefixed metadata style goes with type trees that align before a value; real Unity 6
  // bundles write NUL-terminated metadata strings and align after the value.
  const alignBefore = isLengthPrefixedMetadataString(cursor);
  const unityVersion = readMetadataString(cursor, "Unity version");
  const targetPlatform = cursor.i32("target platform");
  const hasTypeTree = cursor.u8("has-type-tree byte") !== 0;

  const typeCount = cursor.i32("type count");
  if (typeCount < 0 || typeCount > 65_536)
    throw new UnityFormatError(`This SerializedFile declares ${typeCount} types, which is not a type count.`);
  const types: SerializedType[] = [];
  for (let index = 0; index < typeCount; index += 1)
    types.push(withAlignMode(readTypeEntry(cursor, header.version, hasTypeTree, index, false), alignBefore));

  const objectCount = cursor.i32("object count");
  if (objectCount < 0 || objectCount > UNITY_READ_LIMITS.entries)
    throw new UnityFormatError(`This SerializedFile declares ${objectCount} objects, which is not an object count.`);
  const objects: SerializedObject[] = [];
  for (let index = 0; index < objectCount; index += 1) {
    cursor.align(4);
    const pathId = cursor.i64(`object ${index} path id`);
    const start = header.version >= 22 ? cursor.i64(`object ${index} start`) : cursor.u32(`object ${index} start`);
    const size = cursor.u32(`object ${index} size`);
    const typeIndex = cursor.u32(`object ${index} type index`);
    const type = types[typeIndex];
    if (!type)
      throw new UnityFormatError(
        `Object ${pathId} names type ${typeIndex}, but this file has ${types.length} types.`,
      );
    if (header.dataOffset + start + size > bytes.length)
      throw new UnityFormatError(
        `Object ${pathId} needs bytes ${start} to ${start + size} from the data offset ${header.dataOffset}, past this ${bytes.length}-byte file.`,
      );
    objects.push({ pathId, start, size, typeIndex, classId: type.classId, type });
  }

  let scriptTypes: SerializedScriptType[] = [];
  if (header.version >= 11) {
    const count = cursor.i32("script-type count");
    if (count < 0 || count > 65_536)
      throw new UnityFormatError(`This SerializedFile declares ${count} script types, which is not a count.`);
    for (let index = 0; index < count; index += 1) {
      const fileIndex = cursor.i32("script-type file");
      cursor.align(4);
      const pathId = cursor.i64("script-type path id");
      scriptTypes.push({ fileIndex, pathId });
    }
  }

  const externalCount = cursor.i32("external count");
  if (externalCount < 0 || externalCount > 65_536)
    throw new UnityFormatError(`This SerializedFile declares ${externalCount} external files, which is not a count.`);
  const externals: SerializedExternal[] = [];
  for (let index = 0; index < externalCount; index += 1) {
    readMetadataString(cursor, "external path");
    const guid = readBytes16(cursor);
    const type = cursor.i32("external type");
    const path = readMetadataString(cursor, "external path");
    const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    externals.push({ path, guid, type, name });
  }

  const referenceTypes: SerializedType[] = [];
  if (header.version >= 20) {
    const count = cursor.i32("reference-type count");
    if (count < 0 || count > 65_536)
      throw new UnityFormatError(`This SerializedFile declares ${count} reference types, which is not a count.`);
    for (let index = 0; index < count; index += 1)
      referenceTypes.push(withAlignMode(readTypeEntry(cursor, header.version, hasTypeTree, index, true), alignBefore));
  }

  const userInformation = header.version >= 5 && cursor.remaining >= 4 ? readMetadataString(cursor, "user information") : "";

  return {
    header,
    unityVersion,
    targetPlatform,
    hasTypeTree,
    types,
    objects,
    scriptTypes,
    externals,
    referenceTypes,
    userInformation,
    bytes,
  };
}

/** The object's own bytes, without the header and the alignment padding. */
export function objectBytes(file: SerializedFile, object: SerializedObject): Uint8Array {
  const start = file.header.dataOffset + object.start;
  return file.bytes.subarray(start, start + object.size);
}

/** One object by path id; `null` when the file has no such object. */
export function findObject(file: SerializedFile, pathId: number): SerializedObject | null {
  return file.objects.find((object) => object.pathId === pathId) ?? null;
}

/** Objects of one class, in table order, which is the order Unity writes them. */
export function objectsOfClass(file: SerializedFile, classId: number): SerializedObject[] {
  return file.objects.filter((object) => object.classId === classId);
}

/**
 * A readable name for a class id, for a report line. A class this importer does not name is printed as `Class <id>`,
 * which is the honest form: a person can search that number.
 */
export function className(classId: number): string {
  for (const [name, id] of Object.entries(UNITY_CLASS)) {
    if (id === classId) {
      const spaced = name.replace(/([A-Z])/g, " $1");
      return spaced.charAt(0).toUpperCase() + spaced.slice(1);
    }
  }
  return `Class ${classId}`;
}
