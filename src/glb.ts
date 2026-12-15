/**
 * Penteract Unity Scene Importer — one GLB for the scene's geometry.
 *
 * Penteract draws an imported map as one mesh, so this writer bakes every renderer's vertices through its world matrix
 * and groups the triangles by material. Baking is the honest form for a static scene: the numbers in the file are
 * already in world units, so the map measures what Unity measured, and the editor never has to reproduce a transform
 * chain to draw it. The object hierarchy is not lost; it is in the report and in the world's entities.
 *
 * A GLB is a 12-byte header, a JSON chunk and a binary chunk. Both chunks are padded to four bytes, and every buffer
 * view is aligned, which is what makes a strict glTF validator accept the result.
 */
import { encodePng } from "./png";
import { transformNormal, transformPoint, type Mat4, type UnityScene } from "./scene";

/** The identity matrix, for a bone the scene no longer holds its transform for. */
const IDENTITY_WORLD: Mat4 = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
import { submeshIndices, type UnityMesh } from "./mesh";

export interface GlbReport {
  readonly bytes: number;
  readonly triangles: number;
  readonly vertices: number;
  readonly materials: number;
  readonly primitives: number;
  readonly images: number;
  /** Vertex data for a mesh whose material had no texture; the material's own colour is used. */
  readonly untexturedMaterials: readonly string[];
}

export interface GlbBuild {
  readonly bytes: Uint8Array;
  readonly report: GlbReport;
}

export interface GlbOptions {
  readonly name?: string;
  /** A hard stop, so a huge scene refuses with a sentence before the tab runs out of memory. */
  readonly maxTriangles?: number;
  readonly maxBytes?: number;
}

interface Primitive {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
  vertex: number;
  /** The clip target this geometry belongs to, or "" for the scene's static node. */
  group: string;
  /** The material key, kept apart from the map key so a group's primitives still name their material. */
  material: string;
}

const EMPTY_MATERIAL = "\u0000none";

/**
 * Build the scene's GLB.
 *
 * One primitive per material, each with positions, normals, UVs and indices. A mesh with no normals gets flat normals
 * from its own triangles, because a lit surface with no normal draws black.
 */
