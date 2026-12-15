# Unity formats this plugin reads, and where the sources disagree with the roadmap

Every statement below was checked against a source before it was coded: the UnityFS layout summary on
`kalmarv.github.io/engine-wiki/engines/unity/archives/unityfs-bundles`, UnityPy's documented flag meanings
(`ArchiveFlags`: `CompressionTypeMask = 0x3f`, `BlocksAndDirectoryInfoCombined = 0x40`, `BlocksInfoAtTheEnd = 0x80`),
and Unity's own `UnityDataTools` notes for the SerializedFile header (`UnityBinaryFormat/SerializedFileDetector.cs`).
Where the roadmap and the source disagree, the source is followed here and the difference is written down.

## `UnityFS` container

| Field | Size | Note |
| --- | --- | --- |
| signature | 8 + NUL | `UnityFS\0` |
| format version | u32 BE | 6, 7 or 8 are read; anything else is refused by number |
| unity version | length-prefixed string, padded to 4 | e.g. `2022.3.62f2` |
| unity revision | length-prefixed string, padded to 4 | e.g. `2022.3.62f2` |
| bundle size | i64 BE | checked against the bytes given |
| compressed blocks-info size | u32 BE | |
| uncompressed blocks-info size | u32 BE | |
| flags | u32 BE | compression in the low six bits, `0x40` blocks-info at the end |

The block table then starts at a 16-byte boundary from the start of the file. Each block is
`{u32 uncompressed, u32 compressed, u16 flags}`. When `0x40` is clear the table and the directory sit
before the data; when it is set they follow it. Every integer in the container is big endian.

* **Divergence, compression ids.** The roadmap names LZ4, LZ4HC, LZMA and uncompressed. The source gives the
  ids: 0 none, 1 LZMA, 2/3 LZ4 and LZ4HC, 4 LZHAM. LZHAM is refused **by name** rather than decoded, because
  no LZHAM decoder is shipped with this plugin and a silent fallback would be a guess.
* **Divergence, LZMA.** The roadmap says "LZMA" as if the bundle carried the props. The source shows the LZMA
  block is a `.lzma` stream (5 property bytes, 8 size bytes, then the payload). The plugin takes a decoder
  callback instead of bundling a codec: `openUnityFs(bytes, { lzma })`. Without one it refuses by name.
* **Divergence, `0x80`.** The roadmap does not mention the old web-plugin flag. It is read and ignored, as the
  source describes, and the table offset comes from `0x40` alone.

## `SerializedFile`

Header: metadata size, file size, version (17–22 read), data offset, then three i64 sizes. The metadata is
16-byte aligned after the header and holds, in this order: unity version, target platform, `enableTypeTree`,
type count and type entries, object count and object entries, script types, externals, and a trailing user
information string.

* A type entry is **23 bytes** for a class other than MonoBehaviour and **39 bytes** for MonoBehaviour: the
  16-byte script id is present exactly for MonoBehaviour and for negative class ids.
* An object entry is **20 bytes** without a type tree and **24 bytes** with one (the extra u32 is the stripped
  type index).
* Externals are `{string path, i32 GUID, i32 type, string file name}`.

* **Divergence, the align flag.** The roadmap says "metadata alignment". The source says more: a type tree node
  flagged `kAlignBytes` (`0x4000`) **starts** on a four-byte boundary, so the padding belongs *before* the field.
  Aligning after the value reads every following field one to three bytes early and silently decodes nonsense —
  this was measured on a synthetic bundle before it was fixed. `type-tree.ts` aligns before.
* **Divergence, no type tree.** The roadmap says read known class layouts "per Unity version". This build reads
  one layout per class (`layouts.ts`: GameObject, Transform, MeshFilter, Renderer, colliders, Light,
  AudioSource, MonoScript, Texture2D, Material) and **lists** anything else by class id instead of guessing.
  A shipped bundle usually carries no type trees, so a class without a layout is a listed miss, not a wrong mesh.
* **Divergence, `.resS`.** The stream is named by `m_StreamData.path` (an `archive:/CAB-…/….resS` path). The
  plugin resolves it by base file name against the bundle's directory nodes, because the archive prefix differs
  between builds.

## Meshes

`m_VertexData` gives `m_VertexCount`, the channel count, and 12 channel descriptors of
`{u8 stream, u8 offset, u8 format, u8 dimension}`, followed by the byte count and the bytes themselves. Channel
0 is position, 1 normal, 4 the first UV set, 2 tangent, 3 colour. A stride is not assumed: each value is read at
its own channel offset inside its own stream. `m_CompressedMesh` is read first when present: a
`PackedFloatVector` holds three 10-bit values per 32-bit word, and the third value's top two bits give it
twelve bits and a wider range.

