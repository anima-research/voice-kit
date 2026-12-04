import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRegistry, resolveVoice, type VoiceRegistry } from '../src/registry.js';

describe('resolveVoice', () => {
  const baseRegistry: VoiceRegistry = {
    ttsModel: 'eleven_flash_v2_5',
    voices: {
      Alice: {
        voiceId: 'v-alice',
        discordName: 'alice_dc',
        voiceSettings: { speed: 1.1, stability: 0.6 },
      },
      Bob: {
        voiceId: 'v-bob',
        discordName: 'bob_dc',
        enabled: false,
      },
      Carol: {
        voiceId: 'v-carol',
        discordName: 'dave', // deliberately collides with key 'dave' below
      },
      Dave: {
        voiceId: 'v-dave',
      },
      EmptyDiscord: {
        voiceId: 'v-empty-dc',
        discordName: '',
      },
    },
    defaultBotVoice: {
      voiceId: 'v-default',
      voiceSettings: { stability: 0.5 },
    },
  };

  test('matches registry key case-insensitively and returns ttsModel + settings', () => {
    expect(resolveVoice(baseRegistry, 'alice')).toEqual({
      voiceId: 'v-alice',
      model: 'eleven_flash_v2_5',
      settings: { speed: 1.1, stability: 0.6 },
    });
    expect(resolveVoice(baseRegistry, '  ALICE  ')).toEqual({
      voiceId: 'v-alice',
      model: 'eleven_flash_v2_5',
      settings: { speed: 1.1, stability: 0.6 },
    });
  });

  test('matches discordName case-insensitively when no key matches', () => {
    expect(resolveVoice(baseRegistry, 'ALICE_DC')).toEqual({
      voiceId: 'v-alice',
      model: 'eleven_flash_v2_5',
      settings: { speed: 1.1, stability: 0.6 },
    });
  });

  test('prefers registry key over an earlier entry discordName', () => {
    // Carol appears before Dave and has discordName: "dave", but key "Dave" must win.
    expect(resolveVoice(baseRegistry, 'dave')).toEqual({
      voiceId: 'v-dave',
      model: 'eleven_flash_v2_5',
      settings: undefined,
    });
  });

  test('skips disabled voices and falls back to defaultBotVoice', () => {
    expect(resolveVoice(baseRegistry, 'bob')).toEqual({
      voiceId: 'v-default',
      model: 'eleven_flash_v2_5',
      settings: { stability: 0.5 },
    });
    expect(resolveVoice(baseRegistry, 'bob_dc')).toEqual({
      voiceId: 'v-default',
      model: 'eleven_flash_v2_5',
      settings: { stability: 0.5 },
    });
  });

  test('returns null when disabled or unknown and no enabled defaultBotVoice exists', () => {
    const noDefault: VoiceRegistry = {
      voices: baseRegistry.voices,
    };
    expect(resolveVoice(noDefault, 'bob')).toBeNull();
    expect(resolveVoice(noDefault, 'unknown')).toBeNull();

    const disabledDefault: VoiceRegistry = {
      voices: baseRegistry.voices,
      defaultBotVoice: { voiceId: 'v-disabled-default', enabled: false },
    };
    expect(resolveVoice(disabledDefault, 'unknown')).toBeNull();
  });

  test('empty or whitespace name does not match empty discordName', () => {
    const noDefault: VoiceRegistry = {
      voices: baseRegistry.voices,
    };
    expect(resolveVoice(noDefault, '')).toBeNull();
    expect(resolveVoice(noDefault, '   ')).toBeNull();
    // With defaultBotVoice present, falls back to defaultBotVoice rather than EmptyDiscord
    expect(resolveVoice(baseRegistry, '')?.voiceId).toBe('v-default');
  });

  test('handles missing voices map defensively', () => {
    const malformed = { defaultBotVoice: { voiceId: 'v-fallback' } } as unknown as VoiceRegistry;
    expect(resolveVoice(malformed, 'anyone')).toEqual({
      voiceId: 'v-fallback',
      model: undefined,
      settings: undefined,
    });
  });
});

describe('loadRegistry', () => {
  test('loads a valid JSON voice registry from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-kit-reg-'));
    try {
      const file = join(dir, 'registry.json');
      writeFileSync(file, JSON.stringify({
        ttsModel: 'eleven_multilingual_v2',
        voices: { opus: { voiceId: 'v-opus', discordName: 'opus_bot' } },
      }));
      const reg = loadRegistry(file);
      expect(reg.ttsModel).toBe('eleven_multilingual_v2');
      expect(resolveVoice(reg, 'opus_bot')?.voiceId).toBe('v-opus');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('throws descriptive error on malformed registry JSON structures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-kit-reg-bad-'));
    try {
      const nullFile = join(dir, 'null.json');
      writeFileSync(nullFile, 'null');
      expect(() => loadRegistry(nullFile)).toThrow(/Invalid voice registry/);

      const arrFile = join(dir, 'arr.json');
      writeFileSync(arrFile, '[]');
      expect(() => loadRegistry(arrFile)).toThrow(/Invalid voice registry/);

      const noVoicesFile = join(dir, 'no-voices.json');
      writeFileSync(noVoicesFile, JSON.stringify({ ttsModel: 'x' }));
      expect(() => loadRegistry(noVoicesFile)).toThrow(/missing "voices" object/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