export function buildSceneGlb(scene: UnityScene, options: GlbOptions = {}): GlbBuild {
  const steps = buildSceneGlbSteps(scene, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * The same build as steps: one `yield` per drawn instance, one per material's primitive and one per skinned mesh, so a
 * caller can hand the editor a frame between slices. `buildSceneGlb` runs the whole thing without a pause.
 */
export function* buildSceneGlbSteps(scene: UnityScene, options: GlbOptions = {}): Generator<void, GlbBuild, void> {
  const maxTriangles = options.maxTriangles ?? 12_000_000;
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
  const byId = new Map(scene.objects.map((object) => [object.id, object]));
  const primitives = new Map<string, Primitive>();
  const materialOrder: string[] = [];
  // Every clip target gets its own node and mesh, named by its path, so Play can move that object alone. The geometry
  // is still baked to world space, so with nothing playing the picture is exactly the same.
  const animated = new Set<string>();
  for (const clip of scene.clips) if (clip.motion) animated.add(clip.motion.targetPath);
  const untextured = new Set<string>();
  let triangles = 0;

  // A skinned mesh is written as its own node with a skin, below; it must not also be baked into the static mesh.
  const skinnedObjects = new Set((scene.skins ?? []).map((skin) => skin.object));
  for (const instance of scene.instances) {
    yield;
    if (!instance.enabled) continue;
    if (skinnedObjects.has(instance.object)) continue;
    const object = byId.get(instance.object);
    const mesh = scene.assets.meshes.get(instance.mesh);
    if (!object || !mesh) continue;
    const submeshes = mesh.submeshes.length
      ? mesh.submeshes
      : [{ indexCount: mesh.indices.length, firstByte: 0, baseVertex: 0, firstVertex: 0, vertexCount: mesh.vertexCount, topology: 0, slot: 0 }];
    // A submesh keeps its own slot, and a slot past the renderer's material list has no material.
    for (const submesh of submeshes) {
      if (submesh.topology !== 0) continue;
      const materialKey = instance.materials[submesh.slot] || EMPTY_MATERIAL;
      const group = animated.has(object.path) ? object.path : "";
      const mapKey = `${group}\u0000${materialKey}`;
      if (!primitives.has(mapKey)) {
        primitives.set(mapKey, { positions: [], normals: [], uvs: [], indices: [], vertex: 0, group, material: materialKey });
        if (materialKey !== EMPTY_MATERIAL) materialOrder.push(materialKey);
      }
      const primitive = primitives.get(mapKey)!;
      const baked = bakeSubmesh(mesh, submesh, object.world, primitive.vertex);
      triangles += baked.indices.length / 3;
      if (triangles > maxTriangles)
        throw new Error(
          `This scene has more than ${maxTriangles.toLocaleString("en-US")} triangles. Import a part of it, or raise the limit.`,
        );
      primitive.positions.push(...baked.positions);
      primitive.normals.push(...baked.normals);
      primitive.uvs.push(...baked.uvs);
      primitive.indices.push(...baked.indices);
      primitive.vertex += baked.vertices;
    }
  }

  // A material that names no texture is not an error; the report names it so nobody thinks the map is textured.
  for (const key of materialOrder) {
    const mapped = scene.assets.materialTextures.get(key);
    if (!mapped?.albedo) untextured.add(key);
  }

  const images: { key: string; png: Uint8Array }[] = [];
  const imageIndex = new Map<string, number>();
  const resolveImage = (textureKey: string | null): number | null => {
    if (!textureKey) return null;
    const texture = scene.assets.textures.get(textureKey);
    if (!texture) return null;
    const existing = imageIndex.get(textureKey);
    if (existing !== undefined) return existing;
    const index = images.length;
    images.push({ key: textureKey, png: texture.png });
    imageIndex.set(textureKey, index);
    return index;
  };

  const jsonMaterials = materialOrder.map((key) => {
    const material = scene.assets.materials.get(key);
    const mapped = scene.assets.materialTextures.get(key);
    const albedo = resolveImage(mapped?.albedo ?? null);
    const normal = resolveImage(mapped?.normal ?? null);
    const emission = resolveImage(mapped?.emission ?? null);
    return {
      name: material?.name || key,
      pbrMetallicRoughness: {
        baseColorFactor: material ? [material.color[0], material.color[1], material.color[2], material.color[3]] : [1, 1, 1, 1],
        ...(albedo !== null ? { baseColorTexture: { index: albedo, texCoord: 0 } } : {}),
        metallicFactor: material?.metallic ?? 0,
        roughnessFactor: material ? Math.min(1, Math.max(0, 1 - material.smoothness)) : 1,
      },
      ...(emission !== null || (material?.emission && material.emission.some((value) => value > 0))
        ? {
            emissiveFactor: material?.emission ?? [1, 1, 1],
            ...(emission !== null ? { emissiveTexture: { index: emission, texCoord: 0 } } : {}),
          }
        : {}),
      ...(normal !== null ? { normalTexture: { index: normal, texCoord: 0 } } : {}),
      ...(material?.transparency === "blend" ? { alphaMode: "BLEND" } : {}),
      ...(material?.transparency === "cutout" ? { alphaMode: "MASK", alphaCutoff: material.cutoff } : {}),
      ...(material?.cull === "none" ? { doubleSided: true } : {}),
    };
  });
  const materialIndex = new Map(materialOrder.map((key, index) => [key, index]));
  const noneIndex = jsonMaterials.length;
  if (primitives.has(EMPTY_MATERIAL)) jsonMaterials.push({ name: "No material", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 } } as never);

  // The binary chunk: every accessor and image, each aligned to four bytes.
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array): { bufferView: number; byteOffset: number; byteLength: number } => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      offset += pad;
    }
    chunks.push(bytes);
    const start = offset;
    offset += bytes.length;
    return { bufferView: 0, byteOffset: start, byteLength: bytes.length };
  };

  interface Accessor {
    bufferView: number;
    byteOffset: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
    normalized?: boolean;
  }
  const accessors: Accessor[] = [];
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [];
  const addAccessor = (bytes: Uint8Array, componentType: number, count: number, type: string, target: number, bounds?: { min: number[]; max: number[] }): number => {
    const placed = push(bytes);
    bufferViews.push({ buffer: 0, byteOffset: placed.byteOffset, byteLength: placed.byteLength, target });
    accessors.push({
      bufferView: bufferViews.length - 1,
      byteOffset: 0,
      componentType,
      count,
      type,
      ...(bounds ? { min: bounds.min, max: bounds.max } : {}),
    });
    return accessors.length - 1;
  };

  const jsonPrimitives: { attributes: Record<string, number>; indices: number; material?: number }[] = [];
  const primitiveGroups: string[] = [];
  for (const [, primitive] of primitives) {
    const key = primitive.material;
    yield;
    if (!primitive.indices.length) continue;
    const count = primitive.vertex;
    const bounds = { min: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY], max: [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY] };
    const positions = new Float32Array(primitive.positions);
    for (let index = 0; index < count; index += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = positions[index * 3 + axis];
        bounds.min[axis] = Math.min(bounds.min[axis], value);
        bounds.max[axis] = Math.max(bounds.max[axis], value);
      }
    }
    const positionAccessor = addAccessor(new Uint8Array(positions.buffer), 5126, count, "VEC3", 34962, bounds);
    const normalAccessor = primitive.normals.length
      ? addAccessor(new Uint8Array(new Float32Array(primitive.normals).buffer), 5126, count, "VEC3", 34962)
      : null;
    const uvAccessor = primitive.uvs.length
      ? addAccessor(new Uint8Array(new Float32Array(primitive.uvs).buffer), 5126, count, "VEC2", 34962)
      : null;
    const wide = count > 65_535;
    const indexBytes = wide ? new Uint8Array(new Uint32Array(primitive.indices).buffer) : new Uint8Array(new Uint16Array(primitive.indices).buffer);
    const indexAccessor = addAccessor(indexBytes, wide ? 5125 : 5123, primitive.indices.length, "SCALAR", 34963);
    jsonPrimitives.push({
      attributes: {
        POSITION: positionAccessor,
        ...(normalAccessor !== null ? { NORMAL: normalAccessor } : {}),
        ...(uvAccessor !== null ? { TEXCOORD_0: uvAccessor } : {}),
      },
      indices: indexAccessor,
      ...(key === EMPTY_MATERIAL ? (jsonMaterials.length ? { material: noneIndex } : {}) : { material: materialIndex.get(key) ?? noneIndex }),
    });
    primitiveGroups.push(primitive.group);
  }

  const staticPrimitives: typeof jsonPrimitives = [];
  const animatedMeshes = new Map<string, typeof jsonPrimitives>();
  for (let index = 0; index < jsonPrimitives.length; index += 1) {
    const primitive = jsonPrimitives[index]!;
    const group = primitiveGroups[index] ?? "";
    if (!group) staticPrimitives.push(primitive);
    else {
      const list = animatedMeshes.get(group) ?? [];
      list.push(primitive);
      animatedMeshes.set(group, list);
    }
  }

  /*
   * Skinned meshes. Each is its own mesh with JOINTS_0 and WEIGHTS_0, its bones as nodes, and a skin carrying the mesh's
   * own bind poses. A skinned vertex is moved by its joints alone, so it stays in the mesh's own space: Unity's bind
   * poses are already the inverse of each bone's world matrix, which is exactly what `inverseBindMatrices` holds.
   */
  const extraNodes: Record<string, unknown>[] = [];
  const jsonSkins: { name: string; joints: number[]; inverseBindMatrices: number; skeleton?: number }[] = [];
  const skinnedMeshes: { name: string; primitives: unknown[] }[] = [];
  const skinnedRoots: number[] = [];
  // Node 0 and mesh 0 belong to the static geometry; when there is none, the skinned nodes start at zero.
  const nodeBase = (staticPrimitives.length ? 1 : 0) + animatedMeshes.size;
  const meshBase = nodeBase;
  for (const skin of scene.skins ?? []) {
    yield;
    const mesh = scene.assets.meshes.get(skin.mesh);
    const instance = scene.instances.find((entry) => entry.object === skin.object);
    if (!mesh || !instance || !mesh.skinJoints || !mesh.skinWeights) continue;
    if (!skin.bones.length || skin.bindPoses.length < skin.bones.length * 16) continue;
    const joints = skin.bones.map((id) => {
      const bone = byId.get(id);
      extraNodes.push({ name: bone?.path ?? `bone ${id}`, matrix: [...(bone?.world ?? IDENTITY_WORLD)] });
      return nodeBase + extraNodes.length - 1;
    });
    const inverseBindMatrices = addAccessor(
      new Uint8Array(Float32Array.from(skin.bindPoses.slice(0, skin.bones.length * 16)).buffer),
      5126,
      skin.bones.length,
      "MAT4",
      0,
    );
    const primitives: unknown[] = [];
    const submeshes = mesh.submeshes.length
      ? mesh.submeshes
      : [{ indexCount: mesh.indices.length, firstByte: 0, baseVertex: 0, firstVertex: 0, vertexCount: mesh.vertexCount, topology: 0, slot: 0 }];
    for (const submesh of submeshes) {
      if (submesh.topology !== 0) continue;
      const source = submeshIndices(mesh, submesh);
      const count = source.length;
      if (!count) continue;
      const positions = new Float32Array(count * 3);
      const normals = new Float32Array(count * 3);
      const uvs = new Float32Array(count * 2);
      const jointBytes = skin.bones.length > 255 ? new Uint16Array(count * 4) : new Uint8Array(count * 4);
      const weights = new Float32Array(count * 4);
      for (let corner = 0; corner < count; corner += 1) {
        const vertex = source[corner];
        positions[corner * 3] = mesh.positions[vertex * 3] ?? 0;
        positions[corner * 3 + 1] = mesh.positions[vertex * 3 + 1] ?? 0;
        positions[corner * 3 + 2] = mesh.positions[vertex * 3 + 2] ?? 0;
        normals[corner * 3] = mesh.normals ? (mesh.normals[vertex * 3] ?? 0) : 0;
        normals[corner * 3 + 1] = mesh.normals ? (mesh.normals[vertex * 3 + 1] ?? 1) : 1;
        normals[corner * 3 + 2] = mesh.normals ? (mesh.normals[vertex * 3 + 2] ?? 0) : 0;
        uvs[corner * 2] = mesh.uvs ? (mesh.uvs[vertex * 2] ?? 0) : 0;
        uvs[corner * 2 + 1] = mesh.uvs ? (mesh.uvs[vertex * 2 + 1] ?? 0) : 0;
        let sum = 0;
        for (let slot = 0; slot < 4; slot += 1) {
          const raw = mesh.skinJoints![vertex * 4 + slot] ?? 0;
          const weight = Math.max(0, mesh.skinWeights![vertex * 4 + slot] ?? 0);
          jointBytes[corner * 4 + slot] = Math.min(raw, skin.bones.length - 1);
          weights[corner * 4 + slot] = weight;
          sum += weight;
        }
        // glTF wants weights that add to one; a vertex with none leans wholly on its first bone.
        if (sum <= 0) {
          weights[corner * 4] = 1;
          jointBytes[corner * 4] = 0;
        } else if (Math.abs(sum - 1) > 0.001) {
          for (let slot = 0; slot < 4; slot += 1) weights[corner * 4 + slot] /= sum;
        }
      }
      const triangleCount = Math.floor(count / 3);
      const indices = new Uint32Array(triangleCount * 3);
      for (let index = 0; index < indices.length; index += 1) indices[index] = index;
      const bounds = {
        min: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
        max: [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
      };
      for (let index = 0; index < count; index += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          const value = positions[index * 3 + axis] ?? 0;
          bounds.min[axis] = Math.min(bounds.min[axis], value);
          bounds.max[axis] = Math.max(bounds.max[axis], value);
        }
      }
      const positionAccessor = addAccessor(new Uint8Array(positions.buffer), 5126, count, "VEC3", 34962, bounds);
      const normalAccessor = addAccessor(new Uint8Array(normals.buffer), 5126, count, "VEC3", 34962);
      const uvAccessor = addAccessor(new Uint8Array(uvs.buffer), 5126, count, "VEC2", 34962);
      const jointAccessor = addAccessor(new Uint8Array(jointBytes.buffer), skin.bones.length > 255 ? 5123 : 5121, count, "VEC4", 34962);
      const weightAccessor = addAccessor(new Uint8Array(weights.buffer), 5126, count, "VEC4", 34962);
      const indexAccessor =
        count > 65_535
          ? addAccessor(new Uint8Array(indices.buffer), 5125, indices.length, "SCALAR", 34963)
          : addAccessor(new Uint8Array(new Uint16Array(indices).buffer), 5123, indices.length, "SCALAR", 34963);
      const key = instance.materials[submesh.slot] || EMPTY_MATERIAL;
      if (key !== EMPTY_MATERIAL && !scene.assets.materialTextures.get(key)?.albedo) untextured.add(key);
      primitives.push({
        attributes: {
          POSITION: positionAccessor,
          NORMAL: normalAccessor,
          TEXCOORD_0: uvAccessor,
          JOINTS_0: jointAccessor,
          WEIGHTS_0: weightAccessor,
        },
        indices: indexAccessor,
        ...(key === EMPTY_MATERIAL ? {} : { material: materialIndex.get(key) ?? noneIndex }),
      });
      triangles += triangleCount;
    }
    if (!primitives.length) continue;
    skinnedMeshes.push({ name: skin.objectPath, primitives });
    extraNodes.push({ name: skin.objectPath, mesh: meshBase + skinnedMeshes.length - 1, skin: jsonSkins.length });
    skinnedRoots.push(nodeBase + extraNodes.length - 1);
    jsonSkins.push({ name: skin.objectPath, joints, inverseBindMatrices, skeleton: joints[0] });
  }

  const jsonImages: { name: string; mimeType: string; bufferView: number }[] = [];
  for (const image of images) {
    const placed = push(image.png);
    bufferViews.push({ buffer: 0, byteOffset: placed.byteOffset, byteLength: placed.byteLength });
    jsonImages.push({ name: image.key, mimeType: "image/png", bufferView: bufferViews.length - 1 });
  }

  const totalBinary = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (totalBinary > maxBytes) throw new Error(`This scene's geometry is ${totalBinary} bytes; the limit is ${maxBytes}.`);

  const sceneName = options.name ?? scene.name;
  const jsonNodes: Record<string, unknown>[] = staticPrimitives.length ? [{ name: sceneName, mesh: 0 }] : [];
  const jsonMeshes: Record<string, unknown>[] = staticPrimitives.length ? [{ name: sceneName, primitives: staticPrimitives }] : [];
  const animatedRoots: number[] = [];
  for (const [path, list] of animatedMeshes) {
    jsonNodes.push({ name: path, mesh: jsonMeshes.length });
    jsonMeshes.push({ name: path, primitives: list });
    animatedRoots.push(jsonNodes.length - 1);
  }
  jsonNodes.push(...extraNodes);
  jsonMeshes.push(...skinnedMeshes);
  const rootNodes = [...(staticPrimitives.length ? [0] : []), ...animatedRoots, ...skinnedRoots];
  const json = {
    asset: { version: "2.0", generator: "Penteract Unity Scene Importer" },
    scene: 0,
    scenes: [{ name: sceneName, nodes: rootNodes }],
    nodes: jsonNodes,
    meshes: jsonMeshes,
    ...(jsonSkins.length ? { skins: jsonSkins } : {}),
    ...(jsonMaterials.length ? { materials: jsonMaterials } : {}),
    ...(jsonImages.length
      ? {
          images: jsonImages,
          textures: jsonImages.map((_, index) => ({ sampler: 0, source: index })),
          samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
        }
      : {}),
    accessors,
    bufferViews,
    buffers: [{ byteLength: totalBinary }],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytes.length + jsonPad);
  jsonChunk.set(jsonBytes);
  jsonChunk.fill(0x20, jsonBytes.length); // JSON chunks pad with spaces, per the glTF spec
  const binPad = (4 - (totalBinary % 4)) % 4;
  const binChunk = new Uint8Array(totalBinary + binPad);
  let at = 0;
  for (const chunk of chunks) {
    binChunk.set(chunk, at);
    at += chunk.length;
  }
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x4654_6c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonChunk.length, true);
  view.setUint32(16, 0x4e4f_534a, true); // "JSON"
  out.set(jsonChunk, 20);
  view.setUint32(20 + jsonChunk.length, binChunk.length, true);
  view.setUint32(24 + jsonChunk.length, 0x004e_4942, true); // "BIN\0"
  out.set(binChunk, 28 + jsonChunk.length);

  return {
    bytes: out,
    report: {
      bytes: total,
      triangles,
      vertices: [...primitives.values()].reduce((sum, primitive) => sum + primitive.vertex, 0),
      materials: Math.max(1, jsonMaterials.length),
      primitives: jsonPrimitives.length,
      images: jsonImages.length,
      untexturedMaterials: [...untextured].map((key) => scene.assets.materials.get(key)?.name || key),
    },
  };
}

