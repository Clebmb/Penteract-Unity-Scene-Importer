/**
 * Penteract Unity Scene Importer — type trees.
 *
 * A SerializedFile inside a bundle normally stores a tree for every type: a flat, depth-first list of nodes, each with
 * a type name, a field name, a byte size and meta flags. That tree is what makes the bundle readable without a table of
 * C++ class layouts for every Unity version, so this reader walks the tree and never guesses a field.
 *
 * Node layout (32 bytes; 24 in versions 17 and 18, which have no reference-type hash):
 *
 * ```
 * i16 version
 * u8  level
 * u8  type flags
 * u32 type-name offset   (top bit set: an index into Unity's common string table, which a bundle does not carry)
 * u32 name offset
 * i32 byte size          (-1 where the size varies)
 * i32 index
 * u32 meta flags         0x4000: align the cursor to 4 bytes after this value
 * u64 reference type hash (version 19 and later)
 * ```
 */
import { Cursor, UNITY_READ_LIMITS, UnityFormatError } from "./binary";

/** The meta flag that makes the reader align after a value. UnityPy calls it `kAlignBytes`. */
export const TYPE_TREE_ALIGN = 0x4000;
/** A `ManagedReferenceRegistry`: its presence means the object has `[SerializeReference]` fields. */
export const TYPE_TREE_MANAGED_REFERENCE = 0x4000;
export const TYPE_TREE_IS_ARRAY = 0x01;
export const TYPE_TREE_IS_MANAGED_REFERENCE = 0x02;

/**
 * Unity's built-in type-tree string table, used when a string offset has its high bit set. The table grows only by
 * appending, so the Unity 6.3 entries cover older files too. Taken from AssetRipper/UnityPy (facts, not code).
 */
const COMMON_STRINGS = new Map<number, string>([
  [0, "AABB"], [5, "AnimationClip"], [19, "AnimationCurve"], [34, "AnimationState"], [49, "Array"],
  [55, "Base"], [60, "BitField"], [69, "bitset"], [76, "bool"], [81, "char"], [86, "ColorRGBA"],
  [96, "Component"], [106, "data"], [111, "deque"], [117, "double"], [124, "dynamic_array"],
  [138, "FastPropertyName"], [155, "first"], [161, "float"], [167, "Font"], [172, "GameObject"],
  [183, "Generic Mono"], [196, "GradientNEW"], [208, "GUID"], [213, "GUIStyle"], [222, "int"],
  [226, "list"], [231, "long long"], [241, "map"], [245, "Matrix4x4f"], [256, "MdFour"],
  [263, "MonoBehaviour"], [277, "MonoScript"], [288, "m_ByteSize"], [299, "m_Curve"],
  [307, "m_EditorClassIdentifier"], [331, "m_EditorHideFlags"], [349, "m_Enabled"], [359, "m_ExtensionPtr"],
  [374, "m_GameObject"], [387, "m_Index"], [395, "m_IsArray"], [405, "m_IsStatic"], [416, "m_MetaFlag"],
  [427, "m_Name"], [434, "m_ObjectHideFlags"], [452, "m_PrefabInternal"], [469, "m_PrefabParentObject"],
  [490, "m_Script"], [499, "m_StaticEditorFlags"], [519, "m_Type"], [526, "m_Version"], [536, "Object"],
  [543, "pair"], [548, "PPtr<Component>"], [564, "PPtr<GameObject>"], [581, "PPtr<Material>"],
  [596, "PPtr<MonoBehaviour>"], [616, "PPtr<MonoScript>"], [633, "PPtr<Object>"], [646, "PPtr<Prefab>"],
  [659, "PPtr<Sprite>"], [672, "PPtr<TextAsset>"], [688, "PPtr<Texture>"], [702, "PPtr<Texture2D>"],
  [718, "PPtr<Transform>"], [734, "Prefab"], [741, "Quaternionf"], [753, "Rectf"], [759, "RectInt"],
  [767, "RectOffset"], [778, "second"], [785, "set"], [789, "short"], [795, "size"], [800, "SInt16"],
  [807, "SInt32"], [814, "SInt64"], [821, "SInt8"], [827, "staticvector"], [840, "string"],
  [847, "TextAsset"], [857, "TextMesh"], [866, "Texture"], [874, "Texture2D"], [884, "Transform"],
  [894, "TypelessData"], [907, "UInt16"], [914, "UInt32"], [921, "UInt64"], [928, "UInt8"],
  [934, "unsigned int"], [947, "unsigned long long"], [966, "unsigned short"], [981, "vector"],
  [988, "Vector2f"], [997, "Vector3f"], [1006, "Vector4f"], [1015, "m_ScriptingClassIdentifier"],
  [1042, "Gradient"], [1051, "Type*"], [1057, "int2_storage"], [1070, "int3_storage"], [1083, "BoundsInt"],
  [1093, "m_CorrespondingSourceObject"], [1121, "m_PrefabInstance"], [1138, "m_PrefabAsset"],
  [1152, "FileSize"], [1161, "Hash128"], [1169, "RenderingLayerMask"], [1188, "fixed_array"],
  [1200, "EntityId"], [1209, "LoadableObjectId"], [1226, "LoadableSceneId"],
]);

