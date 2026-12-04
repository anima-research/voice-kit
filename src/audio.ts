/** PCM helpers shared by voice consumers. All PCM is 16-bit little-endian. */

const INT16_MIN = -32768;
const INT16_MAX = 32767;

function clampInt16(value: number): number {
  const rounded = Math.round(value);
  if (rounded < INT16_MIN) return INT16_MIN;
  if (rounded > INT16_MAX) return INT16_MAX;
  return rounded;
}

/** Interleaved stereo → mono by averaging channels.
 *  Trailing partial frames (< 4 bytes) are ignored. */
export function downmixStereoToMono(stereo: Buffer): Buffer {
  const frames = stereo.length >> 2;
  if (frames === 0) return Buffer.alloc(0);
  const mono = Buffer.allocUnsafe(frames * 2);
  for (let frame = 0; frame < frames; frame++) {
    const i = frame * 4;
    const l = stereo.readInt16LE(i);
    const r = stereo.readInt16LE(i + 2);
    mono.writeInt16LE((l + r) >> 1, frame * 2);
  }
  return mono;
}

/** Mono at `fromHz` → 48 kHz stereo (Discord playback), linear interpolation.
 *  Speech-grade; the alternative is an ffmpeg host dependency.
 *  Trailing odd byte (incomplete 16-bit sample) is ignored. */
export function monoTo48kStereo(mono: Buffer, fromHz: number): Buffer {
  if (!Number.isFinite(fromHz) || fromHz <= 0) {
    throw new RangeError(`Invalid sample rate: ${fromHz}`);
  }
  const inSamples = mono.length >> 1;
  if (inSamples === 0) return Buffer.alloc(0);

  if (fromHz === 48000) {
    const out = Buffer.allocUnsafe(inSamples * 4);
    for (let i = 0; i < inSamples; i++) {
      const s = mono.readInt16LE(i * 2);
      out.writeInt16LE(s, i * 4);
      out.writeInt16LE(s, i * 4 + 2);
    }
    return out;
  }

  const outSamples = Math.floor((inSamples * 48000) / fromHz);
  if (outSamples <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(outSamples * 4);
  for (let i = 0; i < outSamples; i++) {
    const pos = (i * fromHz) / 48000;
    const i0 = Math.min(Math.floor(pos), inSamples - 1);
    const i1 = Math.min(i0 + 1, inSamples - 1);
    const frac = pos - i0;
    const s = clampInt16((1 - frac) * mono.readInt16LE(i0 * 2) + frac * mono.readInt16LE(i1 * 2));
    out.writeInt16LE(s, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
  }
  return out;
}
