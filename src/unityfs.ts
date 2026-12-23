/**
 * Penteract Unity Scene Importer — the UnityFS container.
 *
 * Layout, as measured in shipped bundles and recorded in `docs/format.md`:
 *
 * ```
 * "UnityFS\0"                        signature
 * u32                                format version (6, 7, 8)
 * string                             player version, NUL-terminated
 * string                             engine version, NUL-terminated
 * u64                                bundle size (the file's length)
 * u32                                compressed block-table size
 * u32                                uncompressed block-table size
 * u32                                flags
 * (align 16 when the format version is 7 or later)
 * [block table]                      `compressedBlocksInfoSize` bytes, compressed by the low six flag bits
 * [data blocks]                      each block's own compression, in table order
 * ```
 *
 * The block table, once decompressed, is a 16-byte hash, a block list and a file list. A block is 10 bytes: u32
 * uncompressed size, u32 compressed size, u16 flags. A file is i64 offset, i64 size, u32 flags and a NUL-terminated
 * path, where the offset is into the concatenation of every decompressed block. All of it is big-endian.
 *
 * The flags: low six bits are the block table's compression (0 none, 1 LZMA, 2 LZ4, 3 LZ4HC, 4 LZHAM); `0x40` means the
 * directory and the block table are one blob; `0x80` means the block table sits at the end of the file. Every flag that
 * this build cannot honour is refused by name, never by crashing.
 */
import { Cursor, UNITY_READ_LIMITS, UnityFormatError, startsWith } from "./binary";
import { decodeLzma } from "./lzma";
import { decompressLz4Stream } from "./lz4";
import { decryptUnityCnBlock } from "./unity-cn";

export const UNITYFS_SIGNATURE = "UnityFS";

/** Compression ids as Unity writes them in the low six flag bits and in a block's own flags. */
export const UNITYFS_COMPRESSION = Object.freeze({
  none: 0,
  lzma: 1,
  lz4: 2,
  lz4hc: 3,
  lzham: 4,
} as const);

export type UnityFsCompression = keyof typeof UNITYFS_COMPRESSION;

export const UNITYFS_FLAGS = Object.freeze({
  compressionMask: 0x3f,
  blocksAndDirectoryCombined: 0x40,
  blocksInfoAtEnd: 0x80,
  oldWebPluginCompatibility: 0x100,
  /** Documented by the format notes as “pad the data to 16 bytes”; UnityPy reads the same bit as a flag. */
  padData: 0x200,
  /** Unity 6 / VRChat UnityCN encryption: every data block is wrapped in AES-256-GCM envelopes. */
  unityCnEncrypted: 0x400,
});

export interface UnityFsHeader {
  readonly signature: string;
  readonly format: number;
  readonly playerVersion: string;
  readonly engineVersion: string;
  readonly size: number;
  readonly compressedBlocksInfoSize: number;
  readonly uncompressedBlocksInfoSize: number;
  readonly flags: number;
  /** The name of the table's compression, for the report. */
  readonly compression: UnityFsCompression;
  /** Byte where the data blocks start. */
  readonly dataOffset: number;
  /** Byte where the block table starts, whether it is before or after the data. */
  readonly blocksInfoOffset: number;
  readonly blocksInfoAtEnd: boolean;
}

export interface UnityFsBlock {
  readonly index: number;
  readonly uncompressedSize: number;
  readonly compressedSize: number;
  readonly flags: number;
  readonly compression: UnityFsCompression;
  /** Byte in the file where this block's compressed bytes start. */
  readonly offset: number;
}

/** One file inside the bundle. `flags & 4` is a SerializedFile; `0` is a stream (`.resS`, `.resource`). */
export interface UnityFsNode {
  readonly path: string;
  readonly offset: number;
  readonly size: number;
  readonly flags: number;
  /** True for a SerializedFile node, which is the one the reader parses. */
  readonly serialized: boolean;
}

/** A decompressor for LZMA. The plugin ships one; a caller may still pass its own. */
export type UnityFsLzmaDecoder = (bytes: Uint8Array, expectedSize: number) => Uint8Array;

