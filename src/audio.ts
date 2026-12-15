/**
 * Penteract Unity Scene Importer — audio clips, decoded to WAV.
 *
 * A Penteract world plays its sound from the sound library, so an imported clip has to be samples rather than a pointer
 * into a Unity file. This module decodes the two clip shapes that carry plain samples and writes a WAV of them:
 *
 * * a **WAV file** in a project folder: PCM 8, 16 and 24 bit, plus IMA ADPCM (`wFormatTag` 0x11), which is what a
 *   creator's own `.wav` may be;
 * * a **Unity `AudioClip`** whose samples sit in the file's `.resource` stream. From Unity 5.0 on that stream is an
 *   FMOD `FSB5` sound bank, and the clip's sound is its first sample: PCM 16-bit is read as stored, and IMA ADPCM is
 *   decoded from the bank's own blocks by `fsb5.ts`. An older or hand-made stream with no bank falls back to the clip
 *   header's sample count, which decides where the samples start, so no header length is assumed.
 *
 * Every other compression — Vorbis, MP3, XMA, ATRAC9, FADPCM — is refused **by its own name**, and the clip is then
 * listed as missing with its path. Vorbis is refused because FMOD removes the setup header from a bank: the audio
 * packets alone cannot be decoded by this importer, by Penteract, or by a general Ogg decoder. A clip that cannot be
 * decoded is never played as silence.
 */
import { numberField, objectField, stringField, bytesField, type UnityObject } from "./type-tree";
// `decodeImaAdpcmSample` is the FSB5 block decoder; this file's own `decodeImaAdpcm` reads a `.wav`'s blocks.
import {
  FSB5_CODEC,
  decodeImaAdpcm as decodeImaAdpcmSample,
  fsb5CodecName,
  fsb5FirstSample,
  isFsb5,
  readFsb5,
  readFsb5Pcm16,
} from "./fsb5";

/** Unity's `AudioCompressionFormat`, which decides what the samples are. */
export const AUDIO_COMPRESSION = Object.freeze({
  pcm: 0,
  vorbis: 1,
  adpcm: 2,
  mp3: 3,
  vag: 4,
  hevag: 5,
  xma: 6,
  aac: 7,
  gcadpcm: 8,
  atrac9: 9,
} as const);

const COMPRESSION_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: "PCM",
  1: "Vorbis",
  2: "ADPCM",
  3: "MP3",
  4: "VAG",
  5: "HEVAG",
  6: "XMA",
  7: "AAC",
  8: "GCADPCM",
  9: "ATRAC9",
});

export function audioCompressionName(id: number): string {
  return COMPRESSION_NAMES[id] ?? `format ${id}`;
}

export interface DecodedAudio {
  /** A playable WAV of the clip's own samples. */
  readonly wav: Uint8Array;
  readonly seconds: number;
  readonly sampleRate: number;
  readonly channels: number;
  /** The sample format this importer decoded, in its own words: `PCM 16-bit`, `IMA ADPCM`. */
  readonly format: string;
}

export type AudioRead = { readonly ok: true; readonly audio: DecodedAudio } | { readonly ok: false; readonly reason: string };

/* -------------------------------------------------------------------------------------------------------------- */
/* WAV in, samples out                                                                                             */
/* -------------------------------------------------------------------------------------------------------------- */

const IMA_STEP = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060,
  1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484,
  7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
]);

const IMA_INDEX = new Int8Array([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);

/** One IMA ADPCM nibble: the standard decoder, with the four-bit step index carried between samples. */
function imaNibble(nibble: number, state: { predictor: number; index: number }): number {
  const step = IMA_STEP[state.index]!;
  state.index = Math.max(0, Math.min(88, state.index + IMA_INDEX[nibble & 0x0f]!));
  let value = Math.floor(step / 8);
  if (nibble & 1) value += Math.floor(step / 4);
  if (nibble & 2) value += Math.floor(step / 2);
  if (nibble & 4) value += step;
  state.predictor += nibble & 8 ? -value : value;
  state.predictor = Math.max(-32768, Math.min(32767, state.predictor));
  return state.predictor;
}

function decodeImaAdpcm(data: Uint8Array, blockAlign: number): Int16Array {
  const out: number[] = [];
  // A block is a 16-bit prediction, a step index and then the nibbles; a smaller block cannot be one.
  if (blockAlign < 6) return Int16Array.from([]);
  for (let block = 0; block + blockAlign <= data.length; block += blockAlign) {
    const view = new DataView(data.buffer, data.byteOffset + block, blockAlign);
    const state = { predictor: view.getInt16(0, true), index: view.getUint8(2) };
    if (state.index > 88) state.index = 88;
    out.push(state.predictor);
    for (let at = 4; at < blockAlign; at += 1) {
      const byte = data[block + at]!;
      out.push(imaNibble(byte & 0x0f, state));
      out.push(imaNibble((byte >> 4) & 0x0f, state));
    }
  }
  return Int16Array.from(out);
}

function readChunks(bytes: Uint8Array): Map<string, Uint8Array> {
  const chunks = new Map<string, Uint8Array>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (start + size > bytes.length) break;
    chunks.set(id, bytes.subarray(start, start + size));
    at = start + size + (size % 2);
  }
  return chunks;
}

