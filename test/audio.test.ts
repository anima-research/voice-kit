import { describe, expect, test } from 'bun:test';
import { downmixStereoToMono, monoTo48kStereo } from '../src/audio.js';
import { EnergyVad } from '../src/vad.js';

function pcm16(samples: number[]): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i]!, i * 2);
  }
  return buf;
}

function readPcm16(buf: Buffer): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < buf.length; i += 2) {
    out.push(buf.readInt16LE(i));
  }
  return out;
}

describe('downmixStereoToMono', () => {
  test('averages interleaved L/R channels into mono', () => {
    // 3 stereo frames: (100, 200), (-1000, 1000), (400, 400)
    const stereo = pcm16([100, 200, -1000, 1000, 400, 400]);
    const mono = downmixStereoToMono(stereo);
    expect(mono.length).toBe(6);
    expect(readPcm16(mono)).toEqual([150, 0, 400]);
  });

  test('handles PCM16 extreme values without overflow', () => {
    const stereo = pcm16([32767, 32767, -32768, -32768, 32767, -32768, -32768, 32767]);
    const mono = downmixStereoToMono(stereo);
    expect(readPcm16(mono)).toEqual([32767, -32768, -1, -1]);
  });

  test('returns empty buffer for empty or sub-frame buffers', () => {
    expect(downmixStereoToMono(Buffer.alloc(0)).length).toBe(0);
    expect(downmixStereoToMono(Buffer.from([1])).length).toBe(0);
    expect(downmixStereoToMono(Buffer.from([1, 2])).length).toBe(0);
    expect(downmixStereoToMono(Buffer.from([1, 2, 3])).length).toBe(0);
  });

  test('ignores trailing partial frame bytes (non-multiple-of-4 / odd length)', () => {
    // 1 complete stereo frame (1000, 3000) + 2 extra trailing bytes = 6 bytes
    const base = pcm16([1000, 3000]);
    const with2Extra = Buffer.concat([base, Buffer.from([0xde, 0xad])]);
    const with1Extra = Buffer.concat([base, Buffer.from([0xde])]);
    const with3Extra = Buffer.concat([base, Buffer.from([0xde, 0xad, 0xbe])]);

    for (const buf of [with1Extra, with2Extra, with3Extra]) {
      const mono = downmixStereoToMono(buf);
      expect(mono.length).toBe(2);
      expect(readPcm16(mono)).toEqual([2000]);
    }
  });
});

describe('monoTo48kStereo', () => {
  test('rejects invalid sample rates (0, negative, NaN, Infinity)', () => {
    const sample = pcm16([100, 200]);
    expect(() => monoTo48kStereo(sample, 0)).toThrow(RangeError);
    expect(() => monoTo48kStereo(sample, -16000)).toThrow(RangeError);
    expect(() => monoTo48kStereo(sample, Number.NaN)).toThrow(RangeError);
    expect(() => monoTo48kStereo(sample, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => monoTo48kStereo(sample, Number.NEGATIVE_INFINITY)).toThrow(RangeError);
    // Even with empty buffer, invalid sample rate must throw
    expect(() => monoTo48kStereo(Buffer.alloc(0), 0)).toThrow(RangeError);
  });

  test('handles empty and 1-byte buffers cleanly', () => {
    expect(monoTo48kStereo(Buffer.alloc(0), 16000).length).toBe(0);
    expect(monoTo48kStereo(Buffer.alloc(0), 48000).length).toBe(0);
    expect(monoTo48kStereo(Buffer.from([0x42]), 16000).length).toBe(0);
    expect(monoTo48kStereo(Buffer.from([0x42]), 48000).length).toBe(0);
  });

  test('ignores trailing odd byte without throwing ERR_OUT_OF_RANGE', () => {
    // 2 samples (1000, 4000) + 1 trailing byte = 5 bytes
    const odd = Buffer.concat([pcm16([1000, 4000]), Buffer.from([0xff])]);
    const stereo48 = monoTo48kStereo(odd, 48000);
    expect(readPcm16(stereo48)).toEqual([1000, 1000, 4000, 4000]);

    const stereo16 = monoTo48kStereo(odd, 16000);
    // 2 samples at 16 kHz -> 6 stereo frames at 48 kHz = 24 bytes
    expect(stereo16.length).toBe(24);
  });

  test('same-rate (48 kHz) duplicates mono exactly into stereo L/R and round-trips through downmix', () => {
    const mono = pcm16([-32768, -1234, 0, 1234, 32767]);
    const stereo = monoTo48kStereo(mono, 48000);
    expect(stereo.length).toBe(mono.length * 2);
    expect(readPcm16(stereo)).toEqual([
      -32768, -32768,
      -1234, -1234,
      0, 0,
      1234, 1234,
      32767, 32767,
    ]);
    expect(downmixStereoToMono(stereo)).toEqual(mono);
  });

  test('linearly interpolates 16 kHz mono to 48 kHz stereo (3x upsample)', () => {
    const mono = pcm16([0, 3000]);
    const stereo = monoTo48kStereo(mono, 16000);
    // 2 samples * 3 = 6 stereo frames = 12 int16 values
    const samples = readPcm16(stereo);
    expect(samples).toEqual([
      0, 0,
      1000, 1000,
      2000, 2000,
      3000, 3000,
      3000, 3000,
      3000, 3000,
    ]);
  });

  test('handles downsampling (96 kHz -> 48 kHz) and single-sample buffers', () => {
    const mono96 = pcm16([100, 200, 300, 400]);
    const stereo = monoTo48kStereo(mono96, 96000);
    // 4 samples at 96 kHz -> 2 frames at 48 kHz (positions 0 and 2)
    expect(readPcm16(stereo)).toEqual([100, 100, 300, 300]);

    // Single sample at 96 kHz -> floor(1 * 48000 / 96000) = 0 frames -> empty buffer
    expect(monoTo48kStereo(pcm16([500]), 96000).length).toBe(0);

    // Single sample at 24 kHz -> 2 stereo frames at 48 kHz
    expect(readPcm16(monoTo48kStereo(pcm16([777]), 24000))).toEqual([777, 777, 777, 777]);
  });

  test('keeps full-scale extreme samples clamped in Int16 range during 44.1 kHz resampling', () => {
    const mono = pcm16([32767, -32768, 32767, -32768, 32767, 32767, -32768, -32768]);
    const stereo = monoTo48kStereo(mono, 44100);
    const vals = readPcm16(stereo);
    expect(vals.length).toBeGreaterThan(0);
    for (let i = 0; i < vals.length; i += 2) {
      expect(vals[i]).toBe(vals[i + 1]); // L === R
      expect(vals[i]!).toBeGreaterThanOrEqual(-32768);
      expect(vals[i]!).toBeLessThanOrEqual(32767);
    }
  });
});

describe('EnergyVad constructor validation', () => {
  test('rejects invalid rateHz or channels that would produce zero-byte frames', () => {
    expect(() => new EnergyVad({ rateHz: 0 })).toThrow(RangeError);
    expect(() => new EnergyVad({ rateHz: -48000 })).toThrow(RangeError);
    expect(() => new EnergyVad({ rateHz: Number.NaN })).toThrow(RangeError);
    expect(() => new EnergyVad({ rateHz: 10 })).toThrow(RangeError); // < 50 Hz -> 0 samples per 20ms frame
    expect(() => new EnergyVad({ rateHz: 48000, channels: 0 })).toThrow(RangeError);
  });
});