/**
 * Bake one submesh through a world matrix.
 *
 * A vertex is kept only when its position, UV and normal are all new, so a shared corner is one vertex and the file
 * stays a third of the size. Indices are rebased onto the primitive's own vertex table.
 */
function bakeSubmesh(
  mesh: UnityMesh,
  submesh: { indexCount: number; firstByte: number; topology: number; slot: number },
  world: readonly number[],
  base: number,
): { positions: number[]; normals: number[]; uvs: number[]; indices: number[]; vertices: number } {
  const source = submeshIndices(mesh, { ...submesh, baseVertex: 0, firstVertex: 0, vertexCount: mesh.vertexCount });
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const seen = new Map<string, number>();
  for (let index = 0; index + 2 < source.length; index += 3) {
    const corners = [source[index], source[index + 1], source[index + 2]];
    const triangle: number[] = [];
    // A degenerate triangle (two corners at one vertex) draws nothing and is dropped rather than kept as a stub.
    if (corners[0] === corners[1] || corners[1] === corners[2] || corners[0] === corners[2]) continue;
    for (const corner of corners) {
      const position = transformPoint(world as never, [
        mesh.positions[corner * 3],
        mesh.positions[corner * 3 + 1],
        mesh.positions[corner * 3 + 2],
      ]);
      const normal = mesh.normals
        ? transformNormal(world as never, [
            mesh.normals[corner * 3],
            mesh.normals[corner * 3 + 1],
            mesh.normals[corner * 3 + 2],
          ])
        : ([0, 1, 0] as const);
      const uv = mesh.uvs ? [mesh.uvs[corner * 2], mesh.uvs[corner * 2 + 1]] : [0, 0];
      const key = `${position[0]},${position[1]},${position[2]}|${normal[0]},${normal[1]},${normal[2]}|${uv[0]},${uv[1]}`;
      let vertex = seen.get(key);
      if (vertex === undefined) {
        vertex = base + positions.length / 3;
        seen.set(key, vertex);
        positions.push(position[0], position[1], position[2]);
        normals.push(normal[0], normal[1], normal[2]);
        uvs.push(uv[0], uv[1]);
      }
      triangle.push(vertex);
    }
    indices.push(triangle[0], triangle[1], triangle[2]);
  }
  return { positions, normals, uvs, indices, vertices: positions.length / 3 };
}

/** A texture row the GLB may need, when a caller builds one by hand (the project reader does this). */
export function pngForTexture(key: string, width: number, height: number, rgba: Uint8Array): { key: string; png: Uint8Array } {
  return { key, png: encodePng({ width, height, rgba }) };
}
