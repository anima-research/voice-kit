/**
 * Voice-registry types + loader (the shared speaker→voice registry migrated
 * from the melodeus relay config; see ~/connectome-local/voice-registry).
 */
import { readFileSync } from 'node:fs';
import type { TtsVoice } from './types.js';

export interface RegistryVoice {
  voiceId: string;
  voiceSettings?: { speed?: number; stability?: number; similarityBoost?: number };
  discordName?: string;
  enabled?: boolean;
  narratorVoiceId?: string;
  narratorVoiceSettings?: { speed?: number; stability?: number; similarityBoost?: number };
}

export interface VoiceRegistry {
  ttsModel?: string;
  voices: Record<string, RegistryVoice>;
  speakers?: Record<string, { discordUsername?: string; discordUserId?: string; aliases?: string[] }>;
  defaultBotVoice?: RegistryVoice;
  defaultHumanVoice?: RegistryVoice;
}

export function loadRegistry(path: string): VoiceRegistry {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid voice registry in ${path}: expected a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj.voices || typeof obj.voices !== 'object' || Array.isArray(obj.voices)) {
    throw new Error(`Invalid voice registry in ${path}: missing "voices" object`);
  }
  return parsed as VoiceRegistry;
}

/** Resolve a speaker name to a TtsVoice: registry key first, then
 *  discordName, both case-insensitive; disabled voices never match;
 *  defaultBotVoice as fallback. Null = this speaker has no voice. */
export function resolveVoice(registry: VoiceRegistry, name: string): TtsVoice | null {
  const want = name.trim().toLowerCase();
  let keyMatch: RegistryVoice | undefined;
  let discordMatch: RegistryVoice | undefined;

  if (want) {
    for (const [key, entry] of Object.entries(registry.voices ?? {})) {
      if (!entry || entry.enabled === false) continue;
      if (key.toLowerCase() === want) {
        keyMatch = entry;
        break;
      }
      if (!discordMatch && entry.discordName && entry.discordName.toLowerCase() === want) {
        discordMatch = entry;
      }
    }
  }

  let v = keyMatch ?? discordMatch;
  if (!v && registry.defaultBotVoice && registry.defaultBotVoice.enabled !== false) {
    v = registry.defaultBotVoice;
  }
  if (!v) return null;
  return {
    voiceId: v.voiceId,
    model: registry.ttsModel,
    settings: v.voiceSettings,
  };
}
