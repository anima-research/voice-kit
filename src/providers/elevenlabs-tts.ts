/**
 * ElevenLabs stream-input — TTS provider. Wire protocol live-verified
 * 2026-07-26: incremental `{text, try_trigger_generation}` messages in,
 * `{audio: base64, isFinal}` out; `{text: ""}` closes input. ~0.7s to first
 * audio on eleven_multilingual_v2 (flash models roughly halve it).
 * Output: PCM16LE mono 44.1 kHz.
 *
 * Alignment: messages may carry `alignment` (input-text chars) and/or
 * `normalizedAlignment` (provider-normalized chars); we prefer `alignment`
 * so chars map onto what the consumer sent. Char times in a message are
 * relative to THAT message's audio chunk; we re-base them onto the stream's
 * cumulative audio timeline before emitting (TtsAlignment contract is
 * stream-absolute). Defensive: if a message's first char time already sits
 * at/past our cumulative offset, the server sent stream-absolute times and
 * we re-base by 0 instead (heuristic documented at `alignmentBase`).
 */
import WebSocket from 'ws';
import type { TtsAlignment, TtsProvider, TtsStream, TtsVoice } from '../types.js';

interface WireAlignment {
  chars?: string[];
  charStartTimesMs?: number[];
  charDurationsMs?: number[];
}

const URL_BASE = 'wss://api.elevenlabs.io/v1/text-to-speech';

export interface ElevenLabsTtsOptions {
  /** Override WebSocket base URL (regional endpoints or test mocks). */
  wsBase?: string;
  /** Custom WebSocket factory (primarily for tests). */
  createWebSocket?: (url: string, opts: { headers: Record<string, string> }) => WebSocket;
}

export class ElevenLabsTtsProvider implements TtsProvider {
  readonly name = 'elevenlabs';
  readonly outputRateHz = 44100;
  constructor(
    private apiKey: string,
    private defaultModel = 'eleven_multilingual_v2',
    private providerOpts: ElevenLabsTtsOptions = {},
  ) {}

  openStream(voice: TtsVoice): TtsStream {
    return new ElevenStream(this.apiKey, voice, voice.model ?? this.defaultModel, this.providerOpts);
  }
}

class ElevenStream implements TtsStream {
  private ws: WebSocket;
  private ready: Promise<void>;
  private audioFns: Array<(pcm: Buffer) => void> = [];
  private alignFns: Array<(a: TtsAlignment) => void> = [];
  private endFns: Array<() => void> = [];
  private errorFns: Array<(e: Error) => void> = [];
  private first = true;
  private ended = false;
  private endEmitted = false;
  private aborted = false;
  /** Cumulative audio already emitted, ms — the re-base offset for
   *  chunk-relative alignment times. 44.1k mono PCM16: bytes/2/44.1 = ms. */
  private audioMs = 0;

  constructor(apiKey: string, voice: TtsVoice, model: string, providerOpts: ElevenLabsTtsOptions) {
    const base = providerOpts.wsBase ?? process.env.ELEVENLABS_WS_BASE ?? URL_BASE;
    const url = `${base}/${encodeURIComponent(voice.voiceId)}/stream-input` +
      `?model_id=${encodeURIComponent(model)}&output_format=pcm_44100`;
    const wsOpts = { headers: { 'xi-api-key': apiKey } };
    this.ws = providerOpts.createWebSocket ? providerOpts.createWebSocket(url, wsOpts) : new WebSocket(url, wsOpts);
    this.ready = new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
    this.ready.catch(() => { /* surfaced via the persistent handler below */ });
    // Persistent handler: pre-open failures AND mid-stream socket errors both
    // surface via onError; without this, a post-open error event crashes the
    // process (EventEmitter unhandled 'error').
    this.ws.on('error', (e) => {
      if (!this.aborted) this.emitError(e as Error);
    });

    const settings = voice.settings ?? {};
    this.voiceSettings = {
      stability: settings.stability ?? 0.5,
      similarity_boost: settings.similarityBoost ?? 0.8,
      speed: settings.speed ?? 1.0,
    };

    this.ws.on('message', (raw) => {
      if (this.aborted) return;
      let msg: {
        audio?: string; isFinal?: boolean; error?: string; message?: string;
        alignment?: WireAlignment; normalizedAlignment?: WireAlignment;
      };
      try { msg = JSON.parse(String(raw)); } catch { return; }
      // Alignment BEFORE audio (TtsStream contract): consumers snapshot
      // their cumulative-audio state before this chunk's PCM lands.
      const wire = msg.alignment ?? msg.normalizedAlignment;
      if (wire?.chars?.length && wire.charStartTimesMs?.length === wire.chars.length) {
        const base = this.alignmentBase(wire.charStartTimesMs[0]!);
        const a: TtsAlignment = {
          chars: wire.chars,
          startMs: wire.charStartTimesMs.map((t) => t + base),
          durationMs: wire.charDurationsMs?.length === wire.chars.length
            ? wire.charDurationsMs
            : wire.chars.map(() => 0),
        };
        for (const fn of this.alignFns) { try { fn(a); } catch { /* consumer's */ } }
      }
      if (msg.audio) {
        const pcm = Buffer.from(msg.audio, 'base64');
        this.audioMs += pcm.length / 2 / 44.1; // PCM16 mono 44.1k
        for (const fn of this.audioFns) { try { fn(pcm); } catch { /* consumer's */ } }
      }
      if (msg.isFinal && !this.endEmitted) {
        this.endEmitted = true;
        for (const fn of this.endFns) { try { fn(); } catch { /* consumer's */ } }
        try { this.ws.close(); } catch { /* fine */ }
      }
      if (msg.error) this.emitError(new Error(msg.message ?? msg.error));
    });
  }

  private voiceSettings: Record<string, number>;

  sendText(delta: string): void {
    if (this.aborted || this.ended || !delta) return;
    const payload: Record<string, unknown> = { text: delta, try_trigger_generation: true };
    if (this.first) { this.first = false; payload.voice_settings = this.voiceSettings; }
    this.send(payload);
  }

  end(): void {
    if (this.aborted || this.ended) return;
    this.ended = true;
    this.send({ text: '' });
  }

  abort(): void {
    this.aborted = true;
    try { this.ws.close(); } catch { /* fine */ }
  }

  onAudio(fn: (pcm: Buffer) => void): void { this.audioFns.push(fn); }
  onAlignment(fn: (a: TtsAlignment) => void): void { this.alignFns.push(fn); }
  onEnd(fn: () => void): void { this.endFns.push(fn); }
  onError(fn: (e: Error) => void): void { this.errorFns.push(fn); }

  /**
   * Re-base offset for a message's char times. Chunk-relative times start
   * near 0 on every message; stream-absolute times start near our cumulative
   * audio count. If `firstCharMs` is closer to `audioMs` than to 0 (and within
   * 100 ms of `audioMs`), treat it as already stream-absolute (base 0);
   * otherwise treat it as chunk-relative (base = `audioMs`). On the very first
   * chunk (`audioMs === 0`), both readings coincide at 0.
   */
  private alignmentBase(firstCharMs: number): number {
    if (this.audioMs === 0) return 0;
    const distToCumulative = Math.abs(firstCharMs - this.audioMs);
    if (distToCumulative <= 100 && distToCumulative < firstCharMs) return 0;
    return this.audioMs;
  }

  private send(payload: Record<string, unknown>): void {
    void this.ready.then(() => {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
    }).catch(() => { /* surfaced via onError */ });
  }
  private emitError(e: Error): void {
    for (const fn of this.errorFns) { try { fn(e); } catch { /* ditto */ } }
  }
}
