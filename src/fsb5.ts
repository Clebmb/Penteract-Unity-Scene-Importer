/**
 * Penteract Unity Scene Importer — the FSB5 sound bank a Unity clip keeps its sound in.
 *
 * From Unity 5.0 on an `AudioClip` stores its samples as an FMOD sound bank: `FSB5`, a header of 0x3C bytes
 * (0x40 for version 0), one 64-bit header per sample, a name table, then the data. A sample header packs the frequency
 * id, the channel count, where its data starts and how many frames it holds, and may be followed by chunks that give
 * the rate in Hz, the channel count, DSP coefficients, or the CRC of a Vorbis setup header FMOD left out.
 *
 * The one codec this reader decodes is FMOD's IMA ADPCM, which is what Unity's `ADPCM` compression writes: a frame is
 * 0x24 bytes per channel and decodes to 64 samples per channel, with a per-block first sample and step index and 63
 * four-bit nibbles, low nibble first. Mono and stereo use FSB's Xbox IMA layout — every channel's 4-byte header, then
 * 4-byte groups of eight nibbles, one channel in turn. More than two channels put every channel's 16-bit first sample
 * and step index up front, then 2-byte groups of four nibbles per channel.
 *
 * PCM 16-bit needs no decoding and is read straight out of the bank. Vorbis is refused by name: the bank keeps only
 * the audio packets, and FMOD removes the setup header (the codebooks and modes) at build time, so the stream cannot
 * be decoded by this importer, by Penteract, or by a general Ogg decoder, without that header.
 *
 * Ported from Fmod5Sharp (MIT, © 2021 Sam Byass) and python-fsb5 (MIT, © 2016 Simon Pinfold), through the layout
 * notes in unity-asset-reader's `packages/audio` (MIT).
 */

/** FMOD's `FMOD_SOUND_FORMAT`: the codec of every sample in a bank. */
export const FSB5_CODEC = Object.freeze({
  none: 0,
  pcm8: 1,
  pcm16: 2,
  pcm24: 3,
  pcm32: 4,
  pcmFloat: 5,
  gcadpcm: 6,
  imaAdpcm: 7,
  vag: 8,
  hevag: 9,
  xma: 10,
  mpeg: 11,
  celt: 12,
  at9: 13,
  xwma: 14,
  vorbis: 15,
  fadpcm: 16,
  opus: 17,
} as const);

const CODEC_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: "no codec",
  1: "FSB PCM8",
  2: "FSB PCM16",
  3: "FSB PCM24",
  4: "FSB PCM32",
  5: "FSB PCM float",
  6: "GCADPCM",
  7: "IMA ADPCM",
  8: "VAG",
  9: "HEVAG",
  10: "XMA",
  11: "MPEG",
  12: "CELT",
  13: "ATRAC9",
  14: "XWMA",
  15: "Vorbis",
  16: "FADPCM",
  17: "Opus",
});

export function fsb5CodecName(codec: number): string {
  return CODEC_NAMES[codec] ?? `FSB codec ${codec}`;
}

/** FMOD's frequency ids, for a sample header with no rate chunk. */
const FREQUENCIES = [4000, 8000, 11000, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 96000];
const CHANNELS = [1, 2, 6, 8];

const CHUNK_CHANNELS = 1;
const CHUNK_FREQUENCY = 2;
const CHUNK_DSPCOEFF = 7;
const CHUNK_VORBISDATA = 11;

/** One sample of a bank: its rate, its channels, its frames, and its encoded bytes as a view. */
export interface Fsb5Sample {
  readonly frequency: number;
  readonly channels: number;
  readonly sampleCount: number;
  readonly data: Uint8Array;
  /** GCADPCM only: 16 coefficients per channel, from the `DSPCOEFF` chunk. */
  readonly dspCoefficients?: readonly Int16Array[];
  /** Vorbis only: the CRC-32 of the setup header FMOD removed, from `VORBISDATA`. */
  readonly vorbisCrc?: number;
}

export interface Fsb5Bank {
  readonly version: number;
  readonly codec: number;
  readonly samples: readonly Fsb5Sample[];
}

export type Fsb5Read = { readonly ok: true; readonly bank: Fsb5Bank } | { readonly ok: false; readonly reason: string };

/** True when the bytes start with the `FSB5` magic. */
export function isFsb5(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 && bytes[0] === 0x46 && bytes[1] === 0x53 && bytes[2] === 0x42 && bytes[3] === 0x35
  );
}

