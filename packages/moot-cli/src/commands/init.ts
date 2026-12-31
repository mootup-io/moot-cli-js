import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createMootupClient, type MootupClient } from '@mootup/moot-sdk';
import { loadCredential, resolveProfile, type Credential } from '../credential.js';
import {
  storeOAuthCredential,
  loadRefreshToken,
  type OAuthCredentialBundle,
} from '../auth/credentials.js';
import {
  runBrowserFlow,
  refreshAccessToken,
  generateIdempotencyKey,
  shouldUseBrowser,
} from '../auth/oauth.js';
import {
  ARCHETYPE_CATALOG,
  DEFAULT_ARCHETYPE,
  findArchetype,
  promptArchetype,
  type ArchetypeEntry,
} from '../auth/archetypes.js';
import { PROFILE_RE, validateProfile } from '../auth/profile.js';
import {
  classifyHarness,
  DEFAULT_HARNESS,
  formatHarnessList,
  validateFlagMatrix,
  type HarnessEntry,
} from '../harness/index.js';
import {
  generateClaudeCode,
  type GenerateArgs,
  type InstallResponse,
} from '../harness/claude-code.js';
import { generateCursorAgent } from '../harness/cursor-agent.js';
import { generateCursorIde } from '../harness/cursor-ide.js';
import { generateCodex } from '../harness/codex.js';
import { generateSdk } from '../harness/sdk.js';
import { fetchProjectAgents, projectSpaceId, validateSpaceId } from './project-space.js';

export interface InitOptions {
  spaceId?: string;
  force?: boolean;
  yes?: boolean;
  apiUrl?: string;
  cwd?: string;
  profile?: string;
  archetype?: string;
  harness?: string;
  showToken?: boolean;
  fetch?: typeof globalThis.fetch;
  openBrowser?: (url: string) => Promise<void>;
  waitForCallback?: (expectedState: string) => Promise<string>;
  confirm?: (prompt: string) => Promise<boolean>;
  promptArchetype?: (q: string) => Promise<string>;
}

interface Agent {
  actor_id: string;
  display_name: string;
}

/**
 * SEC-5: exchange a registration ticket for the bound agent's plaintext
 * api_key. The api_key is consumed internally by the CLI harness (written
 * to .moot/actors.json at 0600); never echoed to stdout or returned to
 * Claude Code's tool surface.
 */
export async function exchangeRegistrationTicket(
  apiUrl: string,
  ticketId: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<string> {
  const res = await fetchImpl(
    `${apiUrl}/api/registration-tickets/${encodeURIComponent(ticketId)}/exchange`,
    { method: 'POST' },
  );
  if (res.status === 410) {
    throw new Error(
      'Registration ticket expired (5-min TTL). Re-run `moot init` to ' +
        'request a fresh ticket.',
    );
  }
  if (res.status === 409) {
    throw new Error(
      'Registration ticket already used. Re-run `moot init` to request a ' +
        'fresh ticket.',
    );
  }
  if (res.status === 404) {
    throw new Error('Registration ticket not found.');
  }
  if (!res.ok) {
    throw new Error(`ticket exchange failed (${res.status})`);
  }
  const body = (await res.json()) as { api_key?: string };
  if (typeof body.api_key !== 'string' || body.api_key.length === 0) {
    throw new Error('ticket exchange response missing api_key');
  }
  return body.api_key;
}

async function defaultConfirm(prompt: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(prompt)).trim().toLowerCase();
  rl.close();
  return answer === 'y' || answer === 'yes';
}

