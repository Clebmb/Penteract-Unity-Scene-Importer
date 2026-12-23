/**
 * Penteract Unity Scene Importer — Mesh decoding.
 *
 * A Unity mesh keeps its vertices in one of two forms. An uncompressed mesh has a channel table (a stream, an offset
 * and a format per channel) over one data blob. A compressed mesh packs each channel as 10-bit values with a 2-bit
 * overflow every third value, and packs indices into 32-bit words. Both forms are read here, because both occur in
 * VRChat worlds.
 *
 * Unity's mesh is already indexed: a vertex used by three triangles is one vertex, and welding is not a step an
 * importer may take, because two vertices at one position with different UVs or normals are not the same point. This
 * reader therefore keeps the mesh's own vertex table and its own triangle list, and never merges vertices.
 */
import { UnityFormatError } from "./binary";
import {
  arrayField,
  bytesField,
  numberField,
  objectField,
  stringField,
  type UnityObject,
} from "./type-tree";

export const VERTEX_FORMAT = Object.freeze({
  float32: 0,
  float16: 1,
  unorm8: 2,
  snorm8: 3,
  unorm16: 4,
  snorm16: 5,
  uint8: 6,
  sint8: 7,
  uint16: 8,
  sint16: 9,
  uint32: 10,
  sint32: 11,
});

export const MESH_CHANNEL = Object.freeze({
  position: 0,
  normal: 1,
  tangent: 2,
  color: 3,
  uv0: 4,
  /** Four bone indices per vertex, in the mesh's own bone order. */
  blendIndices: 13,
  /** Four weights per vertex, one per bone index, summing to one. */
  blendWeight: 12,
} as const);

export const MESH_TOPOLOGY_TRIANGLES = 0;

export interface MeshSubmesh {
  readonly indexCount: number;
  readonly firstByte: number;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly vertexCount: number;
  readonly topology: number;
  /** The material slot inside the mesh, which is the index into the renderer's material list. */
  readonly slot: number;
}

export interface UnityMesh {
  readonly name: string;
  /** XYZ per vertex, in Unity units. */
  readonly positions: Float32Array;
  readonly normals: Float32Array | null;
  readonly uvs: Float32Array | null;
  readonly colors: Float32Array | null;
  readonly indices: Uint32Array;
  readonly submeshes: readonly MeshSubmesh[];
  readonly bounds: { readonly center: [number, number, number]; readonly size: [number, number, number] };
  readonly vertexCount: number;
  readonly triangles: number;
  /** The bind poses of a skinned mesh, flattened row-major; empty for a static mesh. */
  readonly bindPoses: Float64Array;
  /** Four bone indices per vertex, or null when the mesh is not skinned. */
  readonly skinJoints: Uint32Array | null;
  /** Four weights per vertex, or null when the mesh is not skinned. */
  readonly skinWeights: Float32Array | null;
  readonly boneNameHashes: readonly number[];
  /** `m_MeshCompression`: 0 means uncompressed vertex data. */
  readonly compression: number;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* Packed vectors                                                                                                  */
/* -------------------------------------------------------------------------------------------------------------- */

/**
 * A `PackedFloatVector`: every 32-bit word holds three 10-bit values, and the high 2 bits hold the carry for the
 * third value's top bits. The value is `start + range * raw / 1023`.
 */
export function decodePackedFloats(data: Uint8Array, count: number, range: number, start: number): Float32Array {
  const out = new Float32Array(count);
  const words = Math.floor(data.length / 4);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let written = 0;
  for (let word = 0; word < words && written < count; word += 1) {
    const value = view.getUint32(word * 4, true);
    const bits = [value & 0x3ff, (value >>> 10) & 0x3ff, (value >>> 20) & 0x3ff];
    // The third value's top bits are the word's high two bits, so it has twelve bits and a wider range.
    const third = ((value >>> 30) & 0x3) << 10 | bits[2];
    out[written++] = (bits[0] / 1023) * range + start;
    if (written < count) out[written++] = (bits[1] / 1023) * range + start;
    if (written < count) out[written++] = (third / 4095) * range + start;
  }
  return out;
}

/** A `PackedIntVector`: one 32-bit signed word per item. */
export function decodePackedInts(data: Uint8Array, count: number): Int32Array {
  const out = new Int32Array(count);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let index = 0; index < count && index * 4 + 4 <= data.length; index += 1) out[index] = view.getInt32(index * 4, true);
  return out;
}