## Textures

`Texture2D` is a name, the width, height, format, mip count and flags, then `m_ImageData` followed by
`m_StreamData` (`{u64 offset, u32 size, string path}`). The pixels come from the stream when the size is
non-zero. Formats decoded: RGBA32, RGB24, BGRA32, ARGB32, Alpha8, R16, RGBA4444, ARGB4444, RGB565, DXT1, DXT5,
BC4, BC5, BC7, and BC6H in mode 0.

* **Divergence, the format list.** The roadmap names BC7, BC6H, ASTC and Crunch. BC7 is decoded. BC6H decodes one of its
  fourteen modes and refuses the other thirteen by name; ASTC decodes every block size Unity writes (4×4 to 12×12).
  Both are listed as missing
  with the format's own name, rather than decoded approximately or replaced with a flat colour: a BC6H or ASTC payload
  read as if it were DXT produces a wrong picture, and a wrong picture is worse than a listed miss.
* **BC6H, where the decoder comes from.** `src/bc6h.ts` is a TypeScript translation of `bcdec_bc6h_half()` from
  [`bcdec.h`](https://github.com/iOrange/bcdec) by Sergii Kudlai, offered under the MIT licence or public domain (the
  header lets the reader choose). `src/bc6h-tables.ts` holds the endpoint bit counts, the thirty-two two-region shapes,
  the two weight tables and each mode's field order, written by `scripts/extract-bc6h-tables.mjs` from that function
  rather than typed, because BC6H interleaves its fields differently in all fourteen modes. `tests/unity-bc6h.test.ts`
  compares blocks against **`texture2ddecoder-wasm` 0.2.0** (`decode_bc6`), a WebAssembly build of Perfare's
  Texture2DDecoder, an independent decoder.
* **BC6H is deliberately limited.** This is a stated limit, not an unfinished part left in silence: one of the fourteen modes
  decodes, the rest are refused by name, and the count is kept in `VERIFIED_MODES` in `src/bc6h.ts`. Two separate decoders
  (the WebAssembly build of Perfare's Texture2DDecoder and Khronos's own `bc6hu-rgb32f.wasm`) agree with each other and
  disagree with this one on the same block, so this decoder is wrong somewhere in the modes it does not draw. On random
  blocks the reference and the two others part ways, which suggests the endpoint deltas in those blocks are out of range:
  a real encoder never writes them, so the next test must use blocks from an encoder, not random bits. Until then a wall
  in those modes is listed as missing, which costs nobody a wrong picture.
* **BC6H, the tolerance.** A channel may differ from the oracle by **one step of eight bits**, because the two decoders
  round a clamped float to a byte at the half-way point differently. Mode 1 matches with **no** step at all. The other
  thirteen differ by more than that on the block tested, which is not rounding, so they are **refused by name** with the
  format's own mode number (2 to 14) and the reader lists the texture as missing. A mode joins `VERIFIED_MODES` in
  `src/bc6h.ts` when its block matches the oracle, so the limit shrinks one mode at a time and never turns into a wrong
  colour.
* **BC6H, the clamp.** BC6H is HDR, and a Penteract texture is eight bits a channel. A value above 1.0 is drawn white,
  never black, and the biggest value before clamping is kept as `emissionStrength` on the texture. The import report
  says so once, with the texture's full path, and a material whose emission map carries a peak above 1.0 gets that peak
  as its emission strength. The oracle writes blue, green, red, alpha and prints black for a reserved mode; this decoder
  writes red, green, blue, alpha and refuses a reserved mode by name, which is a stated difference from both.