export async function cmdInit(opts: InitOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const force = opts.force ?? false;
  const yes = opts.yes ?? false;
  const confirm = opts.confirm ?? defaultConfirm;
  const profile = resolveProfile(opts);
  validateProfile(profile);

  const harnessName = opts.harness ?? DEFAULT_HARNESS;
  const harness = classifyHarness(harnessName);
  validateFlagMatrix(harness, opts.archetype ? { archetype: opts.archetype } : {});

  if (opts.spaceId !== undefined && (opts.archetype !== undefined || harness.topology === 'host-side-solo')) {
    throw new Error('--space-id requires a team harness and cannot be combined with --archetype.');
  }
  if (harness.topology === 'devcontainer-team' && !force && existsSync(join(cwd, '.moot', 'actors.json'))) {
    throw new Error('.moot/actors.json already exists. Use --force to rotate keys in the selected space.');
  }
  const spaceId = harness.topology === 'devcontainer-team' && opts.archetype === undefined
    ? projectSpaceId(cwd, opts.spaceId)
    : undefined;

  if (!existsSync(join(cwd, '.git'))) {
    console.warn(
      "Warning: this doesn't look like a git repository; " +
      '.moot/ entries will not be versioned.',
    );
  }

  const existing = loadCredential(profile);

  const isOAuth = existing?.credential_type === 'oauth' || Boolean(existing?.refresh_token_ref);
  const isStaticToken = Boolean(existing) && !isOAuth;

  if (!existing) {
    await runOAuthFlowAndStore(profile, opts, spaceId !== undefined);
  } else if (isOAuth) {
    await maybeRefreshAccessToken(profile, existing!, opts);
  }

  const credAfter = loadCredential(profile);
  if (!credAfter) {
    throw new Error('credential missing after authentication');
  }

  const apiUrl = opts.apiUrl ?? credAfter.api_url;

  if (harness.topology === 'devcontainer-team') {
    const team = {
      cwd,
      credential: credAfter,
      apiUrl,
      profile,
      harness,
      force,
      yes,
      confirm,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    };
    // An existing project uses adoption even when authenticated via OAuth.
    if (spaceId || (isStaticToken && !opts.archetype && harness.name === 'claude-code')) {
      await adoptSpaceAgents({ ...team, ...(spaceId ? { spaceId } : {}) });
      return;
    }
    await devcontainerTeamFlow({
      ...team,
      ...(opts.promptArchetype ? { promptArchetype: opts.promptArchetype } : {}),
      ...(opts.archetype ? { archetype: opts.archetype } : {}),
    });
  } else {
    await hostSideSoloFlow({
      cwd,
      harness,
      credential: credAfter,
      apiUrl,
      profile,
      force,
      yes,
      confirm,
      showToken: opts.showToken ?? false,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }
}

interface DevcontainerTeamArgs {
  cwd: string;
  harness: HarnessEntry;
  credential: Credential;
  apiUrl: string;
  profile: string;
  force: boolean;
  yes: boolean;
  confirm: (prompt: string) => Promise<boolean>;
  fetch?: typeof globalThis.fetch;
  promptArchetype?: (q: string) => Promise<string>;
  archetype?: string;
}

async function devcontainerTeamFlow(args: DevcontainerTeamArgs): Promise<void> {
  const archetype = await resolveArchetype({
    ...(args.archetype !== undefined ? { archetype: args.archetype } : {}),
    yes: args.yes,
    ...(args.promptArchetype ? { promptArchetype: args.promptArchetype } : {}),
  });

  const fetchImpl = args.fetch ?? globalThis.fetch;
  const idempotencyKey = generateIdempotencyKey();

  console.log(`Using profile '${args.profile}' (authenticated on ${args.apiUrl})`);
  console.log(`Installing archetype ${archetype.id}@${archetype.version}...`);

  const res = await fetchImpl(`${args.apiUrl}/api/teams/install`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.credential.token}`,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({
      archetype_id: archetype.id,
      archetype_version: archetype.version,
    }),
  });

  if (res.status === 401) {
    const body = await res.text();
    if (body.includes('revoked_installation')) {
      console.error(
        `Installation ${args.credential.installation_id ?? ''} has been revoked. ` +
        `Run 'moot init --profile ${args.profile}' again to reinstall.`,
      );
    } else {
      console.error('Authorization failed. Run `moot init` again to re-authenticate.');
    }
    throw new Error(`install failed (${res.status})`);
  }
  if (res.status !== 200 && res.status !== 201) {
    const body = await res.text();
    throw new Error(`/api/teams/install failed (${res.status}): ${body}`);
  }

  const rawResp = (await res.json()) as Record<string, unknown>;

  // SEC-5: server returns agents[] with registration_ticket_id; CLI exchanges
  // each ticket for plaintext api_key inside this shell process. Plaintext
  // never leaves the CLI: written to .moot/actors.json at 0600.
  const installResp = await synthesizeInstallResponse(rawResp, args.apiUrl, fetchImpl);

  if (installResp.installation_id) {
    const updated: Credential = {
      ...args.credential,
      installation_id: installResp.installation_id,
    };
    const { storeCredential } = await import('../credential.js');
    storeCredential(updated, args.profile);
  }

  await generateTeam(args, installResp);
}

async function generateTeam(
  args: DevcontainerTeamArgs,
  installResp: GenerateArgs['installResp'],
): Promise<void> {
  const generatorArgs = {
    installResp,
    cwd: args.cwd,
    force: args.force,
    yes: args.yes,
    confirm: args.confirm,
    apiUrl: args.apiUrl,
  };
  if (args.harness.name === 'cursor-agent') {
    await generateCursorAgent(generatorArgs);
  } else if (args.harness.name === 'codex') {
    await generateCodex(generatorArgs);
  } else {
    await generateClaudeCode(generatorArgs);
  }

  console.log("\nDone. Run 'moot up' to bring your team online.");
}

interface HostSideSoloArgs {
  cwd: string;
  harness: HarnessEntry;
  credential: Credential;
  apiUrl: string;
  profile: string;
  force: boolean;
  yes: boolean;
  confirm: (prompt: string) => Promise<boolean>;
  showToken: boolean;
  fetch?: typeof globalThis.fetch;
}

async function hostSideSoloFlow(args: HostSideSoloArgs): Promise<void> {
  const fetchImpl = args.fetch ?? globalThis.fetch;
  const patName = `mootup-${args.harness.name}-${args.profile}-${Date.now()}`;
  const res = await fetchImpl(`${args.apiUrl}/api/personal-access-tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.credential.token}`,
    },
    body: JSON.stringify({ name: patName }),
  });
  if (res.status !== 200 && res.status !== 201) {
    const body = await res.text();
    throw new Error(`PAT mint failed (${res.status}): ${body}`);
  }
  const patResp = (await res.json()) as { token: string; pat_id?: string };

  if (args.harness.name === 'cursor-ide') {
    await generateCursorIde({
      token: patResp.token,
      apiUrl: args.apiUrl,
      cwd: args.cwd,
      force: args.force,
      yes: args.yes,
      confirm: args.confirm,
    });
  } else {
    await generateSdk({
      token: patResp.token,
      apiUrl: args.apiUrl,
      showToken: args.showToken,
    });
  }

  console.log(`PAT minted (prefix: ${patResp.token.slice(0, 12)}…).`);
  console.log(
    `Revoke at ${args.apiUrl}/settings/access if compromised or no longer needed.`,
  );
}

async function runOAuthFlowAndStore(profile: string, opts: InitOptions, adopting: boolean): Promise<void> {
  if (!shouldUseBrowser()) {
    throw new Error(
      'Headless environment detected (no DISPLAY/WAYLAND_DISPLAY); browser OAuth flow unavailable. ' +
      "Install on a host with browser access, or use 'moot login --token <PAT>' to fall back to a personal access token.",
    );
  }
  const apiUrl = opts.apiUrl ?? 'https://mootup.io';
  const flow = await runBrowserFlow({
    ...(adopting ? { scope: 'actor:read space:read' } : {}),
    apiUrl,
    ...(opts.fetch ? { fetchImpl: opts.fetch } : {}),
    ...(opts.openBrowser ? { openImpl: opts.openBrowser } : {}),
    ...(opts.waitForCallback ? { waitForCallbackImpl: opts.waitForCallback } : {}),
  });
  const userId = await fetchUserId(apiUrl, flow.access_token, opts.fetch);
  const bundle: OAuthCredentialBundle = {
    api_url: apiUrl,
    user_id: userId,
    access_token: flow.access_token,
    refresh_token: flow.refresh_token,
    access_token_expires_at: flow.access_token_expires_at,
  };
  await storeOAuthCredential(profile, bundle);
}

async function maybeRefreshAccessToken(
  profile: string,
  cred: Credential,
  opts: InitOptions,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = cred.access_token_expires_at ?? 0;
  if (expiresAt > now + 60) return;
  const refreshToken = await loadRefreshToken(profile);
  if (!refreshToken) return;
  const result = await refreshAccessToken({
    apiUrl: cred.api_url,
    refreshToken,
    ...(opts.fetch ? { fetchImpl: opts.fetch } : {}),
  });
  const bundle: OAuthCredentialBundle = {
    api_url: cred.api_url,
    user_id: cred.user_id,
    access_token: result.access_token,
    refresh_token: result.refresh_token,
    access_token_expires_at: result.access_token_expires_at,
  };
  if (cred.installation_id !== undefined) bundle.installation_id = cred.installation_id;
  await storeOAuthCredential(profile, bundle);
}

async function fetchUserId(
  apiUrl: string,
  token: string,
  fetchOverride?: typeof globalThis.fetch,
): Promise<string> {
  const fetchImpl = fetchOverride ?? globalThis.fetch;
  const res = await fetchImpl(`${apiUrl}/api/actors/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status !== 200) {
    throw new Error(`/api/actors/me lookup failed (${res.status})`);
  }
  const body = (await res.json()) as { actor_id?: string };
  if (!body.actor_id) throw new Error('/api/actors/me missing actor_id');
  return body.actor_id;
}

