import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { ElevenLabsTtsProvider } from '../src/providers/elevenlabs-tts.js';
import type { TtsAlignment } from '../src/types.js';

class MockWebSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  closed = false;

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }

  send(data: string): void {
    this.sent.push(data);
  }

  receive(obj: unknown): void {
    this.emit('message', JSON.stringify(obj));
  }

  receiveRaw(raw: string): void {
    this.emit('message', raw);
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

async function flush() {
  await new Promise(r => setTimeout(r, 5));
}

function pcmBytesForMs(ms: number): Buffer {
  // 44.1 kHz mono PCM16 = 88.2 bytes/ms -> exact 2-byte aligned sample count
  const samples = Math.round(44.1 * ms);
  return Buffer.alloc(samples * 2);
}

function makeProvider(defaultModel?: string) {
  const created: Array<{ url: string; headers: Record<string, string>; ws: MockWebSocket }> = [];
  const provider = new ElevenLabsTtsProvider('test-xi-key', defaultModel, {
    createWebSocket: (url, wsOpts) => {
      const ws = new MockWebSocket();
      created.push({ url, headers: wsOpts.headers, ws });
      return ws as unknown as WebSocket;
    },
  });
  return { provider, created };
}

describe('ElevenLabsTtsProvider', () => {
  test('constructs URL with encoded voiceId, model override, and sends voice_settings only once', async () => {
    const { provider, created } = makeProvider('eleven_multilingual_v2');
    expect(provider.name).toBe('elevenlabs');
    expect(provider.outputRateHz).toBe(44100);

    const stream = provider.openStream({
      voiceId: 'voice/with space',
      model: 'eleven_flash_v2_5',
      settings: { stability: 0.7, similarityBoost: 0.9, speed: 1.2 },
    });

    const { url, headers, ws } = created[0]!;
    expect(headers).toEqual({ 'xi-api-key': 'test-xi-key' });
    expect(url).toContain('/voice%2Fwith%20space/stream-input');
    const parsedUrl = new URL(url);
    expect(parsedUrl.searchParams.get('model_id')).toBe('eleven_flash_v2_5');
    expect(parsedUrl.searchParams.get('output_format')).toBe('pcm_44100');

    stream.sendText(''); // ignored
    stream.sendText('Hello ');
    stream.sendText('world.');
    stream.end();
    stream.end(); // duplicate end ignored
    stream.sendText('after end'); // ignored after end()
    ws.open();
    await flush();

    expect(ws.sent).toHaveLength(3);
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      text: 'Hello ',
      try_trigger_generation: true,
      voice_settings: { stability: 0.7, similarity_boost: 0.9, speed: 1.2 },
    });
    expect(JSON.parse(ws.sent[1]!)).toEqual({
      text: 'world.',
      try_trigger_generation: true,
    });
    expect(JSON.parse(ws.sent[2]!)).toEqual({ text: '' });
  });

  test('fires onAlignment BEFORE onAudio and re-bases chunk-relative times (including short <100ms chunks)', () => {
    const { provider, created } = makeProvider();
    const stream = provider.openStream({ voiceId: 'v1' });
    const { ws } = created[0]!;
    ws.open();

    const order: string[] = [];
    const alignments: TtsAlignment[] = [];
    const chunks: Buffer[] = [];
    stream.onAlignment(a => { order.push('align'); alignments.push(a); });
    stream.onAudio(pcm => { order.push('audio'); chunks.push(pcm); });

    // Chunk 1: 50 ms audio, chunk-relative alignment starting at 0
    const pcm1 = pcmBytesForMs(50);
    ws.receive({
      audio: pcm1.toString('base64'),
      alignment: {
        chars: ['H', 'i'],
        charStartTimesMs: [0, 25],
        charDurationsMs: [25, 25],
      },
    });

    // Chunk 2: 200 ms audio, chunk-relative alignment ALSO starting at 0!
    // Must be re-based by ~50 ms (not 0 ms even though |0 - 50| <= 100).
    const pcm2 = pcmBytesForMs(200);
    ws.receive({
      audio: pcm2.toString('base64'),
      normalizedAlignment: {
        chars: ['!'],
        charStartTimesMs: [0],
        // missing charDurationsMs -> defaults to zeros
      },
    });

    expect(order).toEqual(['align', 'audio', 'align', 'audio']);
    expect(chunks).toHaveLength(2);
    expect(alignments[0]).toEqual({
      chars: ['H', 'i'],
      startMs: [0, 25],
      durationMs: [25, 25],
    });
    expect(alignments[1]!.chars).toEqual(['!']);
    expect(alignments[1]!.startMs[0]!).toBeCloseTo(50, 0);
    expect(alignments[1]!.durationMs).toEqual([0]);
  });

  test('does not double-offset already stream-absolute alignment times', () => {
    const { provider, created } = makeProvider();
    const stream = provider.openStream({ voiceId: 'v1' });
    const { ws } = created[0]!;
    ws.open();

    const alignments: TtsAlignment[] = [];
    stream.onAlignment(a => alignments.push(a));

    // Chunk 1: 500 ms
    ws.receive({
      audio: pcmBytesForMs(500).toString('base64'),
      alignment: { chars: ['a'], charStartTimesMs: [0], charDurationsMs: [500] },
    });
    // Chunk 2: stream-absolute start at 500 ms
    ws.receive({
      audio: pcmBytesForMs(200).toString('base64'),
      alignment: { chars: ['b'], charStartTimesMs: [500], charDurationsMs: [200] },
    });

    expect(alignments[1]!.startMs[0]).toBe(500);
  });

  test('emits onEnd once on isFinal and closes socket', () => {
    const { provider, created } = makeProvider();
    const stream = provider.openStream({ voiceId: 'v1' });
    const { ws } = created[0]!;
    ws.open();

    let endCount = 0;
    stream.onEnd(() => endCount++);

    ws.receiveRaw('not-json');
    ws.receive({ isFinal: true });
    ws.receive({ isFinal: true });

    expect(endCount).toBe(1);
    expect(ws.closed).toBe(true);
  });

  test('abort() stops delivery of audio, alignment, end, and errors', () => {
    const { provider, created } = makeProvider();
    const stream = provider.openStream({ voiceId: 'v1' });
    const { ws } = created[0]!;
    ws.open();

    const events: string[] = [];
    stream.onAudio(() => events.push('audio'));
    stream.onAlignment(() => events.push('align'));
    stream.onEnd(() => events.push('end'));
    stream.onError(() => events.push('error'));

    stream.abort();
    expect(ws.closed).toBe(true);

    stream.sendText('ignored');
    stream.end();
    ws.receive({
      audio: pcmBytesForMs(20).toString('base64'),
      alignment: { chars: ['x'], charStartTimesMs: [0], charDurationsMs: [20] },
      isFinal: true,
    });
    ws.emit('error', new Error('late socket error'));

    expect(events).toEqual([]);
  });

  test('surfaces pre-open, post-open, and protocol errors via onError without crashing', () => {
    const { provider, created } = makeProvider();
    const stream = provider.openStream({ voiceId: 'v1' });
    const { ws } = created[0]!;

    const errors: Error[] = [];
    stream.onError(e => errors.push(e));

    ws.open();
    // Mid-stream socket errors must NOT crash with unhandled 'error' event
    ws.emit('error', new Error('socket reset'));
    ws.emit('error', new Error('second socket error'));
    ws.receive({ error: 'quota', message: 'Quota exceeded' });
    ws.receive({ error: 'bare_error' });

    expect(errors.map(e => e.message)).toEqual([
      'socket reset',
      'second socket error',
      'Quota exceeded',
      'bare_error',
    ]);

    // Pre-open failure also surfaces via onError
    const stream2 = provider.openStream({ voiceId: 'v2' });
    const ws2 = created[1]!.ws;
    const errors2: Error[] = [];
    stream2.onError(e => errors2.push(e));
    ws2.emit('error', new Error('connect failed'));
    expect(errors2.map(e => e.message)).toEqual(['connect failed']);
  });
});