/** Read a bank: its header, every sample header with its chunks, and where each sample's bytes are. */
export function readFsb5(bytes: Uint8Array): Fsb5Read {
  if (!isFsb5(bytes)) return { ok: false, reason: "These bytes do not start with the FSB5 magic." };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 0x3c) return { ok: false, reason: `This FSB5 bank is ${bytes.length} bytes, too short for a header.` };
  const version = view.getUint32(4, true);
  if (version > 1) return { ok: false, reason: `This FSB5 bank has version ${version}; this reader reads 0 and 1.` };
  const count = view.getUint32(8, true);
  const sampleHeadersSize = view.getUint32(12, true);
  const nameTableSize = view.getUint32(16, true);
  const dataSize = view.getUint32(20, true);
  const codec = view.getUint32(24, true);
  const headerSize = version === 0 ? 0x40 : 0x3c;
  const dataStart = headerSize + sampleHeadersSize + nameTableSize;
  if (dataStart + dataSize > bytes.length)
    return {
      ok: false,
      reason: `This FSB5 bank needs ${dataStart + dataSize} bytes but holds ${bytes.length}.`,
    };
  const headersEnd = headerSize + sampleHeadersSize;
  if (headersEnd > bytes.length) return { ok: false, reason: "This FSB5 bank's sample headers run past its end." };

  type Header = { frequency: number; channels: number; sampleCount: number; dataOffset: number; dspCoefficients?: readonly Int16Array[]; vorbisCrc?: number };
  const headers: Header[] = [];
  let at = headerSize;
  const need = (size: number): boolean => at + size <= headersEnd;
  for (let index = 0; index < count; index += 1) {
    if (!need(8)) return { ok: false, reason: `This FSB5 bank stops inside sample header ${index}.` };
    const lo = view.getUint32(at, true);
    const hi = view.getUint32(at + 4, true);
    at += 8;
    let more = (lo & 1) === 1;
    const frequencyId = (lo >>> 1) & 0x0f;
    let channels = CHANNELS[(lo >>> 5) & 3]!;
    const dataOffset = ((lo >>> 7) + (hi & 3) * 2 ** 25) * 32;
    const sampleCount = hi >>> 2;
    let frequency: number | undefined;
    let dspCoefficients: Int16Array[] | undefined;
    let vorbisCrc: number | undefined;
    while (more) {
      if (!need(4)) return { ok: false, reason: `This FSB5 bank stops inside the chunks of sample ${index}.` };
      const word = view.getUint32(at, true);
      at += 4;
      more = (word & 1) === 1;
      const size = (word >>> 1) & 0xffffff;
      const type = word >>> 25;
      if (!need(size)) return { ok: false, reason: `This FSB5 bank stops inside a chunk of sample ${index}.` };
      const bodyAt = at;
      at += size;
      if (type === CHUNK_FREQUENCY) {
        if (size !== 4) return { ok: false, reason: `FSB5 sample ${index}: a frequency chunk is ${size} bytes, not four.` };
        frequency = view.getUint32(bodyAt, true);
      } else if (type === CHUNK_CHANNELS) {
        if (size !== 1) return { ok: false, reason: `FSB5 sample ${index}: a channel chunk is ${size} bytes, not one.` };
        channels = bytes[bodyAt]!;
      } else if (type === CHUNK_DSPCOEFF) {
        // 16 coefficients (big-endian) then 14 bytes this reader ignores, per channel.
        if (size !== 0x2e * channels)
          return { ok: false, reason: `FSB5 sample ${index}: ${size} bytes of DSP coefficients for ${channels} channels.` };
        dspCoefficients = [];
        for (let channel = 0; channel < channels; channel += 1) {
          const coefficients = new Int16Array(16);
          for (let k = 0; k < 16; k += 1) coefficients[k] = view.getInt16(bodyAt + channel * 0x2e + k * 2, false);
          dspCoefficients.push(coefficients);
        }
      } else if (type === CHUNK_VORBISDATA) {
        if (size < 4) return { ok: false, reason: `FSB5 sample ${index}: a Vorbis data chunk is ${size} bytes, under four.` };
        vorbisCrc = view.getUint32(bodyAt, true);
      }
    }
    if (frequency === undefined) {
      frequency = FREQUENCIES[frequencyId];
      if (frequency === undefined)
        return { ok: false, reason: `FSB5 sample ${index} names frequency id ${frequencyId} and has no rate chunk.` };
    }
    const header: Header = { frequency, channels, sampleCount, dataOffset };
    if (dspCoefficients) header.dspCoefficients = dspCoefficients;
    if (vorbisCrc !== undefined) header.vorbisCrc = vorbisCrc;
    headers.push(header);
  }

  const samples: Fsb5Sample[] = [];
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index]!;
    const end = index + 1 < headers.length ? headers[index + 1]!.dataOffset : dataSize;
    if (header.dataOffset > end || end > dataSize)
      return {
        ok: false,
        reason: `FSB5 sample ${index} runs from ${header.dataOffset} to ${end} in ${dataSize} bytes of data.`,
      };
    const { dataOffset, ...rest } = header;
    void dataOffset;
    samples.push({ ...rest, data: bytes.subarray(dataStart + header.dataOffset, dataStart + end) });
  }
  return { ok: true, bank: { version, codec, samples } };
}