export interface TypeTreeNode {
  readonly type: string;
  readonly name: string;
  readonly level: number;
  readonly byteSize: number;
  readonly metaFlags: number;
  readonly typeFlags: number;
  readonly index: number;
  readonly children: readonly TypeTreeNode[];
}

export interface TypeTree {
  readonly nodes: readonly TypeTreeNode[];
  readonly root: TypeTreeNode;
  /** The type's dependency indices (version 21 and later), when the type is ordinary. */
  readonly dependencies: readonly number[];
  /** Old fixture/tool bundles pad before an aligned field; real Unity 6 bundles pad after it. */
  readonly alignBefore?: boolean;
}

/** A decoded Unity value: primitives stay primitives, objects stay objects, arrays stay arrays. */
export type UnityValue = number | bigint | boolean | string | Uint8Array | UnityValue[] | { [key: string]: UnityValue };

const INTEGER_TYPES = new Set([
  "SInt8",
  "UInt8",
  "char",
  "SInt16",
  "UInt16",
  "short",
  "ushort",
  "SInt32",
  "UInt32",
  "int",
  "unsigned int",
  "SInt64",
  "UInt64",
  "FileSize",
  "long long",
  "unsigned long long",
]);
const FLOAT_TYPES = new Set(["float", "double", "Float", "Double"]);

export function readTypeTree(cursor: Cursor, version: number, isReference = false): TypeTree {
  const nodeCount = cursor.i32("type-tree node count");
  const stringBufferSize = cursor.i32("type-tree string size");
  if (nodeCount <= 0 || nodeCount > 200_000)
    throw new UnityFormatError(`A type tree declares ${nodeCount} nodes, which is not a node count.`);
  if (stringBufferSize < 0 || stringBufferSize > UNITY_READ_LIMITS.treeStrings)
    throw new UnityFormatError(
      `A type tree's strings are ${stringBufferSize} bytes; this build reads up to ${UNITY_READ_LIMITS.treeStrings}.`,
    );
  const nodeBytes = version >= 19 ? 32 : 24;
  const raw: { version: number; level: number; typeFlags: number; typeOffset: number; nameOffset: number; byteSize: number; index: number; metaFlags: number }[] = [];
  for (let index = 0; index < nodeCount; index += 1) {
    raw.push({
      version: cursor.i16(`node ${index} version`),
      level: cursor.u8(`node ${index} level`),
      typeFlags: cursor.u8(`node ${index} flags`),
      typeOffset: cursor.u32(`node ${index} type offset`),
      nameOffset: cursor.u32(`node ${index} name offset`),
      byteSize: cursor.i32(`node ${index} byte size`),
      index: cursor.i32(`node ${index} index`),
      metaFlags: cursor.u32(`node ${index} meta flags`),
    });
    if (nodeBytes === 32) cursor.skip(8); // reference type hash: zero in every node measured
  }
  const strings = cursor.take(stringBufferSize, "type-tree strings");
  const readString = (offset: number): string => {
    // A top bit indexes Unity's built-in common string table; real bundles use it for standard type and field names.
    if ((offset & 0x8000_0000) !== 0) {
      const common = offset & 0x7fff_ffff;
      return COMMON_STRINGS.get(common) ?? `#common:${common}`;
    }
    if (offset >= strings.length) return "";
    let end = offset;
    while (end < strings.length && strings[end] !== 0) end += 1;
    let text = "";
    for (let index = offset; index < end; index += 1) text += String.fromCharCode(strings[index]);
    return text;
  };
  const roots: TypeTreeNode[] = [];
  const stack: { node: TypeTreeNode; children: TypeTreeNode[]; level: number }[] = [];
  for (const node of raw) {
    if (node.level > UNITY_READ_LIMITS.treeDepth)
      throw new UnityFormatError(
        `A type tree nests ${node.level} levels deep; this build reads up to ${UNITY_READ_LIMITS.treeDepth}.`,
      );
    while (stack.length && stack[stack.length - 1].level >= node.level) {
      const done = stack.pop()!;
      const built: TypeTreeNode = { ...done.node, children: done.children };
      if (stack.length) stack[stack.length - 1].children.push(built);
      else roots.push(built);
    }
    stack.push({
      node: {
        type: readString(node.typeOffset),
        name: readString(node.nameOffset),
        level: node.level,
        byteSize: node.byteSize,
        metaFlags: node.metaFlags,
        typeFlags: node.typeFlags,
        index: node.index,
        children: [],
      },
      children: [],
      level: node.level,
    });
  }
  while (stack.length) {
    const done = stack.pop()!;
    const built: TypeTreeNode = { ...done.node, children: done.children };
    if (stack.length) stack[stack.length - 1].children.push(built);
    else roots.push(built);
  }
  if (!roots.length) throw new UnityFormatError("A type tree has no root node.");
  const dependencies: number[] = [];
  if (version >= 21 && !isReference) {
    // A stored tree in version 21 and later is followed by the type's dependency indices. A reference type carries
    // three names there instead, which the type entry reads with `readReferenceStrings`.
    const count = cursor.i32("type dependency count");
    if (count < 0 || count > 100_000)
      throw new UnityFormatError(`A type tree declares ${count} dependencies, which is not a count.`);
    for (let index = 0; index < count; index += 1) dependencies.push(cursor.i32("dependency"));
  }
  return { nodes: raw as never, root: roots[0], dependencies };
}

