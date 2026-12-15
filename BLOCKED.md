# Blocked

What is done: every phase is built. A Unity project folder or a built bundle imports at true size.
Meshes, materials, textures, lights, colliders, audio, animation clips and UI lay out as Unity does,
and Play works on an imported map.

What is not done is below, one block at a time. Each block says what it means in the app, how to
unblock it and how to carry on.

---

## The spawn marker needs a floor under it

Play's spawn entry checks for solid floor under a Spawn marker. When the marker has no solid floor
under it, the marker is dropped and Play starts at the editing camera instead.

**What it means in the app.** A Unity scene with walls and objects but no floor mesh under the
spawn point opens in Play at the editing camera, not at the spawn marker. The marker stays in the
world; the editor line says no Spawn marker was used and Play started at the editing camera.

**How to unblock it.** Put solid floor under the marker in the editor, or import a scene that has a
floor under its spawn point. The other way is a Play change: let the spawn search find floor; the
marker is only dropped when the world has no floor at all.

**How to carry on.** Use **Start Play at → Editing camera** or **→ Selected object** while the scene
has no floor, and keep the marker in the world for when the floor is added. The Unity clip spec
uses the editing-camera entry; its floor is a 16 × 16 mesh at y = 0.

---

## Real bundle test data is missing

Every bundle test builds its bytes in `tests/fixtures/unity-bundle.ts`: a real `SerializedFile`
(version 22) with type trees, wrapped in an LZ4 `UnityFS` bundle with a `.resS` stream. No bundle
from a shipped game is kept as test data.

**What it means in the app.** The reader is checked against the format notes in `docs/format.md`
and against synthetic bytes. A real bundle can name shaders, scripts and classes this PC has never
seen, strip its type trees, put pixels in an external stream, or use a compression the fixture does
not write. Anything unreadable is listed with its path and one sentence, never guessed.

**How to unblock it.** Put one real `.unity3d`, `.bundle` or `.unityfs` file on disk that may be
shared, read it with `importUnityBundle`, and add it or a test that reads it. A bundle that cannot
be shared stays outside this repository; the `.gitignore` keeps downloaded bundles and unshareable
fixtures out.

**How to carry on.** Synthetic bundles stay the spec, and the report names every item a real
bundle does not give. The formats the reader expects are recorded in `docs/format.md`.

---

## Textures are limited to the formats decoded

Decoded formats: RGBA32, RGB24, BGRA32, ARGB32, Alpha8, R16, RGBA4444, ARGB4444, RGB565, DXT1,
DXT5, BC4, BC5, BC7, BC6H mode 0, and ASTC LDR at all fourteen block sizes (4 × 4 through
12 × 12).

Refused by name: ETC2, BC6H modes 1 to 13, HDR ASTC endpoint modes (2, 3, 7, 11, 14 and 15), and a
BC6H or ASTC block whose parameters are out of range. Crunch is out of scope by decision: no
VRChat world needs it, so a DXT payload whose size does not match its header is refused with one
sentence that names Crunch.

**What it means in the app.** A texture in a refused format is listed in the report with its path
and the format's own name. The material keeps its colour and draws without that picture; nothing
is replaced with a flat colour. BC6H is HDR and eight bits are kept: a value above 1.0 is drawn
white, and the peak is kept as the material's emission strength with one note that names the
texture.

**How to unblock it.** Add the decoder for the refused format or mode. The BC6H modes need blocks
from a real encoder as the test oracle, because two independent decoders disagree with this one on
random blocks. Crunch needs its tables and a decision to bring it into scope. ASTC HDR needs its
colour endpoint modes.

**How to carry on.** Geometry, materials, lights and the rest of the scene still import. Each
refused texture keeps its full path in the missing list, and a material with no picture keeps its
albedo colour.

---

## UI items are listed by name rather than laid out

RectTransform anchors, pivot, offset min/max, sizeDelta, local scale and rotation are solved
against the parent rect. HorizontalLayoutGroup, VerticalLayoutGroup and GridLayoutGroup place their
children in hierarchy order with Unity's padding, spacing and alignment, including groups nested
inside groups.

These items are listed by object path with one sentence instead of being laid out:

- A Horizontal or Vertical layout group that controls a child's width or height: Unity takes that
  size from a preferred size (from Text, an Image or a LayoutElement), which this build does not
  compute. The child keeps its authored rect size and is listed.