interface ResolveArchetypeOpts {
  archetype?: string;
  yes?: boolean;
  promptArchetype?: (q: string) => Promise<string>;
}

async function resolveArchetype(opts: ResolveArchetypeOpts): Promise<ArchetypeEntry> {
  if (opts.archetype) {
    const found = findArchetype(opts.archetype);
    if (!found) {
      const ids = ARCHETYPE_CATALOG.map((a) => a.id).join(', ');
      throw new Error(`Unknown archetype '${opts.archetype}'. Known: ${ids}`);
    }
    return found;
  }
  if (opts.yes) return findArchetype(DEFAULT_ARCHETYPE)!;
  return promptArchetype(opts.promptArchetype);
}

async function adoptSpaceAgents(args: DevcontainerTeamArgs & { spaceId?: string }): Promise<void> {
  const { credential, apiUrl, force, yes, confirm } = args;

  const client = createMootupClient({
    baseUrl: apiUrl,
    apiKey: credential.token,
    ...(args.fetch ? { fetch: args.fetch } : {}),
  });

  console.log(`Using profile '${args.profile}' (authenticated on ${apiUrl})`);
  const spaceId = args.spaceId ?? await fetchDefaultSpace(client);
  console.log(`Adopting sponsored agents in space ${spaceId}`);
  const members = await fetchProjectAgents(client, spaceId);
  const agents = await fetchEligibleAgents(client, members, force);
  if (agents.length === 0) {
    throw new Error(
      `No ${force ? '' : 'keyless '}sponsored agents to adopt in ${spaceId}. ` +
      'Check the profile and space membership.' +
      (force ? '' : ' Use --force to rotate existing keys.'),
    );
  }

  console.log(`Found ${agents.length} eligible agents in ${spaceId}:`);
  for (const a of agents) {
    console.log(`  - ${a.display_name.padEnd(16)} (${a.actor_id})`);
  }

  if (force && !yes) {
    const ok = await confirm(
      `Rotate keys for ${agents.length} agents in ${spaceId}? ` +
      `Shared agents will disconnect in every space. Continue? [y/N] `,
    );
    if (!ok) {
      console.log('Aborted.');
      return;
    }
  }

  const adopted = await rotateKeys(client, agents, force, apiUrl, args.fetch ?? globalThis.fetch);
  await generateTeam(args, { space_id: spaceId, actors: adopted });
}