/** True when the bytes start with a RIFF/WAVE header. */
export function isWav(bytes: Uint8Array): boolean {
  return (
    bytes.length > 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  );
}

/** A WAV file as samples. A format this reader does not decode is refused by its own number and name. */
export function readWav(bytes: Uint8Array): AudioRead {
  if (!isWav(bytes)) return { ok: false, reason: "This file does not start with a RIFF/WAVE header." };
  const chunks = readChunks(bytes);
  const format = chunks.get("fmt ");
  const data = chunks.get("data");
  if (!format || format.length < 16) return { ok: false, reason: "This WAV has no format chunk." };
  if (!data) return { ok: false, reason: "This WAV has no data chunk." };
  const view = new DataView(format.buffer, format.byteOffset, format.byteLength);
  const tag = view.getUint16(0, true);
  const channels = view.getUint16(2, true);
  const sampleRate = view.getUint32(4, true);
  const blockAlign = view.getUint16(12, true) || 1;
  const bits = view.getUint16(14, true);
  if (tag === 0x11) {
    const samples = decodeImaAdpcm(data, blockAlign);
    const wav = wavFromSamples(samples, channels, sampleRate);
    return {
      ok: true,
      audio: { wav, seconds: samples.length / channels / sampleRate, sampleRate, channels, format: "IMA ADPCM" },
    };
  }
  if (tag !== 1 && tag !== 0xfffe)
    return { ok: false, reason: `This WAV uses format tag 0x${tag.toString(16)}, which is not PCM or IMA ADPCM.` };
  if (bits !== 8 && bits !== 16 && bits !== 24)
    return { ok: false, reason: `This WAV is ${bits}-bit PCM; this importer decodes 8, 16 and 24-bit PCM.` };
  const samples = pcmSamples(data, bits);
  const wav = wavFromSamples(samples, channels, sampleRate);
  return {
    ok: true,
    audio: { wav, seconds: samples.length / channels / sampleRate, sampleRate, channels, format: `PCM ${bits}-bit` },
  };
}

/** Samples from little-endian PCM bytes, always as 16-bit values, so one writer can write every clip. */
export function pcmSamples(bytes: Uint8Array, bits: 8 | 16 | 24): Int16Array {
  if (bits === 8) {
    const out = new Int16Array(bytes.length);
    for (let at = 0; at < bytes.length; at += 1) out[at] = (bytes[at]! - 128) * 256;
    return out;
  }
  if (bits === 16) {
    const count = Math.floor(bytes.length / 2);
    const out = new Int16Array(count);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 0; at < count; at += 1) out[at] = view.getInt16(at * 2, true);
    return out;
  }
  const frame = 3;
  const count = Math.floor(bytes.length / frame);
  const out = new Int16Array(count);
  for (let at = 0; at < count; at += 1) {
    const low = bytes[at * 3]!;
    const middle = bytes[at * 3 + 1]!;
    const high = bytes[at * 3 + 2]!;
    const value = (high << 16) | (middle << 8) | low;
    out[at] = Math.max(-32768, Math.min(32767, value >> 8));
  }
  return out;
}

