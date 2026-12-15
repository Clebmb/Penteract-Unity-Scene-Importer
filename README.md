# Penteract Unity Scene Importer

An official Penteract plugin that reads a Unity scene and everything it points at, and brings it
into Penteract at true size. A creator's project folder and a built `UnityFS` bundle both fill the
same scene model, so geometry, materials, textures, lights, colliders, audio, animation clips and
UI come in through one path.

**Scale rule: 1 Unity unit is 1 Penteract unit.** The report states the scene's own size and the
1.8-unit person height it was judged against, so a map can be checked at true size instead of
trusted.

- Plugin id: `moreobjects.unity-scene`
- Version: 1.0.0
- Format: `unity` — **Unity scene bundle** in the Map menu
- Tags: `world`, `utility`

![The Unity scene import entry in Penteract](docs/shots/unity-entry.png)

## What the plugin does

A **project folder** is read as Unity's own files: the `.unity` scene YAML, `.meta` GUIDs, `.mat`
materials, `.png` and `.tga` textures, `.obj` meshes, `.fbx`/`.glb`/`.gltf`/`.dae` through the
editor's model reader, and `.anim` clips. Prefab assets are not expanded.

A **built bundle** is read as a `UnityFS` container: versions 6 to 8, LZ4, LZ4HC, LZMA and
uncompressed blocks (LZHAM is refused by name), the block table and directory, a `SerializedFile`
with or without type trees, its `.resS` stream, and FSB5 sound banks.

The import is one undoable step in the editor. The map lands in the Map menu with the mesh visual
on, survives a reload and a restart, and Play works on it: the selected animation clip plays on its
target and loops, audio emitters are placed where the scene put them, and the body stands on the
mesh floor at human size.

Nothing is dropped in silence. Every item that could not be read arrives in `report.missing` with
its full original path and one sentence saying why. A texture in a format this build does not
decode is listed with that format's own name, never replaced with a flat colour.

## What an import keeps

- **The scene graph:** GameObjects and Transforms with full paths, local and world transforms,
  parents, children, layers, tags, the active flag and static flags.
- **Meshes:** vertices, indices, submeshes, UVs, normals, tangents, colours, bounds, packed vertex
  data, and skinned meshes with their bones, weights and bind poses as a skinned GLB. Each animated
  target is its own node so its clip can move it.
- **Materials and shaders:** Standard, URP and HDRP lit, toon and unlit shader families, with
  colour, maps, tiling, offset, transparency, cutout and cull mode. An unknown shader keeps its
  albedo and is reported with the closest match.
- **Textures:** decoded to PNG in the texture library, with names that trace back to the original
  path.
- **Colliders and lights:** box, sphere, capsule and mesh colliders; point, spot and directional
  lights; skybox, ambient, fog, lightmap atlases, light probes and reflection probes read and
  reported.
- **Audio:** decoded clips become WAV sounds in the sound library, and each `AudioSource` with
  decoded samples becomes a sound emitter at its own position, range, loop and volume.
- **Animation:** `AnimationClip` curves and `Animator` names are read; a simple or multi-axis move,
  a quaternion rotation and a single-object toggle are translated into Penteract playable motion.
  The clip the Animator names, else the first moving clip, is selected and plays in Play on its
  target while the rest of the scene stays still.
- **UI:** canvas hierarchy, text, images and buttons as flat panels with their pictures and
  strings; RectTransform anchors, pivot, offset min/max, sizeDelta, local scale and rotation solved
  against the parent rect; Horizontal, Vertical and Grid layout groups placing children in
  hierarchy order with Unity's padding, spacing and alignment, nested groups included.
- **The report:** what came in, what was refused or missing with its path, the scale sentence and
  the notes a person needs to judge the map.

## Formats

| File | What it is |
| --- | --- |
| `.unity` | A Unity scene in text YAML, with its `.meta` GUIDs and the assets beside it. |
| `.mat`, `.png`, `.tga`, `.obj` | Materials, textures and meshes a project scene points at. |
| `.fbx`, `.glb`, `.gltf`, `.dae` | Models read by the editor's own model reader. |
| `.anim` | Animation clips. |
| `.unity3d`, `.bundle`, `.unityfs` | A built `UnityFS` bundle holding a `SerializedFile` scene. |
| `.resS`, `.resource` | The stream a bundle's textures and clip samples live in. |
| FSB5 bank | FMOD sound bank inside a clip's stream: first sample PCM 16-bit or IMA ADPCM. |
| `.wav` | A project folder's PCM 8/16/24-bit or IMA ADPCM clip. |

## Install

From a Penteract checkout, validate the package and build the archive:

```sh
npm.cmd run plugin:validate -- plugins/unity-scene-importer/package
npm.cmd run plugin:pack -- plugins/unity-scene-importer/package --out plugins/unity-scene-importer/dist/unity-scene-importer-1.0.0.penteract-plugin.zip
```

In Penteract, open **Plugins → Add Plugin via Archive**, pick the zip, read the sheet and choose
**Install**. The plugin appears under **Plugins → Installed** as **Penteract Unity Scene Importer**.
The archive lands in `plugins/unity-scene-importer/dist/`, which stays out of this repository.
Nothing is published, tagged or released from this folder.

## Use

1. Open the **Map** menu and choose the **Unity scene bundle** format. Pick a `.unity3d`, `.bundle`
   or `.unityfs` file. A project folder is read through the map format's folder import and the
   host's `importUnityScene(host, { files, model })` call.