/** Read the three strings a reference type stores where an ordinary type stores dependencies. */
export function readReferenceStrings(cursor: Cursor): { className: string; namespace: string; assembly: string } {
  return {
    className: cursor.string("reference class"),
    namespace: cursor.string("reference namespace"),
    assembly: cursor.string("reference assembly"),
  };
}

function isArrayNode(node: TypeTreeNode): boolean {
  return node.type === "Array" || (node.children.length === 2 && node.children[0].name === "size" && node.children[1].name === "data");
}

type AlignMode = "before" | "after";

function alignNode(cursor: Cursor, node: TypeTreeNode): void {
  if ((node.metaFlags & TYPE_TREE_ALIGN) !== 0) cursor.align(4);
}

/**
 * Read one value described by a node.
 *
 * A node with children is an object, except an `Array`, whose children are `size` and `data`. A leaf is a primitive,
 * a string, or a byte range whose layout the tree does not describe (which is kept as bytes rather than dropped).
 */
function readNodeValue(cursor: Cursor, node: TypeTreeNode, mode: AlignMode): UnityValue {
  // Real bundles describe a string as a `string` node with a char `Array` child; the wire layout is still an i32
  // length and padded bytes, so read it as one aligned string before the generic wrapper unwraps the child array.
  if (node.type === "string") return cursor.alignedString("a string field");
  // A TypelessData blob is an i32 byte count followed by that many raw bytes; it is not an Array even though its
  // two children are named `size` and `data`.
  if (node.type === "TypelessData" && node.children.length) {
    const sizeNode = node.children.find((child) => child.name === "size") ?? node.children[0]!;
    const count = readTreeNode(cursor, sizeNode, mode);
    const length = typeof count === "number" ? count : Number(count);
    if (!Number.isFinite(length) || length < 0 || length > UNITY_READ_LIMITS.bytes)
      throw new UnityFormatError(`A TypelessData field declares ${String(count)} bytes.`);
    return cursor.take(length, "a byte field").slice();
  }
  // Unity wraps a whole `vector` in one `Array` child, and the array is the value; keeping the wrapper would make
  // every reader ask for `m_Component.Array` instead of `m_Component`.
  if (node.children.length === 1 && isArrayNode(node.children[0])) return readTreeNode(cursor, node.children[0], mode);
  if (isArrayNode(node)) {
    const sizeNode = node.children[0];
    const dataNode = node.children[1];
    const count = readTreeNode(cursor, sizeNode, mode);
    const length = typeof count === "number" ? count : Number(count);
    if (!Number.isFinite(length) || length < 0 || length > UNITY_READ_LIMITS.entries)
      throw new UnityFormatError(`An array in the type tree declares ${String(count)} elements.`);
    const items: UnityValue[] = [];
    for (let index = 0; index < length; index += 1) items.push(readTreeNode(cursor, dataNode, mode));
    return items;
  }
  if (node.children.length) {
    const value: Record<string, UnityValue> = {};
    for (const child of node.children) value[child.name || `field${child.index}`] = readTreeNode(cursor, child, mode);
    return value;
  }
  const type = node.type;
  if (type === "bool") {
    return cursor.u8("a boolean") !== 0;
  }
  if (type === "SInt8") return cursor.i8();
  if (type === "UInt8" || type === "char") return cursor.u8();
  if (type === "SInt16" || type === "short") return cursor.i16();
  if (type === "UInt16" || type === "ushort") return cursor.u16();
  if (INTEGER_TYPES.has(type)) {
    if (type === "SInt64" || type === "long long") return cursor.i64();
    if (type === "UInt64" || type === "unsigned long long" || type === "FileSize") return cursor.u64();
    return cursor.i32();
  }
  if (FLOAT_TYPES.has(type)) {
    return type === "double" || type === "Double" ? cursor.f64() : cursor.f32();
  }
  if (type === "TypelessData") {
    // A byte range whose count the sibling `size` already gave, or the node's own byte size.
    const size = node.byteSize > 0 ? node.byteSize : 0;
    return cursor.take(size, "a byte field").slice();
  }
  // An unknown leaf: keep the stated number of bytes so the rest of the object still lands where it should.
  if (node.byteSize > 0) return cursor.take(node.byteSize, `a ${type || "byte"} field`).slice();
  return cursor.u8();
}