/** One WAV of 16-bit samples, which is the one shape this importer writes and Penteract plays. */
export function wavFromSamples(samples: Int16Array, channels: number, sampleRate: number): Uint8Array {
  const blockAlign = Math.max(1, channels) * 2;
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const text = (at: number, value: string): void => {
    for (let index = 0; index < value.length; index += 1) out[at + index] = value.charCodeAt(index);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let at = 0; at < samples.length; at += 1) view.setInt16(44 + at * 2, samples[at]!, true);
  return out;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* A Unity AudioClip                                                                                               */
/* -------------------------------------------------------------------------------------------------------------- */

export interface UnityAudioClip {
  readonly name: string;
  readonly path: string;
  readonly channels: number;
  readonly sampleRate: number;
  readonly sampleCount: number;
  readonly compression: number;
}

/** The clip's own header fields, which are what the samples are measured against. */
export function readAudioClipHeader(object: UnityObject, path: string): UnityAudioClip {
  return {
    name: stringField(object, "m_Name") || path.replace(/^.*\//, ""),
    path,
    channels: Math.max(1, numberField(object, "m_Channels", 1)),
    sampleRate: numberField(object, "m_Frequency", 44100),
    sampleCount: numberField(object, "m_SampleCount"),
    compression: numberField(object, "m_CompressionFormat", -1),
  };
}

/**
 * A clip's samples from its own bytes.
 *
 * Unity's sound data is a sequence of subsounds; the first one is the clip's own samples. `m_SampleCount` decides how
 * many there are, so any channel-info block in front of them is skipped by arithmetic rather than by an assumed length:
 * the sample bytes are the last `sampleCount × channels × 2` bytes of what the stream holds.
 */
/**
 * A clip whose stream is an FSB5 bank: the bank's first sample is the sound.
 *
 * The bank says the codec, the rate, the channels and the frame count, so the report's numbers come from the encoded
 * data rather than from the clip header, which also covers a clip whose header disagrees with its bank.
 */
function readAudioClipBank(clip: UnityAudioClip, stream: Uint8Array): AudioRead {
  const read = readFsb5(stream);
  if (!read.ok) return { ok: false, reason: read.reason };
  const sample = fsb5FirstSample(read.bank);
  if (!sample) return { ok: false, reason: "This FSB5 sound bank holds no sample." };
  const codecName = fsb5CodecName(read.bank.codec);
  const finish = (samples: Int16Array, format: string): AudioRead => ({
    ok: true,
    audio: {
      wav: wavFromSamples(samples, sample.channels, sample.frequency),
      seconds: sample.sampleCount / sample.frequency,
      sampleRate: sample.frequency,
      channels: sample.channels,
      format,
    },
  });
  if (read.bank.codec === FSB5_CODEC.vorbis) {
    const crc = sample.vorbisCrc === undefined ? "" : ` Its setup header CRC is 0x${sample.vorbisCrc.toString(16).toUpperCase().padStart(8, "0")}.`;
    return {
      ok: false,
      reason:
        "This clip is Vorbis. Unity's bank keeps only the audio packets: FMOD removes the Vorbis setup header (the " +
        "codebooks and modes) at build time, and these packets cannot be decoded without it, by this importer or by " +
        `an Ogg Vorbis decoder.${crc}`,
    };
  }
  if (read.bank.codec === FSB5_CODEC.imaAdpcm) {
    const decoded = decodeImaAdpcmSample(sample);
    return decoded.ok ? finish(decoded.samples, "IMA ADPCM") : { ok: false, reason: decoded.reason };
  }
  if (read.bank.codec === FSB5_CODEC.pcm16) {
    const decoded = readFsb5Pcm16(sample);
    return decoded.ok ? finish(decoded.samples, "PCM 16-bit") : { ok: false, reason: decoded.reason };
  }
  void clip;
  return { ok: false, reason: `This clip's bank holds ${codecName} samples, which this importer lists by name rather than decoding.` };
}

export function readAudioClip(clip: UnityAudioClip, stream: Uint8Array | null): AudioRead {
  // A Unity 5.0 clip's sound is an FSB5 bank, whatever the clip header's compression field says.
  if (stream && isFsb5(stream)) return readAudioClipBank(clip, stream);
  if (clip.compression !== AUDIO_COMPRESSION.pcm) {
    const name = audioCompressionName(clip.compression);
    return {
      ok: false,
      reason: `This clip is ${name}-compressed and its sound is not in an FSB5 bank this importer can read; it is listed by its format name.`,
    };
  }
  if (!stream || stream.length === 0) return { ok: false, reason: "This PCM clip's samples are not in the file the bundle points at." };
  const expected = clip.sampleCount * clip.channels * 2;
  if (expected <= 0) return { ok: false, reason: "This clip declares no samples." };
  if (stream.length < expected)
    return {
      ok: false,
      reason: `This clip says it has ${clip.sampleCount} samples, which is ${expected} bytes, but its stream holds ${stream.length}.`,
    };
  const samples = pcmSamples(stream.subarray(stream.length - expected), 16);
  const wav = wavFromSamples(samples, clip.channels, clip.sampleRate);
  return {
    ok: true,
    audio: {
      wav,
      seconds: clip.sampleCount / clip.sampleRate,
      sampleRate: clip.sampleRate,
      channels: clip.channels,
      format: "PCM 16-bit",
    },
  };
}

/** The stream name a clip's `m_Resource` names, when it has one. */
export function audioClipStreamName(object: UnityObject): string {
  const resource = objectField(object, "m_Resource");
  const stream = resource ? objectField(resource, "m_StreamData") : null;
  const path = stream ? stringField(stream, "path") : "";
  if (path) return path;
  const bundle = objectField(object, "m_Resource") && objectField(objectField(object, "m_Resource")!, "m_Source");
  void bundle;
  void bytesField;
  return "";
}