async function fetchDefaultSpace(client: MootupClient): Promise<string> {
  const { data, response } = await client.GET('/api/actors/me');
  if (response.status !== 200) {
    throw new Error(
      `Could not fetch your account (${response.status}). ` +
      `Your credential may have expired — run 'moot login' again.`,
    );
  }
  const spaceId = data?.default_space_id;
  if (!spaceId) throw new Error('Your account has no default space. Specify --space-id.');
  return validateSpaceId(spaceId, 'account default');
}

function roleKey(name: string): string {
  return name.toLowerCase().replace(/ /g, '_');
}

async function fetchEligibleAgents(
  client: MootupClient,
  members: Set<string>,
  force: boolean,
): Promise<Agent[]> {
  const { data, response } = await client.GET('/api/actors/me/agents');
  if (!response.ok || !Array.isArray(data)) {
    throw new Error(`Could not list sponsored agents (${response.status}).`);
  }
  const out: Agent[] = [];
  const roles = new Set<string>();
  for (const agent of data) {
    if (agent.actor_type !== 'agent' || !members.has(agent.actor_id)) continue;
    if (!force && agent.api_key_prefix) continue;
    const role = roleKey(agent.display_name);
    if (!role || roles.has(role)) {
      throw new Error(`Duplicate or empty role "${role}" in this space. Rename the agent before rotating keys.`);
    }
    roles.add(role);
    out.push(agent);
  }
  return out;
}