export function readTreeNode(cursor: Cursor, node: TypeTreeNode, mode: AlignMode = "after"): UnityValue {
  if (mode === "before") alignNode(cursor, node);
  const value = readNodeValue(cursor, node, mode);
  if (mode === "after") alignNode(cursor, node);
  return value;
}

/** Read a whole object by its tree; the returned value is the root node's object. */
export function readObjectByTree(cursor: Cursor, tree: TypeTree): Record<string, UnityValue> {
  const value = readTreeNode(cursor, tree.root, tree.alignBefore ? "before" : "after");
  return value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array)
    ? (value as Record<string, UnityValue>)
    : { value };
}

/* -------------------------------------------------------------------------------------------------------------- */
/* Named access, so a reader can ask for a field and get a clear sentence when the tree has no such field.        */
/* -------------------------------------------------------------------------------------------------------------- */

export type UnityObject = Record<string, UnityValue>;

export function field(object: UnityObject, name: string): UnityValue | undefined {
  return object[name];
}

export function numberField(object: UnityObject, name: string, fallback = 0): number {
  const value = object[name];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return fallback;
}

export function stringField(object: UnityObject, name: string, fallback = ""): string {
  const value = object[name];
  return typeof value === "string" ? value : fallback;
}

export function objectField(object: UnityObject, name: string): UnityObject | null {
  const value = object[name];
  return value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array)
    ? (value as UnityObject)
    : null;
}

export function arrayField(object: UnityObject, name: string): UnityValue[] {
  const value = object[name];
  return Array.isArray(value) ? value : [];
}

export function bytesField(object: UnityObject, name: string): Uint8Array {
  const value = object[name];
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    const bytes = new Uint8Array(value.length);
    for (let index = 0; index < value.length; index += 1) bytes[index] = Number(value[index]) & 0xff;
    return bytes;
  }
  return new Uint8Array(0);
}

/** A `PPtr<T>`: file 0 is this file, file n is external n − 1, and path 0 is null. */
export interface UnityPointer {
  readonly fileId: number;
  readonly pathId: number;
}

export function pointerField(object: UnityObject, name: string): UnityPointer | null {
  const value = objectField(object, name);
  if (!value) return null;
  const fileId = numberField(value, "m_FileID", numberField(value, "fileID", 0));
  const pathId = numberField(value, "m_PathID", numberField(value, "pathID", 0));
  if (pathId === 0) return null;
  return { fileId, pathId };
}
