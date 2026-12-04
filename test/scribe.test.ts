import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { ScribeSttProvider } from '../src/providers/scribe.js';
import type { SttTranscript } from '../src/types.js';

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

function makeProvider(opts?: { commitRolloverMs?: number; closeDrainMs?: number }) {
  const created: Array<{ url: string; headers: Record<string, string>; ws: MockWebSocket }> = [];
  const provider = new ScribeSttProvider('test-xi-key', {
    commitRolloverMs: opts?.commitRolloverMs ?? 30,
    closeDrainMs: opts?.closeDrainMs ?? 30,
    createWebSocket: (url, wsOpts) => {
      const ws = new MockWebSocket();
      created.push({ url, headers: wsOpts.headers, ws });
      return ws as unknown as WebSocket;
    },
  });
  return { provider, created };
}

describe('ScribeSttProvider', () => {
  test('validates supported sample rates', () => {
    const { provider } = makeProvider();
    for (const badRate of [0, -16000, 12000, 32000, 96000]) {
      expect(() => provider.openSession({ sampleRateHz: badRate })).toThrow(/unsupported sample rate/);
    }
    for (const rate of [8000, 16000, 22050, 24000, 44100, 48000]) {
      const s = provider.openSession({ sampleRateHz: rate });
      expect(s).toBeDefined();
    }
  });

  test('builds URL params and xi-api-key header, sends previous_text only on first chunk', async () => {
    const { provider, created } = makeProvider();
    const longContext = 'x'.repeat(500);
    const session = provider.openSession({
      sampleRateHz: 16000,
      language: 'en',
      context: longContext,
    });

    const { url, headers, ws } = created[0]!;
    expect(headers).toEqual({ 'xi-api-key': 'test-xi-key' });
    const parsedUrl = new URL(url);
    expect(parsedUrl.searchParams.get('model_id')).toBe('scribe_v2_realtime');
    expect(parsedUrl.searchParams.get('audio_format')).toBe('pcm_16000');
    expect(parsedUrl.searchParams.get('commit_strategy')).toBe('vad');
    expect(parsedUrl.searchParams.get('language_code')).toBe('en');

    const chunk1 = Buffer.from([1, 2, 3, 4]);
    const chunk2 = Buffer.from([5, 6]);
    session.sendAudio(chunk1);
    session.sendAudio(chunk2);
    ws.open();
    await flush();

    expect(ws.sent).toHaveLength(2);
    const m1 = JSON.parse(ws.sent[0]!);
    const m2 = JSON.parse(ws.sent[1]!);
    expect(m1).toEqual({
      message_type: 'input_audio_chunk',
      audio_base_64: chunk1.toString('base64'),
      commit: false,
      sample_rate: 16000,
      previous_text: 'x'.repeat(300),
    });
    expect(m2).toEqual({
      message_type: 'input_audio_chunk',
      audio_base_64: chunk2.toString('base64'),
      commit: false,
      sample_rate: 16000,
    });
    expect(m2.previous_text).toBeUndefined();
  });

  test('accumulates partial + committed transcripts and settles/rolls utteranceId on commit()', async () => {
    const { provider, created } = makeProvider({ commitRolloverMs: 30 });
    const session = provider.openSession({ sampleRateHz: 16000 });
    const { ws } = created[0]!;
    ws.open();

    const transcripts: SttTranscript[] = [];
    session.onTranscript(t => transcripts.push({ ...t }));

    ws.receive({ message_type: 'session_started' });
    ws.receiveRaw('not valid json');
    ws.receive({ message_type: 'partial_transcript', text: '   ' }); // empty -> ignored
    ws.receive({ message_type: 'partial_transcript', text: 'hello' });
    ws.receive({ message_type: 'committed_transcript', text: 'hello world' });
    ws.receive({ message_type: 'partial_transcript', text: 'how are' });

    expect(transcripts).toHaveLength(3);
    expect(transcripts[0]).toMatchObject({ utteranceId: 'u1', text: 'hello', final: false });
    expect(transcripts[1]).toMatchObject({ utteranceId: 'u1', text: 'hello world', final: false });
    expect(transcripts[2]).toMatchObject({ utteranceId: 'u1', text: 'hello world how are', final: false });

    session.commit();
    await flush();
    // Immediate final emission on u1 + commit frame sent
    const commitFrame = JSON.parse(ws.sent[ws.sent.length - 1]!);
    expect(commitFrame).toEqual({
      message_type: 'input_audio_chunk',
      audio_base_64: '',
      commit: true,
      sample_rate: 16000,
    });
    expect(transcripts[3]).toMatchObject({ utteranceId: 'u1', text: 'hello world', final: true });

    // Trailing committed_transcript lands before rollover -> revises same u1
    ws.receive({ message_type: 'committed_transcript', text: 'how are you?' });
    // Wait for rollover timer
    await new Promise(r => setTimeout(r, 50));

    const finalU1 = transcripts.filter(t => t.utteranceId === 'u1' && t.final);
    expect(finalU1[finalU1.length - 1]!.text).toBe('hello world how are you?');

    // Next utterance gets u2 with fresh committedText
    ws.receive({ message_type: 'partial_transcript', text: 'second' });
    expect(transcripts[transcripts.length - 1]).toMatchObject({
      utteranceId: 'u2',
      text: 'second',
      final: false,
    });
  });

  test('rapid consecutive commit() calls settle cleanly without double-rollover corruption', async () => {
    const { provider, created } = makeProvider({ commitRolloverMs: 40 });
    const session = provider.openSession({ sampleRateHz: 16000 });
    const { ws } = created[0]!;
    ws.open();

    const transcripts: SttTranscript[] = [];
    session.onTranscript(t => transcripts.push({ ...t }));

    ws.receive({ message_type: 'committed_transcript', text: 'first' });
    session.commit(); // starts timer for u1
    // Immediately receive new text and commit again before first timer fires
    session.commit(); // settles u1 immediately, advances to u2, commits u2
    ws.receive({ message_type: 'committed_transcript', text: 'second' });
    await new Promise(r => setTimeout(r, 60));

    const finalsU2 = transcripts.filter(t => t.utteranceId === 'u2' && t.final);
    expect(finalsU2.length).toBeGreaterThanOrEqual(1);
    expect(finalsU2[finalsU2.length - 1]!.text).toBe('second');

    // After rollover, next utterance is u3 (not skipped to u4)
    ws.receive({ message_type: 'partial_transcript', text: 'third' });
    expect(transcripts[transcripts.length - 1]!.utteranceId).toBe('u3');
  });

  test('close() ignores subsequent sendAudio/commit and closes socket after drain', async () => {
    const { provider, created } = makeProvider({ closeDrainMs: 25 });
    const session = provider.openSession({ sampleRateHz: 16000 });
    const { ws } = created[0]!;
    ws.open();
    await flush();

    session.close();
    session.close(); // idempotent
    session.sendAudio(Buffer.from([1, 2]));
    session.commit();
    await flush();

    expect(ws.sent).toHaveLength(0);
    expect(ws.closed).toBe(false);

    await new Promise(r => setTimeout(r, 40));
    expect(ws.closed).toBe(true);
  });

  test('surfaces protocol errors and pre-/post-open socket errors via onError', async () => {
    const { provider, created } = makeProvider();
    const session = provider.openSession({ sampleRateHz: 16000 });
    const { ws } = created[0]!;

    const errors: Error[] = [];
    session.onError(e => errors.push(e));

    ws.open();
    ws.receive({ message_type: 'quota_exceeded', error: 'limit reached' });
    ws.receive({ message_type: 'auth_error', error: 'bad key' });
    ws.emit('error', new Error('mid-session socket reset'));

    expect(errors.map(e => e.message)).toEqual([
      'scribe quota_exceeded: limit reached',
      'scribe auth_error: bad key',
      'mid-session socket reset',
    ]);
  });
});