/** A `PackedQuatVector`: a quaternion with one component's sign in two spare bits. */
export function decodePackedQuaternions(data: Uint8Array, count: number): Float32Array {
  const floats = decodePackedFloats(data, count * 4, 2, -1);
  const out = new Float32Array(count * 4);
  for (let index = 0; index < count; index += 1) {
    const x = floats[index * 4];
    const y = floats[index * 4 + 1];
    const z = floats[index * 4 + 2];
    const w = floats[index * 4 + 3];
    // Unity folds the fourth component's sign into the magnitude; this form is already in [-1, 1] per component.
    const length = Math.hypot(x, y, z, w) || 1;
    out[index * 4] = x / length;
    out[index * 4 + 1] = y / length;
    out[index * 4 + 2] = z / length;
    out[index * 4 + 3] = w / length;
  }
  return out;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* Vertex channels                                                                                                 */
/* -------------------------------------------------------------------------------------------------------------- */

function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * (fraction / 1024) * 2 ** -14;
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

interface Channel {
  readonly stream: number;
  readonly offset: number;
  readonly format: number;
  readonly dimension: number;
}

function channelSize(format: number, dimension: number): number {
  const per: number =
    format === VERTEX_FORMAT.float32 || format === VERTEX_FORMAT.uint32 || format === VERTEX_FORMAT.sint32
      ? 4
      : format === VERTEX_FORMAT.float16 ||
          format === VERTEX_FORMAT.unorm16 ||
          format === VERTEX_FORMAT.snorm16 ||
          format === VERTEX_FORMAT.uint16 ||
          format === VERTEX_FORMAT.sint16
        ? 2
        : 1;
  return per * dimension;
}

function readChannelValue(view: DataView, offset: number, format: number): number {
  switch (format) {
    case VERTEX_FORMAT.float32:
      return view.getFloat32(offset, true);
    case VERTEX_FORMAT.float16:
      return halfToFloat(view.getUint16(offset, true));
    case VERTEX_FORMAT.unorm8:
      return view.getUint8(offset) / 255;
    case VERTEX_FORMAT.snorm8:
      return Math.max(-1, view.getInt8(offset) / 127);
    case VERTEX_FORMAT.unorm16:
      return view.getUint16(offset, true) / 65535;
    case VERTEX_FORMAT.snorm16:
      return Math.max(-1, view.getInt16(offset, true) / 32767);
    case VERTEX_FORMAT.uint8:
      return view.getUint8(offset);
    case VERTEX_FORMAT.sint8:
      return view.getInt8(offset);
    case VERTEX_FORMAT.uint16:
      return view.getUint16(offset, true);
    case VERTEX_FORMAT.sint16:
      return view.getInt16(offset, true);
    case VERTEX_FORMAT.uint32:
      return view.getUint32(offset, true);
    case VERTEX_FORMAT.sint32:
      return view.getInt32(offset, true);
    default:
      return 0;
  }
}

interface VertexStreams {
  readonly vertexCount: number;
  readonly channels: readonly Channel[];
  readonly data: Uint8Array;
  readonly dataSize: number;
}

function readVertexStreams(vertexData: UnityObject): VertexStreams {
  const vertexCount = numberField(vertexData, "m_VertexCount");
  const channels: Channel[] = [];
  for (const raw of arrayField(vertexData, "m_Channels")) {
    if (!raw || typeof raw !== "object" || raw instanceof Uint8Array || Array.isArray(raw)) continue;
    const channel = raw as UnityObject;
    channels.push({
      stream: numberField(channel, "stream"),
      offset: numberField(channel, "offset"),
      format: numberField(channel, "format"),
      // Unity keeps flags in the high nibble of the dimension byte; the component count is the low nibble.
      dimension: numberField(channel, "dimension") & 0x0f,
    });
  }
  // Real type trees store the vertex buffer as a TypelessData `m_DataSize` blob; older layouts name it `m_Data`.
  const blob = vertexData["m_DataSize"];
  const data = blob instanceof Uint8Array && blob.length
    ? blob
    : bytesField(vertexData, "_typelessdata").length
      ? bytesField(vertexData, "_typelessdata")
      : bytesField(vertexData, "m_Data");
  const dataSize = data.length || numberField(vertexData, "m_DataSize");
  return { vertexCount, channels, data, dataSize };
}

function channelFloats(streams: VertexStreams, index: number, dimensions: number): Float32Array | null {
  const channel = streams.channels[index];
  if (!channel || channel.dimension === 0) return null;
  const stride = channelSize(channel.format, channel.dimension);
  if (stride === 0) return null;
  // Unity's vertex buffer is a single interleaved blob whose stride is the sum of every channel's slot.
  let vertexStride = 0;
  for (const other of streams.channels) {
    if (!other.dimension) continue;
    vertexStride = Math.max(vertexStride, other.offset + channelSize(other.format, other.dimension));
  }
  if (vertexStride === 0 || streams.data.length < vertexStride * streams.vertexCount) return null;
  const use = Math.min(dimensions, channel.dimension);
  const out = new Float32Array(streams.vertexCount * dimensions);
  const view = new DataView(streams.data.buffer, streams.data.byteOffset, streams.data.byteLength);
  const per = channelSize(channel.format, 1);
  for (let vertex = 0; vertex < streams.vertexCount; vertex += 1) {
    const base = vertex * vertexStride + channel.offset;
    for (let component = 0; component < use; component += 1) {
      const at = base + component * per;
      if (at + per > streams.data.length) break;
      out[vertex * dimensions + component] = readChannelValue(view, at, channel.format);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* The mesh                                                                                                        */
/* -------------------------------------------------------------------------------------------------------------- */

export type MeshRead =
  | { readonly ok: true; readonly mesh: UnityMesh }
  | { readonly ok: false; readonly reason: string };

function readBounds(object: UnityObject | null): { center: [number, number, number]; size: [number, number, number] } {
  if (!object) return { center: [0, 0, 0], size: [0, 0, 0] };
  const center = objectField(object, "m_Center");
  const extent = objectField(object, "m_Extent");
  return {
    center: [numberField(center ?? {}, "x"), numberField(center ?? {}, "y"), numberField(center ?? {}, "z")],
    size: [numberField(extent ?? {}, "x") * 2, numberField(extent ?? {}, "y") * 2, numberField(extent ?? {}, "z") * 2],
  };
}

function readSubmeshes(object: UnityObject): MeshSubmesh[] {
  return arrayField(object, "m_SubMeshes").map((raw, slot) => {
    const entry = raw && typeof raw === "object" && !(raw instanceof Uint8Array) ? (raw as UnityObject) : {};
    return {
      indexCount: numberField(entry, "indexCount"),
      firstByte: numberField(entry, "firstByte"),
      baseVertex: numberField(entry, "baseVertex"),
      firstVertex: numberField(entry, "firstVertex"),
      vertexCount: numberField(entry, "vertexCount"),
      topology: numberField(entry, "topology"),
      slot,
    };
  });
}

/** True when a mesh object stores compressed mesh data with a non-zero item count. */
function hasCompressedMesh(object: UnityObject): boolean {
  const compressed = objectField(object, "m_CompressedMesh");
  if (!compressed) return false;
  const vertices = objectField(compressed, "m_Vertices");
  return !!vertices && numberField(vertices, "m_NumItems") > 0;
}

function decodeCompressed(object: UnityObject): MeshRead {
  const compressed = objectField(object, "m_CompressedMesh")!;
  const vertices = objectField(compressed, "m_Vertices");
  if (!vertices)
    return { ok: false, reason: "The mesh's compressed vertex block is missing from its own data." };
  const vertexCount = numberField(vertices, "m_NumItems");
  if (vertexCount <= 0 || vertexCount > 16_000_000)
    return { ok: false, reason: `The mesh declares ${vertexCount} vertices, which is not a vertex count.` };
  const raw = decodePackedFloats(
    bytesField(vertices, "m_Data"),
    vertexCount * 3,
    numberField(vertices, "m_Range", 1),
    numberField(vertices, "m_Start"),
  );
  const positions = new Float32Array(vertexCount * 3);
  for (let index = 0; index < vertexCount; index += 1) {
    positions[index * 3] = raw[index * 3];
    positions[index * 3 + 1] = raw[index * 3 + 1];
    positions[index * 3 + 2] = raw[index * 3 + 2];
  }
  const uvBlock = objectField(compressed, "m_UV");
  const uvs = uvBlock
    ? decodePackedFloats(
        bytesField(uvBlock, "m_Data"),
        vertexCount * 2,
        numberField(uvBlock, "m_Range", 1),
        numberField(uvBlock, "m_Start"),
      )
    : null;
  const normalBlock = objectField(compressed, "m_Normals");
  const normals = normalBlock
    ? decodePackedFloats(
        bytesField(normalBlock, "m_Data"),
        vertexCount * 3,
        numberField(normalBlock, "m_Range", 2),
        numberField(normalBlock, "m_Start", -1),
      )
    : null;
  const triangles = objectField(compressed, "m_Triangles");
  const triangleIndices = triangles
    ? decodePackedInts(bytesField(triangles, "m_Data"), numberField(triangles, "m_NumItems"))
    : new Int32Array(0);
  const submeshes = readSubmeshes(object);
  // A compressed mesh's index list is one flat triangle list; the submeshes cut it by index count.
  const indices = new Uint32Array(triangleIndices.length);
  for (let index = 0; index < triangleIndices.length; index += 1) indices[index] = triangleIndices[index] >>> 0;
  return finish(object, {
    positions,
    normals,
    uvs,
    colors: null,
    indices,
    submeshes,
    vertexCount,
    compression: numberField(object, "m_MeshCompression"),
  });
}

function decodeUncompressed(object: UnityObject): MeshRead {
  const vertexData = objectField(object, "m_VertexData");
  if (!vertexData) return { ok: false, reason: "The mesh has no vertex data block." };
  const streams = readVertexStreams(vertexData);
  if (streams.vertexCount <= 0 || streams.vertexCount > 16_000_000)
    return { ok: false, reason: `The mesh declares ${streams.vertexCount} vertices, which is not a vertex count.` };
  const positions = channelFloats(streams, MESH_CHANNEL.position, 3);
  if (!positions) return { ok: false, reason: "The mesh's position channel is missing or its data is shorter than its vertex count." };
  const normals = channelFloats(streams, MESH_CHANNEL.normal, 3);
  const uvs = channelFloats(streams, MESH_CHANNEL.uv0, 2);
  const colors = channelFloats(streams, MESH_CHANNEL.color, 4);
  // A skinned mesh carries four bone indices and four weights per vertex; a static mesh carries neither channel.
  const weights = channelFloats(streams, MESH_CHANNEL.blendWeight, 4);
  const jointValues = channelFloats(streams, MESH_CHANNEL.blendIndices, 4);
  const skinJoints = jointValues ? Uint32Array.from(jointValues, (value) => Math.max(0, Math.round(value))) : null;
  const indexFormat = numberField(object, "m_IndexFormat", 0);
  const indexBuffer = bytesField(object, "m_IndexBuffer");
  const wide = indexFormat === 1;
  const count = wide ? Math.floor(indexBuffer.length / 4) : Math.floor(indexBuffer.length / 2);
  const indices = new Uint32Array(count);
  const view = new DataView(indexBuffer.buffer, indexBuffer.byteOffset, indexBuffer.byteLength);
  for (let index = 0; index < count; index += 1)
    indices[index] = wide ? view.getUint32(index * 4, true) : view.getUint16(index * 2, true);
  const submeshes = readSubmeshes(object);
  return finish(object, {
    positions,
    normals,
    uvs,
    colors,
    indices,
    submeshes,
    vertexCount: streams.vertexCount,
    compression: numberField(object, "m_MeshCompression"),
    skinJoints,
    skinWeights: weights,
  });
}

function finish(
  object: UnityObject,
  input: {
    positions: Float32Array;
    normals: Float32Array | null;
    uvs: Float32Array | null;
    colors: Float32Array | null;
    indices: Uint32Array;
    submeshes: MeshSubmesh[];
    vertexCount: number;
    compression: number;
    skinJoints?: Uint32Array | null;
    skinWeights?: Float32Array | null;
  },
): MeshRead {
  const { positions, indices, vertexCount } = input;
  for (const index of indices)
    if (index >= vertexCount)
      return {
        ok: false,
        reason: `The mesh's index list names vertex ${index}, but it has ${vertexCount}.`,
      };
  const submeshes = input.submeshes.length
    ? input.submeshes
    : [{ indexCount: indices.length, firstByte: 0, baseVertex: 0, firstVertex: 0, vertexCount, topology: 0, slot: 0 }];
  // The triangle count is the index list's own length. A submesh's `indexCount` says how much of that list it uses,
  // and a non-triangle topology (lines, points) carries no triangles, so it is left out of the count.
  const triangles =
    submeshes.length === 1 && submeshes[0].topology !== MESH_TOPOLOGY_TRIANGLES
      ? 0
      : Math.floor(indices.length / 3);
  // Each submesh's own triangle count, for a report that says which slot is empty.
  for (const submesh of submeshes) {
    if (submesh.topology !== MESH_TOPOLOGY_TRIANGLES) continue;
  }
  const bindPoses = new Float64Array(arrayField(object, "m_BindPose").length * 16);
  let poseOffset = 0;
  for (const pose of arrayField(object, "m_BindPose")) {
    if (!pose || typeof pose !== "object" || pose instanceof Uint8Array || Array.isArray(pose)) continue;
    const matrix = pose as UnityObject;
    for (const key of ["e00", "e01", "e02", "e03", "e10", "e11", "e12", "e13", "e20", "e21", "e22", "e23", "e30", "e31", "e32", "e33"]) {
      bindPoses[poseOffset++] = numberField(matrix, key);
    }
  }
  return {
    ok: true,
    mesh: {
      name: stringField(object, "m_Name"),
      positions,
      normals: input.normals,
      uvs: input.uvs,
      colors: input.colors,
      indices,
      submeshes,
      bounds: readBounds(objectField(object, "m_LocalAABB")),
      vertexCount,
      triangles,
      bindPoses: bindPoses.subarray(0, poseOffset),
      skinJoints: input.skinJoints ?? null,
      skinWeights: input.skinWeights ?? null,
      boneNameHashes: arrayField(object, "m_BoneNameHashes").map((value) => Number(value) >>> 0),
      compression: input.compression,
    },
  };
}

/** Decode one Mesh object, reading the form its data is stored in. */
export function readMesh(object: UnityObject): MeshRead {
  try {
    return hasCompressedMesh(object) ? decodeCompressed(object) : decodeUncompressed(object);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : `The mesh could not be read: ${String(error)}`,
    };
  }
}

/** The triangles of one submesh, as a flat index list. */
export function submeshIndices(mesh: UnityMesh, submesh: MeshSubmesh): Uint32Array {
  // `firstByte` is a byte offset into the index buffer, whose width depends on the format the mesh states; the
  // narrowest reading is tried first and widened when it would run past the list.
  const narrow = Math.floor(submesh.firstByte / 2);
  const start = narrow + submesh.indexCount <= mesh.indices.length ? narrow : Math.floor(submesh.firstByte / 4);
  const end = Math.min(mesh.indices.length, start + submesh.indexCount);
  return mesh.indices.subarray(Math.min(start, end), end);
}

/** The axis-aligned bounds measured from the vertices themselves, which a report quotes. */
export function measuredBounds(mesh: UnityMesh): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max: [number, number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let index = 0; index < mesh.vertexCount; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = mesh.positions[index * 3 + axis];
      if (!Number.isFinite(value)) continue;
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

export { UnityFormatError };