2. Read the dialog's report: object, mesh, triangle, material, texture, collider, light, audio,
   clip and UI counts, the scale sentence, and every missing or listed item with its path.
3. Choose **Apply to world**. The scene arrives at its own size in a world that holds it, with the
   mesh visual on and the map saved to the Map menu.
4. Press **Play** to walk the map and see the selected clip play. Leaving Play puts the animated
   object back where the scene put it.

From code, the host call is:

```ts
import { importUnityScene } from "../../src/plugins/unity-scene";

// host provides importBspWorld, setMapVisual, save and world; importSound and addAudioEmitter are optional.
const result = await importUnityScene(host, { bundle: bytes });
if (result.ok) console.log(result.report, result.message, result.mapId);
else console.error(result.message);
```

The reading core alone is enough for a tool that only wants to read:

```ts
import { importUnityBundle } from "../../plugins/unity-scene-importer/src/import";

const read = importUnityBundle(bundleBytes);
if (read.ok) console.log(read.report, read.scene, read.glb.bytes);
```

`importUnityBundleSliced` and `importUnityProjectSliced` run the same read in slices, reporting the
`read`, `objects`, `mesh` and `ready` stages with counts and giving the editor a frame between
slices, so a large scene never holds a frame.

## Tests

The suites live in the Penteract repository. From its root, run:

```sh
npx.cmd vitest run tests/unity-*.test.ts
npx.cmd playwright test tests/unity-map-clip.spec.ts tests/unity-map-audio.spec.ts --reporter=line
npm.cmd run typecheck
```

`tests/unity-*.test.ts` — 22 suites, 173 cases — cover the container, `SerializedFile`, type
trees, meshes, textures and their decoders, materials, skinned meshes, audio and FSB5, environment,
animation clips, UI anchors and layout groups, and both import paths. The bundles are synthetic,
built byte by byte.

`tests/unity-map-clip.spec.ts` imports a scene through the Map dialog, presses Play, reads the
drawn world position of the clip's target through `__viewport.clipNodeWorldPosition` at the start
and at half the clip, checks the static node stays still and leaving Play restores the target.
`tests/unity-map-audio.spec.ts` imports a scene with a PCM audio source and checks the world's
audio emitter and the decoded WAV in the sound library. Neither spec listens to a speaker; the
emitter and its asset id are the proof a headless browser can hold.

## Honest limits

Full details, one block at a time, are in [BLOCKED.md](BLOCKED.md).

- **The spawn marker needs a floor under it.** Play's spawn entry drops a marker with no solid
  floor below it and starts at the editing camera instead. Start Play from the editing camera or a
  selected object on a scene with no floor.
- **No real bundle is kept as test data.** Every bundle test builds synthetic bytes; the reader is
  checked against `docs/format.md`, not against a bundle from a shipped game.
- **Textures:** BC6H decodes mode 0 only; modes 1 to 13, HDR ASTC, ETC2 and blocks with
  out-of-range parameters are refused by name. Crunch is out of scope by decision. BC6H values
  above 1.0 are clamped to white and the peak is kept as the material's emission strength.
- **Audio:** Vorbis, MP3, XMA, ATRAC9 and FADPCM are refused by name; PCM and IMA ADPCM clips
  decode. A refused clip leaves the source without samples, listed in the report.
- **UI:** a Horizontal or Vertical layout group that controls child width or height, CanvasScaler,
  ContentSizeFitter, AspectRatioFitter, LayoutElement, any other layout group class, a zero-size
  or missing parent rect, a missing texture or a missing text string is listed by object path,
  not guessed. Sprites and atlases are not resolved as pictures.
- **Prefab instance overrides are not applied.** They are listed; only objects stored in the
  scene are read. A terrain collider, a skybox material, lightmap atlases and probe volumes are
  listed, not turned into Penteract terrain, sky or baked lighting.
- **A class with no type tree and no known layout is listed by class id** rather than guessed.
  The known-layout table covers GameObject, Transform, MeshFilter, Renderer, colliders, Light,
  AudioSource, MonoScript, Texture2D and Material.
- **A project folder needs the host call.** No plugin panel button opens the folder pick yet.
  `.fbx`, `.glb` and `.dae` models use the editor's own model reader; `.obj` is read here.
- **No release archive is published.** The package builds with `plugin:pack`, and the archive
  stays out of this repository.

## Docs

- [BLOCKED.md](BLOCKED.md) — what is not done, one block at a time, and how to unblock each.
- [docs/format.md](docs/format.md) — the byte layouts read, and where the sources disagree with
  the roadmap.
- The reading core also powers the Penteract VRChat Map Importer and the VRChat Character
  Importer: they share `src/`, so one place understands Unity.

## Planned features

The roadmap has 16 phases and **all 16 are built (16 of 16, 100%)**. What remains is listed above
as limits and named gaps, not unbuilt phases:

- A real `UnityFS` bundle kept as test data, once a shareable one exists, and tests that read its
  shaders, scripts and stripped type trees.
- The rest of BC6H's modes, HDR ASTC endpoints, ETC2, and sprite atlases resolved as pictures.
- Vorbis and the other refused audio codecs, keyed by the setup-header CRC or a documented sample
  layout.
- Preferred sizes for Text and Image, CanvasScaler, the fitters, LayoutElement and more layout
  groups, so a layout-group child sized by its content lands where Unity puts it.
- Prefab instance overrides applied to the hierarchy, baked lightmaps and probe volumes carried
  into the world, a skybox material mapped onto Penteract's sky, and a terrain collider turned into
  terrain.
- A plugin panel button that opens the folder pick for a project folder.
