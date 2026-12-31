import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import type { MootupClient } from '@mootup/moot-sdk';

export function validateSpaceId(value: unknown, source: string): string {
  if (typeof value !== 'string' || !/^spc_[a-z0-9]+$/.test(value)) {
    throw new Error(`Invalid space ID in ${source}. Expected spc_<id>.`);
  }
  return value;
}

// Never let a broken project binding silently select the account default.
export function projectSpaceId(cwd: string, explicit?: string): string | undefined {
  if (explicit !== undefined) return validateSpaceId(explicit, '--space-id');
  const toml = join(cwd, 'moot.toml');
  if (existsSync(toml)) {
    let config;
    try {
      config = parse(readFileSync(toml, 'utf8'));
    } catch {
      throw new Error('Cannot read moot.toml. Check its syntax before initializing.');
    }
    const convo = config.convo;
    if (convo !== undefined) {
      if (!convo || typeof convo !== 'object' || Array.isArray(convo)) {
        throw new Error('Expected a [convo] table in moot.toml.');
      }
      if ('space_id' in convo) return validateSpaceId(convo.space_id, 'moot.toml');
    }
  }
  const actors = join(cwd, '.moot', 'actors.json');
  if (!existsSync(actors)) return undefined;
  let saved;
  try {
    saved = JSON.parse(readFileSync(actors, 'utf8'));
  } catch {
    throw new Error('Cannot read .moot/actors.json. Specify --space-id to select a space.');
  }
  return validateSpaceId(saved?.space_id, '.moot/actors.json');
}

export async function fetchProjectAgents(client: MootupClient, spaceId: string): Promise<Set<string>> {
  const params = { path: { space_id: spaceId } };
  // The participants route can create a bridge. Check existence first.
  const space = await client.GET('/api/spaces/{space_id}', { params });
  if (!space.response.ok || space.data?.space_id !== spaceId) {
    throw new Error(`Could not verify space ${spaceId} (${space.response.status}). Check your profile and space ID.`);
  }
  if (space.data.status !== 'active') {
    throw new Error(`Space ${spaceId} is not active.`);
  }
  const { data, response } = await client.GET('/api/spaces/{space_id}/participants', { params });
  if (!response.ok || !Array.isArray(data)) {
    throw new Error(`Could not list participants in ${spaceId} (${response.status}).`);
  }
  const ids = new Set<string>();
  for (const participant of data) {
    if (participant.participant_type !== 'agent') continue;
    // Convo encodes the agent ID as participant_id when actor_id is absent.
    const id = participant.actor_id ?? participant.participant_id;
    if (id) ids.add(id);
  }
  return ids;
}