async function rotateKeys(
  client: MootupClient,
  agents: Agent[],
  force: boolean,
  apiUrl: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<InstallResponse['actors']> {
  const adopted: InstallResponse['actors'] = Object.create(null);
  for (const agent of agents) {
    const role = roleKey(agent.display_name);
    const { data, response } = await client.POST(
      '/api/actors/{actor_id}/rotate-key',
      {
        params: { path: { actor_id: agent.actor_id } },
        ...(force ? { headers: { 'X-Force-Rotate': 'true' } } : {}),
      },
    );
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(
        `rotate-key failed for ${agent.display_name} (${response.status})`,
      );
    }
    const body = (data as Record<string, unknown> | undefined) ?? {};
    // SEC-5: agent rotate-key returns registration_ticket_id; exchange to obtain plaintext.
    const ticketId = typeof body.registration_ticket_id === 'string' ? body.registration_ticket_id : '';
    if (!ticketId) {
      throw new Error(
        `rotate-key missing registration_ticket_id for ${agent.display_name}`,
      );
    }
    const apiKey = await exchangeRegistrationTicket(apiUrl, ticketId, fetchImpl);
    adopted[role] = {
      actor_id: agent.actor_id,
      api_key: apiKey,
      display_name: agent.display_name,
    };
    console.log(`  ${agent.display_name.padEnd(16)} ✓`);
  }
  return adopted;
}

/**
 * SEC-5: assemble the harness-shaped InstallResponse from the server's
 * agents[] payload. Each agent's registration_ticket_id is exchanged for a
 * plaintext api_key inline. Backwards-tolerant of the legacy `actors`
 * record shape used by older mocks/tests; both paths yield the same
 * harness-consumable structure.
 */
async function synthesizeInstallResponse(
  raw: Record<string, unknown>,
  apiUrl: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<InstallResponse> {
  const installation_id = String(raw.installation_id ?? '');
  const team_id = String(raw.team_id ?? '');
  const space_id = typeof raw.space_id === 'string' ? raw.space_id : team_id;
  const space_name = typeof raw.space_name === 'string' ? raw.space_name : undefined;

  const actors: Record<string, { actor_id: string; api_key: string; display_name: string }> = {};

  // SEC-5 path: agents[] with registration_ticket_id.
  if (Array.isArray(raw.agents)) {
    for (const item of raw.agents) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      const role = typeof a.role === 'string' ? a.role : '';
      const ticketId = typeof a.registration_ticket_id === 'string' ? a.registration_ticket_id : '';
      if (!role || !ticketId) {
        throw new Error(
          `/api/teams/install agent missing role or registration_ticket_id (server-side schema regression?)`,
        );
      }
      const apiKey = await exchangeRegistrationTicket(apiUrl, ticketId, fetchImpl);
      actors[role.toLowerCase().replace(/ /g, '_')] = {
        actor_id: typeof a.agent_id === 'string' ? a.agent_id : '',
        api_key: apiKey,
        display_name: typeof a.agent_name === 'string' ? a.agent_name : (typeof a.display_name === 'string' ? a.display_name : ''),
      };
    }
  }

  // Legacy path: actors record (kept for older mocks; harmless when agents[] is present).
  if (Object.keys(actors).length === 0 && raw.actors && typeof raw.actors === 'object') {
    for (const [role, value] of Object.entries(raw.actors as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      const apiKey = typeof v.api_key === 'string' ? v.api_key : '';
      if (!apiKey) continue;
      actors[role.toLowerCase().replace(/ /g, '_')] = {
        actor_id: typeof v.actor_id === 'string' ? v.actor_id : '',
        api_key: apiKey,
        display_name: typeof v.display_name === 'string' ? v.display_name : '',
      };
    }
  }

  const out: InstallResponse = {
    installation_id,
    team_id,
    space_id,
    actors,
  };
  if (space_name !== undefined) out.space_name = space_name;
  return out;
}

// Inv 10: keep PROFILE_RE referenced in this module for grep-backed tests.
void PROFILE_RE;

export function cmdListHarnesses(): void {
  process.stdout.write(formatHarnessList());
}