- CanvasScaler, ContentSizeFitter, AspectRatioFitter and LayoutElement: not applied.
- Any other layout group class: not applied.
- A parent rect with zero width or height, or a parent with no RectTransform numbers: the child
  keeps its stored position and is listed.
- An Image or Button with no resolvable texture: drawn as an empty panel and listed. A text
  component with no string in the file is listed too. Sprites and atlases are not resolved as
  pictures.

**What it means in the app.** A panel placed by anchors or one of the three solved groups lands at
Unity's numbers, at 1 canvas unit = 1 Penteract unit. A panel whose size comes from a font or a
sprite, or whose canvas is scaled by CanvasScaler, keeps its authored rect, and its note and the
report list the component and the object by name.

**How to unblock it.** Read preferred sizes for Text (font metrics) and Image (sprite rect), apply
CanvasScaler's reference resolution and match mode, apply the fitters and LayoutElement, support
more layout groups, and resolve sprite atlases as pictures.

**How to carry on.** The solved cases stay exact. A listed element is not guessed: its path, the
component name and the reason are in the import report, and its stored rect stays visible in the
UI list.

---

## Audio is limited to the decoded compressions

Decoded: a `.wav` in a project folder in PCM 8, 16 and 24 bit, or IMA ADPCM; and a Unity 5.0+
`AudioClip` whose samples are the first sample of an FSB5 bank, as PCM 16-bit or IMA ADPCM.

Every other compression — Vorbis, MP3, XMA, ATRAC9 and FADPCM — is refused by its own name. Vorbis
is refused for a reason no decoder can set aside: FMOD removes the Vorbis setup header (the
codebooks and modes) from a bank at build time, so the packets alone cannot be decoded. A clip
that is refused is listed in the report with its path and format name, never played as silence.

**What it means in the app.** The `AudioSource` still imports with its position, range, loop,
volume and spatial flag; a source whose clip decoded becomes a sound emitter in the world. A
source whose clip is Vorbis or another refused compression has no samples, so it is listed with
its path and is not placed as an emitter.

**How to unblock it.** Vorbis needs a table of setup headers keyed by the CRC the bank holds in its
`VORBISDATA` chunk. The other codecs need their own decoders or a documented sample layout.

**How to carry on.** PCM and IMA ADPCM clips from a project folder or a bundle become WAV clips in
the sound library and emitters in the imported map; the refused clips stay named in the report.

---

## Smaller, named gaps

**What it means in the app.** These items are named in the report or in the docs, not guessed:
prefab overrides are not applied; a terrain collider is kept by its path and size; lightmap
atlases, light probe volumes, reflection probes and a skybox material are listed rather than baked
or mapped; a class with no type tree and no known layout is listed by class id; a project folder
has no plugin panel button that opens the folder pick; and no release archive is published.

**How to unblock it.** Apply prefab instance overrides to the hierarchy; turn a terrain collider
into terrain; carry baked lightmaps and probe volumes into the world; map a skybox material onto
Penteract's sky; add a known layout for the class that is listed; add a panel button that opens
the folder pick; and build a release archive when one is wanted.

**How to carry on.** The rest of the scene imports, and each gap keeps its full path and one
sentence in the report. The README's honest limits and the report say the same thing.

- **Prefab overrides are not applied.** A prefab instance's overrides are listed, not applied to
  the hierarchy; the scene's own objects are read.
- **Terrain colliders are listed.** Box, sphere, capsule and mesh colliders are read; a terrain
  collider is kept by its path and size, not turned into a terrain.
- **Lightmaps, light probe volumes and reflection probes are listed.** Their counts, atlases and
  boxes are kept and reported; Penteract re-lights the map instead of baking the atlas. A skybox
  material is kept by name and listed; Penteract's sky is its own.
- **A class with no type tree and no known layout is listed by class id.** The known-layout table
  covers GameObject, Transform, MeshFilter, Renderer, colliders, Light, AudioSource, MonoScript,
  Texture2D and Material; anything else is named rather than guessed.
- **A project folder has no plugin panel button that opens the folder pick.** A folder is read
  through the map format's folder import and the host call. `.fbx`, `.glb` and `.dae` models need
  the editor's own model reader; `.obj` is read here.
- **No release archive is published.** The package builds with `plugin:pack`, and the archive
  stays out of the repository. Nothing is tagged, released or uploaded from this folder.