export interface UnityFsOpenOptions {
  /** A replacement LZMA decoder; default is the plugin's own. */
  readonly lzma?: UnityFsLzmaDecoder;
  /** A lower cap than the module's own, when a caller wants one. */
  readonly maxBytes?: number;
  /** The 32-byte UnityCN AES-256-GCM key for an encrypted bundle (header flag 0x400). */
  readonly decryptionKey?: Uint8Array;
}

export interface UnityFsArchive {
  readonly header: UnityFsHeader;
  readonly blocks: readonly UnityFsBlock[];
  readonly nodes: readonly UnityFsNode[];
  /** The decompressed block data, exactly as the nodes index it. */
  readonly data: Uint8Array;
}

export function isUnityFs(bytes: Uint8Array): boolean {
  return startsWith(bytes, `${UNITYFS_SIGNATURE}\0`);
}

/** True when a byte range looks like a bare SerializedFile (the container without a UnityFS wrapper). */
export function isSerializedFile(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, false);
  if (version < 17 || version > 22) return false;
  const metadataSize =
    version >= 22 ? view.getUint32(0x14, false) : view.getUint32(0, false);
  return metadataSize > 0 && metadataSize < bytes.length;
}

function compressionName(flags: number, where: string): UnityFsCompression {
  const id = flags & UNITYFS_FLAGS.compressionMask;
  switch (id) {
    case UNITYFS_COMPRESSION.none:
      return "none";
    case UNITYFS_COMPRESSION.lzma:
      return "lzma";
    case UNITYFS_COMPRESSION.lz4:
      return "lz4";
    case UNITYFS_COMPRESSION.lz4hc:
      return "lz4hc";
    case UNITYFS_COMPRESSION.lzham:
      throw new UnityFormatError(
        `${where} is LZHAM-compressed (flag 4). This build decodes none, LZMA, LZ4 and LZ4HC, and refuses LZHAM rather than guessing.`,
      );
    default:
      throw new UnityFormatError(`${where} declares compression ${id}, which no UnityFS flag defines.`);
  }
}

/** Read the header only, so a wizard can show a bundle's format before decompressing anything. */
export function readUnityFsHeader(bytes: Uint8Array): UnityFsHeader {
  if (!isUnityFs(bytes))
    throw new UnityFormatError(
      startsWith(bytes, "UnityRaw")
        ? "This is a UnityRaw bundle (the pre-UnityFS container). This build reads UnityFS versions 6 to 8; unpack it with a current Unity build."
        : "This file does not start with the UnityFS signature.",
    );
  const cursor = new Cursor(bytes);
  const signature = cursor.cstring("signature", 16);
  const format = cursor.u32("format version");
  if (format < 6 || format > 8)
    throw new UnityFormatError(
      `This bundle is UnityFS format ${format}. This build reads formats 6, 7 and 8, whose block tables are the same; an older or newer layout is not guessed.`,
    );
  const playerVersion = cursor.cstring("player version", 256);
  const engineVersion = cursor.cstring("engine version", 256);
  const size = cursor.u64("bundle size");
  if (size !== bytes.length)
    throw new UnityFormatError(
      `This bundle says it is ${size} bytes, but the file is ${bytes.length}. The bundle is truncated or padded.`,
    );
  const compressedBlocksInfoSize = cursor.u32("block-table size");
  const uncompressedBlocksInfoSize = cursor.u32("block-table size, uncompressed");
  const flags = cursor.u32("flags");
  const compression = compressionName(flags, "This bundle's block table");
  if ((flags & UNITYFS_FLAGS.blocksAndDirectoryCombined) === 0)
    throw new UnityFormatError(
      "This bundle keeps its block table and its directory in two blobs (flag 0x40 is clear), a UnityFS 6 layout with a size the header does not carry. This build reads the combined layout.",
    );
  if ((flags & 0x8000_0000) !== 0)
    throw new UnityFormatError(
      `This bundle's flags are 0x${flags.toString(16)}, which sets a bit no documented UnityFS flag defines.`,
    );
  if (format >= 7) cursor.align(16);
  const blocksInfoAtEnd = (flags & UNITYFS_FLAGS.blocksInfoAtEnd) !== 0;
  if (compressedBlocksInfoSize === 0 || compressedBlocksInfoSize > size)
    throw new UnityFormatError(
      `This bundle's block table declares ${compressedBlocksInfoSize} bytes, which cannot be in a ${size}-byte file.`,
    );
  if (uncompressedBlocksInfoSize > UNITY_READ_LIMITS.bytes)
    throw new UnityFormatError(
      `This bundle's block table expands to ${uncompressedBlocksInfoSize} bytes; this build reads up to ${UNITY_READ_LIMITS.bytes}.`,
    );
  const blocksInfoOffset = blocksInfoAtEnd ? size - compressedBlocksInfoSize : cursor.position;
  if (!blocksInfoAtEnd) cursor.skip(compressedBlocksInfoSize);
  const dataOffset = blocksInfoAtEnd ? cursor.position : cursor.position;
  return {
    signature,
    format,
    playerVersion,
    engineVersion,
    size,
    compressedBlocksInfoSize,
    uncompressedBlocksInfoSize,
    flags,
    compression,
    dataOffset,
    blocksInfoOffset,
    blocksInfoAtEnd,
  };
}