* **ASTC: every block size Unity writes decodes (4×4, 5×5, 6×6, 8×8, 10×10, 12×12).** `src/astc.ts` translates
  [`richgel999/astc_dec`](https://github.com/richgel999/astc_dec) (`astc_decomp.cpp`, Apache-2.0, derived from Google's
  open source `deqp` `tcuAstcUtil.cpp`), LDR only. `src/astc-tables.ts` is written out by
  `scripts/extract-astc-tables.mjs` from that file (256 trit rows, 128 quint rows — the packed quint index is seven bits
  wide, so a block can never reach the other 128 rows the C declares). Colour endpoint modes 2, 3, 7, 11, 14 and 15 are
  HDR and are refused with the mode's number; so are a void-extent block with the HDR flag, reserved block modes, and
  block parameters out of range for the block size. If one block of a texture is refused, the whole texture is listed as
  missing with the block number and the reason; nothing draws as a flat colour.

  Checked on real-encoder images from `google/astc-codec`'s test data: `footprint_4x4.astc` (64 blocks),
  `atlas_small_4x4.astc` (4096 blocks), `footprint_5x5.astc` (49 blocks), `atlas_small_5x5.astc` (2704 blocks),
  `footprint_6x6.astc` (36 blocks), `atlas_small_6x6.astc` (1849 blocks), `footprint_8x8.astc` (16 blocks),
  `atlas_small_8x8.astc` (1024 blocks), `footprint_10x10.astc` (16 blocks) and `footprint_12x12.astc` (9 blocks) —
  9863 blocks in all. Against `dds-ktx-parser` 2.0.0 (MIT), which decodes all ASTC block sizes, every one of the 9863
  blocks agrees with this port with **zero** difference on every channel. Against
  `texture2ddecoder-wasm` 1.2.6 (`decode_astc`) every block is within **one** step of eight bits, because the two
  decoders round at the half-way point differently; its output is BGRA and is swapped before comparing. That is the
  tolerance. `tests/unity-astc.test.ts` holds the trace of block 63 of `footprint_4x4.astc` — the dual-plane,
  single-partition block whose mismatch with both references found the one fault in the first port: `bitTransferSigned`
  reads its first argument as the delta field and writes the base into its second, and colour endpoint modes 5, 9 and
  13 had those two swapped. The 5×5, 6×6, 8×8, 10×10 and 12×12 stages added only the block footprint: the weight grid
  size check, the texel loop, the void-extent texel count and the texture-size byte count use the block's own width
  and height, and the weight and endpoint decoding is unchanged. ASTC is therefore complete for LDR, which is what
  Unity writes; HDR blocks are still refused by name.
* **Crunch is out of scope by decision.** Crunch is a DXT stream with tables of its own that a bundle carries instead
  of the bytes. No VRChat world needs it. A DXT payload whose size does not match its header is still recognised and
  refused with one sentence that names Crunch, so the person sees why and not a silent miss.
* **BC7, where the decoder comes from.** `src/bc7.ts` is a TypeScript translation of `bcdec_bc7()` from
  [`bcdec.h`](https://github.com/iOrange/bcdec) by Sergii Kudlai, offered under the MIT licence or public
  domain (the header lets the reader choose). `src/bc7-tables.ts` holds that function's partition and weight
  tables, copied out of the header by a script rather than typed, because a mistyped partition decodes a wall
  into plausible wrong pixels. `tests/unity-bc7.test.ts` checks ten blocks — one per mode and two that name no
  mode — against `texture2ddecoder` 0.1.2 (MIT), an independent decoder, so the tables and the bit order are
  checked by something other than this code.

## Skinned meshes

A `SkinnedMeshRenderer` (class 137) names its own mesh, a list of bone `Transform`s in the mesh's own order and a root
bone. The mesh carries four bone indices and four weights per vertex (channels 13 and 12) and a bind pose per bone.

* **A bone is a Transform, not an object.** A `m_Bones` pointer names the Transform; the scene model is built from
  GameObjects, so each pointer is matched to the GameObject that owns that Transform before the GLB writes its joints.
* **The GLB gets a skin.** `glb.ts` writes `JOINTS_0` (unsigned byte, or unsigned short past 255 bones), `WEIGHTS_0`
  (float, normalised to add to one), `inverseBindMatrices` straight from the mesh's own bind poses, and one node per
  bone carrying that bone's world matrix. A skinned vertex is moved by its joints alone, so its position stays in the
  mesh's own space and the skinned mesh is not also baked into the static one.
* **A skin that cannot bend is said out loud.** A renderer with no bone the scene holds, or a mesh with no weight
  channels (a compressed mesh, or one stored without a skin), is drawn in its bind pose and listed with the reason in
  the report. The mesh is never dropped.

## Unity project folders

A `.unity`, `.mat` or `.prefab` file is a sequence of `--- !u!<class> &<fileId>` documents, each a mapping
indented by two spaces, lists of `- key: value`, and flow mappings `{x: 1, y: 2}`.

* **Divergence, list indentation.** Unity writes a block list at the **key's own** indent
  (`m_Component:` then `- component: {fileID: 101}` at the same column). A parser that requires deeper
  indentation drops the rest of the document; that was measured on a real-shaped scene document, and
  `yaml.ts` accepts both forms.
* **Divergence, GUIDs.** A GUID is 32 hex characters and may be all digits; it stays a string, because turning
  it into a number loses the reference and every texture lookup then fails silently.
* **Divergence, models.** The roadmap lists `.fbx`. This plugin reads `.obj` itself and hands `.fbx`, `.glb`,
  `.dae` to the editor's own model reader, because Penteract already has one and two readers for one format is
  how they drift apart.