/* -------------------------------------------------------------------------------------------------------------- */
/* IMA ADPCM                                                                                                       */
/* -------------------------------------------------------------------------------------------------------------- */

/** IMA ADPCM step sizes. */
const IMA_STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 32767,
];

/** Step index change per nibble. */
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

/** Bytes of one channel's IMA ADPCM frame, and the samples it decodes to (one is the header's own). */
const IMA_FRAME_BYTES = 0x24;
const IMA_FRAME_SAMPLES = 0x40;

function clamp16(value: number): number {
  return value > 32767 ? 32767 : value < -32768 ? -32768 : value;
}

export type PcmRead = { readonly ok: true; readonly samples: Int16Array } | { readonly ok: false; readonly reason: string };

/**
 * Decode one IMA ADPCM sample, interleaved by channel.
 *
 * A frame is 0x24 bytes per channel and 64 samples per channel: the header's first sample, then 63 nibbles, low
 * nibble first. The step index is per channel and per frame, and the running sample is saturated to 16 bits.
 */
export function decodeImaAdpcm(sample: Fsb5Sample): PcmRead {
  const { data, sampleCount, channels } = sample;
  if (channels < 1) return { ok: false, reason: "This IMA ADPCM sample has no channels." };
  const frameBytes = IMA_FRAME_BYTES * channels;
  const frames = Math.ceil(sampleCount / IMA_FRAME_SAMPLES);
  if (data.length < frames * frameBytes)
    return {
      ok: false,
      reason: `This IMA ADPCM sample of ${sampleCount} frames needs ${frames * frameBytes} bytes but holds ${data.length}.`,
    };
  // Mono and stereo: each channel's 4-byte header first. More channels: the first samples, then the step indices.
  const multi = channels > 2;
  const group = multi ? 2 : 4;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Int16Array(sampleCount * channels);
  for (let channel = 0; channel < channels; channel += 1) {
    for (let frame = 0; frame < frames; frame += 1) {
      const base = frame * frameBytes;
      const first = frame * IMA_FRAME_SAMPLES;
      const todo = Math.min(IMA_FRAME_SAMPLES, sampleCount - first);
      if (todo <= 0) break;
      const head = base + (multi ? 2 : 4) * channel;
      let history = view.getInt16(head, true);
      const indexAt = multi ? base + 2 * channels + 2 * channel : head + 2;
      let index = Math.min(data[indexAt]!, 88);
      out[first * channels + channel] = history;
      for (let step = 1; step < todo; step += 1) {
        const k = step - 1;
        const turn = Math.floor(k / (2 * group));
        const nibbleAt = base + 4 * channels + group * channel + group * channels * turn + ((k % (2 * group)) >> 1);
        const nibble = (data[nibbleAt]! >> ((k & 1) * 4)) & 0x0f;
        const size = IMA_STEPS[index]!;
        let delta = size >> 3;
        if (nibble & 1) delta += size >> 2;
        if (nibble & 2) delta += size >> 1;
        if (nibble & 4) delta += size;
        if (nibble & 8) delta = -delta;
        history = clamp16(history + delta);
        index = Math.min(Math.max(index + IMA_INDEX[nibble]!, 0), 88);
        out[(first + step) * channels + channel] = history;
      }
    }
  }
  return { ok: true, samples: out };
}

/** PCM 16-bit, the bank's bytes as stored: `sampleCount` frames of `channels` samples. */
export function readFsb5Pcm16(sample: Fsb5Sample): PcmRead {
  const needed = sample.sampleCount * sample.channels * 2;
  if (sample.data.length < needed)
    return { ok: false, reason: `This PCM16 sample needs ${needed} bytes but holds ${sample.data.length}.` };
  const view = new DataView(sample.data.buffer, sample.data.byteOffset, sample.data.byteLength);
  const out = new Int16Array(sample.sampleCount * sample.channels);
  for (let at = 0; at < out.length; at += 1) out[at] = view.getInt16(at * 2, true);
  return { ok: true, samples: out };
}

/** The one sample a clip plays. A bank with several subsounds keeps its first, as AssetStudio's WAV does. */
export function fsb5FirstSample(bank: Fsb5Bank): Fsb5Sample | null {
  return bank.samples[0] ?? null;
}