function decodeBlockTable(bytes: Uint8Array, compression: UnityFsCompression, expected: number): Uint8Array {
  if (expected > UNITY_READ_LIMITS.bytes)
    throw new UnityFormatError(`The block table expands to ${expected} bytes; this build reads up to ${UNITY_READ_LIMITS.bytes}.`);
  switch (compression) {
    case "none":
      if (bytes.length !== expected)
        throw new UnityFormatError(
          `The block table is stored, so it should be ${expected} bytes, but ${bytes.length} are there.`,
        );
      return bytes.slice();
    case "lz4":
    case "lz4hc":
      return decompressLz4Stream(bytes, expected);
    case "lzma":
      return decodeLzma(bytes, expected);
    case "lzham":
      throw new UnityFormatError("This bundle's block table is LZHAM-compressed, which this build refuses.");
  }
}

function readBlockTable(table: Uint8Array): { blocks: UnityFsBlock[]; nodes: UnityFsNode[] } {
  const cursor = new Cursor(table);
  cursor.skip(16); // uncompressed data hash; Unity writes it and both open-source readers ignore it
  const blockCount = cursor.i32("block count");
  if (blockCount < 0 || blockCount > UNITY_READ_LIMITS.entries)
    throw new UnityFormatError(`This bundle declares ${blockCount} blocks, which is not a block count.`);
  const blocks: UnityFsBlock[] = [];
  for (let index = 0; index < blockCount; index += 1) {
    const uncompressedSize = cursor.u32(`block ${index} size`);
    const compressedSize = cursor.u32(`block ${index} size, compressed`);
    const flags = cursor.u16(`block ${index} flags`);
    blocks.push({
      index,
      uncompressedSize,
      compressedSize,
      flags,
      compression: compressionName(flags, `Block ${index}`),
      offset: 0,
    });
  }
  const nodeCount = cursor.i32("file count");
  if (nodeCount < 0 || nodeCount > UNITY_READ_LIMITS.entries)
    throw new UnityFormatError(`This bundle declares ${nodeCount} files, which is not a file count.`);
  const nodes: UnityFsNode[] = [];
  for (let index = 0; index < nodeCount; index += 1) {
    const offset = cursor.i64(`file ${index} offset`);
    const size = cursor.i64(`file ${index} size`);
    const flags = cursor.u32(`file ${index} flags`);
    const path = cursor.cstring(`file ${index} name`, 1024);
    if (offset < 0 || size < 0)
      throw new UnityFormatError(`File ${index} (${path}) has a negative offset or size.`);
    nodes.push({ path, offset, size, flags, serialized: (flags & 4) !== 0 });
  }
  return { blocks, nodes };
}

/**
 * Open a bundle: read the table, decompress every block, and hand back the concatenated data with its directory.
 *
 * All the blocks are decompressed because a node can span any range of the concatentation; a bundle is at most the
 * size the caller allowed, so this is one pass and no allocation per node.
 */
export function openUnityFs(bytes: Uint8Array, options: UnityFsOpenOptions = {}): UnityFsArchive {
  const header = readUnityFsHeader(bytes);
  const encrypted = (header.flags & UNITYFS_FLAGS.unityCnEncrypted) !== 0;
  if (encrypted && !options.decryptionKey)
    throw new UnityFormatError(
      "This is an encrypted Unity 6 (UnityCN) bundle. It needs its 32-byte decryption key; a VRChat world's key is derived from its wrld_… world id, while an avatar's key is issued by VRChat for that file.",
    );
  const maxBytes = options.maxBytes ?? UNITY_READ_LIMITS.bytes;
  const tableBytes = bytes.subarray(
    header.blocksInfoOffset,
    header.blocksInfoOffset + header.compressedBlocksInfoSize,
  );
  let table: Uint8Array;
  if (header.compression === "lzma") {
    table = (options.lzma ?? decodeLzma)(tableBytes, header.uncompressedBlocksInfoSize);
    if (table.length !== header.uncompressedBlocksInfoSize)
      throw new UnityFormatError(
        `The block table decoded to ${table.length} bytes; its header says ${header.uncompressedBlocksInfoSize}.`,
      );
  } else {
    table = decodeBlockTable(tableBytes, header.compression, header.uncompressedBlocksInfoSize);
  }
  const { blocks: rawBlocks, nodes } = readBlockTable(table);
  const blocks: UnityFsBlock[] = [];
  let total = 0;
  for (const block of rawBlocks) {
    total += block.uncompressedSize;
    if (total > maxBytes)
      throw new UnityFormatError(
        `This bundle's blocks expand to ${total} bytes; this import reads up to ${maxBytes}.`,
      );
  }
  const data = new Uint8Array(total);
  let fileOffset = header.dataOffset;
  let written = 0;
  for (const block of rawBlocks) {
    const end = fileOffset + block.compressedSize;
    if (end > bytes.length)
      throw new UnityFormatError(
        `Block ${block.index} needs ${block.compressedSize} bytes at ${fileOffset}, past the file's ${bytes.length}.`,
      );
    const rawChunk = bytes.subarray(fileOffset, end);
    const chunk = encrypted ? decryptUnityCnBlock(rawChunk, options.decryptionKey!) : rawChunk;
    const decoded = decodeDataBlock(block, chunk, options);
    data.set(decoded, written);
    blocks.push({ ...block, offset: fileOffset });
    written += decoded.length;
    fileOffset = end;
  }
  for (const node of nodes) {
    if (node.offset + node.size > data.length)
      throw new UnityFormatError(
        `The bundle lists ${node.path} at ${node.offset} for ${node.size} bytes, but its blocks hold ${data.length}.`,
      );
  }
  return { header, blocks, nodes, data };
}

function decodeDataBlock(block: UnityFsBlock, chunk: Uint8Array, options: UnityFsOpenOptions): Uint8Array {
  switch (block.compression) {
    case "none": {
      if (chunk.length !== block.uncompressedSize)
        throw new UnityFormatError(
          `Block ${block.index} is stored, so it should be ${block.uncompressedSize} bytes, but ${chunk.length} are there.`,
        );
      return chunk.slice();
    }
    case "lz4":
    case "lz4hc":
      return decompressLz4Stream(chunk, block.uncompressedSize);
    case "lzma": {
      const decoded = (options.lzma ?? decodeLzma)(chunk, block.uncompressedSize);
      if (decoded.length !== block.uncompressedSize)
        throw new UnityFormatError(
          `Block ${block.index} decoded to ${decoded.length} bytes; its table entry says ${block.uncompressedSize}.`,
        );
      return decoded;
    }
    case "lzham":
      throw new UnityFormatError(`Block ${block.index} is LZHAM-compressed, which this build refuses.`);
  }
}

/** One node's bytes, by its directory entry. */
export function nodeBytes(archive: UnityFsArchive, node: UnityFsNode): Uint8Array {
  return archive.data.subarray(node.offset, node.offset + node.size);
}
