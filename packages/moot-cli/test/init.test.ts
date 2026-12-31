import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { components } from '@mootup/moot-sdk';
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { server } from './setup.js';
import { writeOAuthCredential } from './harness/helpers.js';

// F11.10: type-anchor msw mock bodies on OAS-generated types so missing
// fields surface as compile errors. R7 covers the type-compile invariant.
type RegistrationTicketExchangeResponse =
  components['schemas']['RegistrationTicketExchangeResponse'];

const ORIGINAL_HOME = process.env.HOME;
let fakeHome: string;
let fakeCwd: string;

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'mootup-cli-home-'));
  fakeCwd = mkdtempSync(join(tmpdir(), 'mootup-cli-cwd-'));
  mkdirSync(join(fakeCwd, '.git'));
  process.env.HOME = fakeHome;
  vi.resetModules();
});

afterEach(() => {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(fakeHome, { recursive: true, force: true });
  rmSync(fakeCwd, { recursive: true, force: true });
});

function writeCredential(): void {
  mkdirSync(join(fakeHome, '.mootup'), { mode: 0o700 });
  writeFileSync(
    join(fakeHome, '.mootup', 'credentials.json'),
    JSON.stringify(
      {
        default: {
          api_url: 'http://convo.test',
          token: 'mootup_pat_abc',
          user_id: 'usr_1',
        },
      },
      null,
      2,
    ),
  );
}

function spaceHandlers(spaceId: string, agentIds: string[]) {
  const url = 'http://convo.test/api/spaces/' + spaceId;
  return [
    http.get(url, () => HttpResponse.json({ space_id: spaceId, status: 'active' })),
    http.get(url + '/participants', () => HttpResponse.json(
      agentIds.map(participant_id => ({ participant_id, participant_type: 'agent' })),
    )),
  ];
}

describe('cmdInit', () => {
  it('errors in headless env when no credential (T3)', async () => {
    const prev = { display: process.env.DISPLAY, wayland: process.env.WAYLAND_DISPLAY };
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    try {
      const { cmdInit } = await import('../src/index.js');
      await expect(cmdInit({ cwd: fakeCwd })).rejects.toThrow(/Headless environment/);
    } finally {
      if (prev.display !== undefined) process.env.DISPLAY = prev.display;
      if (prev.wayland !== undefined) process.env.WAYLAND_DISPLAY = prev.wayland;
    }
  });

  it('rotates keys and writes .moot/actors.json (T4)', async () => {
    writeCredential();
    server.use(
      ...spaceHandlers('spc_abc', ['act_1', 'act_2']),
      http.get('http://convo.test/api/actors/me', () =>
        HttpResponse.json({
          actor_id: 'usr_1',
          display_name: 'Test User',
          default_space_id: 'spc_abc',
        }),
      ),
      http.get('http://convo.test/api/actors/me/agents', () =>
        HttpResponse.json([
          {
            actor_id: 'act_1',
            display_name: 'Leader',
            actor_type: 'agent',
            api_key_prefix: null,
          },
          {
            actor_id: 'act_2',
            display_name: 'Spec',
            actor_type: 'agent',
            api_key_prefix: null,
          },
        ]),
      ),
      http.post('http://convo.test/api/actors/act_1/rotate-key', () =>
        HttpResponse.json({ registration_ticket_id: 'rgt_1' }),
      ),
      http.post('http://convo.test/api/actors/act_2/rotate-key', () =>
        HttpResponse.json({ registration_ticket_id: 'rgt_2' }),
      ),
      http.post('http://convo.test/api/registration-tickets/rgt_1/exchange', () =>
        HttpResponse.json<RegistrationTicketExchangeResponse>({
          actor_id: 'act_1',
          api_key: 'convo_key_rotated_1',
          display_name: 'Leader',
          actor_type: 'agent',
          api_key_prefix: 'convo_key_ro',
        }),
      ),
      http.post('http://convo.test/api/registration-tickets/rgt_2/exchange', () =>
        HttpResponse.json<RegistrationTicketExchangeResponse>({
          actor_id: 'act_2',
          api_key: 'convo_key_rotated_2',
          display_name: 'Spec',
          actor_type: 'agent',
          api_key_prefix: 'convo_key_ro',
        }),
      ),
    );
    const { cmdInit } = await import('../src/index.js');
    await cmdInit({ cwd: fakeCwd });
    const actorsPath = join(fakeCwd, '.moot', 'actors.json');
    expect(existsSync(actorsPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(actorsPath, 'utf8'));
    expect(parsed.space_id).toBe('spc_abc');
    expect(parsed.space_name).toBe('spc_abc');
    expect(parsed.actors.leader.api_key).toBe('convo_key_rotated_1');
    expect(parsed.actors.spec.api_key).toBe('convo_key_rotated_2');
    expect(statSync(actorsPath).mode & 0o777).toBe(0o600);
    // D-INIT-MINIMAL: .devcontainer/ installed (from templates)
    expect(existsSync(join(fakeCwd, '.devcontainer'))).toBe(true);
    expect(existsSync(join(fakeCwd, '.devcontainer', 'devcontainer.json'))).toBe(true);
  });

  it('refuses when .moot/actors.json exists without --force (T5)', async () => {
    writeCredential();
    mkdirSync(join(fakeCwd, '.moot'));
    writeFileSync(join(fakeCwd, '.moot', 'actors.json'), '{}');
    const { cmdInit } = await import('../src/index.js');
    await expect(cmdInit({ cwd: fakeCwd })).rejects.toThrow(/already exists/);
  });

  it('R2 — OAuth happy path: seeds no credential, exchanges code, installs team', async () => {
    const credsMod = await import('../src/auth/credentials.js');
    credsMod.__setKeytarForTest({
      setPassword: vi.fn(async () => {}),
      getPassword: vi.fn(async () => 'ref_tok_stored'),
      deletePassword: vi.fn(async () => true),
    });
    credsMod.__clearSessionMemoryForTest();

    const calls: { url: string; body: string; method: string; headers: Headers }[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL | Request).toString();
      const body = typeof init?.body === 'string' ? init.body : '';
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers ?? {});
      calls.push({ url, body, method, headers });
      if (url.endsWith('/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'acc_tok',
            refresh_token: 'ref_tok',
            expires_in: 1800,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      if (url.endsWith('/api/actors/me')) {
        return new Response(JSON.stringify({ actor_id: 'usr_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }) as unknown as Response;
      }
      if (url.endsWith('/api/teams/install')) {
        return new Response(
          JSON.stringify({
            installation_id: 'inst_new',
            team_id: 'team_x',
            space_id: 'spc_new',
            space_name: 'My Team',
            actors: {
              leader: { actor_id: 'act_1', api_key: 'convo_key_1', display_name: 'Leader' },
              spec: { actor_id: 'act_2', api_key: 'convo_key_2', display_name: 'Spec' },
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    process.env.DISPLAY = ':0';
    try {
      const { cmdInit } = await import('../src/index.js');
      await cmdInit({
        cwd: fakeCwd,
        apiUrl: 'http://convo.test',
        fetch: fakeFetch,
        openBrowser: async () => {},
        waitForCallback: async () => 'auth_code',
        archetype: 'mootup/loop-4',
      });
    } finally {
      delete process.env.DISPLAY;
      credsMod.__setKeytarForTest(null);
    }

    const installCall = calls.find((c) => c.url.endsWith('/api/teams/install'));
    expect(installCall).toBeDefined();
    const idempKey = installCall!.headers.get('Idempotency-Key');
    expect(idempKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(installCall!.headers.get('Authorization')).toBe('Bearer acc_tok');
    expect(installCall!.body).toContain('"archetype_id":"mootup/loop-4"');

    const actorsPath = join(fakeCwd, '.moot', 'actors.json');
    expect(existsSync(actorsPath)).toBe(true);
    const actors = JSON.parse(readFileSync(actorsPath, 'utf8'));
    expect(actors.actors.leader.api_key).toBe('convo_key_1');
  });

  it('R3 — PAT escape hatch: PAT credential skips OAuth flow', async () => {
    writeCredential();
    const calls: string[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      let url: string;
      if (typeof input === 'string') url = input;
      else if (input instanceof URL) url = input.toString();
      else url = (input as Request).url;
      calls.push(url);
      if (url.endsWith('/api/actors/me')) {
        return new Response(
          JSON.stringify({
            actor_id: 'usr_1',
            display_name: 'Test User',
            default_space_id: 'spc_abc',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      if (url.endsWith('/api/spaces/spc_abc')) {
        return Response.json({ space_id: 'spc_abc', status: 'active' });
      }
      if (url.endsWith('/api/spaces/spc_abc/participants')) {
        return Response.json([{ participant_id: 'act_1', participant_type: 'agent' }]);
      }
      if (url.endsWith('/api/actors/me/agents')) {
        return new Response(
          JSON.stringify([
            {
              actor_id: 'act_1',
              display_name: 'Leader',
              actor_type: 'agent',
              api_key_prefix: null,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      if (url.endsWith('/api/actors/act_1/rotate-key')) {
        return new Response(
          JSON.stringify({ registration_ticket_id: 'rgt_pat_1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      if (url.endsWith('/api/registration-tickets/rgt_pat_1/exchange')) {
        return new Response(
          JSON.stringify({
            actor_id: 'act_1',
            api_key: 'convo_key_1',
            display_name: 'Leader',
            actor_type: 'agent',
            api_key_prefix: 'convo_key_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ) as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    // msw is still up; override with our fakeFetch threaded via opts.fetch so cmdInit's SDK uses it.
    const { cmdInit } = await import('../src/index.js');
    await cmdInit({ cwd: fakeCwd, fetch: fakeFetch });
    // No /oauth/ endpoint should have been touched (PAT skips OAuth entirely).
    expect(calls.some((u) => u.includes('/oauth/'))).toBe(false);
    // Legacy keyless flow wrote .moot/actors.json
    const actorsPath = join(fakeCwd, '.moot', 'actors.json');
    expect(existsSync(actorsPath)).toBe(true);
  });

  it('stages .devcontainer/ when it already exists (T6)', async () => {
    writeCredential();
    mkdirSync(join(fakeCwd, '.devcontainer'));
    writeFileSync(
      join(fakeCwd, '.devcontainer', 'devcontainer.json'),
      '{"preserved": true}',
    );
    server.use(
      ...spaceHandlers('spc_abc', ['act_1', 'act_2']),
      http.get('http://convo.test/api/actors/me', () =>
        HttpResponse.json({
          actor_id: 'usr_1',
          display_name: 'Test User',
          default_space_id: 'spc_abc',
        }),
      ),
      http.get('http://convo.test/api/actors/me/agents', () =>
        HttpResponse.json([
          {
            actor_id: 'act_1',
            display_name: 'Leader',
            actor_type: 'agent',
            api_key_prefix: null,
          },
        ]),
      ),
      http.post('http://convo.test/api/actors/act_1/rotate-key', () =>
        HttpResponse.json({ registration_ticket_id: 'rgt_t6' }),
      ),
      http.post('http://convo.test/api/registration-tickets/rgt_t6/exchange', () =>
        HttpResponse.json({
          actor_id: 'act_1',
          api_key: 'convo_key_rotated_1',
          display_name: 'Leader',
          actor_type: 'agent',
          api_key_prefix: 'convo_key_ro',
        }),
      ),
    );
    const { cmdInit } = await import('../src/index.js');
    await cmdInit({ cwd: fakeCwd });
    // Operator's existing .devcontainer/ preserved
    const preserved = readFileSync(
      join(fakeCwd, '.devcontainer', 'devcontainer.json'),
      'utf8',
    );
    expect(preserved).toContain('preserved');
    // Staged copy under .moot/suggested-devcontainer/
    expect(
      existsSync(join(fakeCwd, '.moot', 'suggested-devcontainer', 'devcontainer.json')),
    ).toBe(true);
  });

  // R7 (compile-only — test passes when the file builds; per F11.10 no missing
  // fields under strict TS).
  it('R7 — exchange mock satisfies RegistrationTicketExchangeResponse type', () => {
    const sample: RegistrationTicketExchangeResponse = {
      actor_id: 'agt_typecheck',
      actor_type: 'agent',
      api_key: 'convo_key_typecheck',
      api_key_prefix: 'convo_key_typ',
      display_name: 'TypeCheck',
    };
    expect(sample.actor_id).toBe('agt_typecheck');
  });
});

describe('existing project spaces', () => {
  const target = 'spc_target';
  const base = 'http://convo.test/api';
  const url = base + '/spaces/' + target;
  const agent = (actor_id: string, display_name: string, api_key_prefix: string | null = null) =>
    ({ actor_type: 'agent', actor_id, display_name, api_key_prefix });
  const actorsPath = () => join(fakeCwd, '.moot', 'actors.json');
  let rotations: string[];

  beforeEach(() => {
    rotations = [];
    server.use(
      ...spaceHandlers(target, ['agt_here', 'agt_guest']),
      http.get(base + '/actors/me/agents', () => HttpResponse.json([
        agent('agt_elsewhere', 'Leader', 'old'),
        agent('agt_here', 'Leader', 'old'),
        agent('agt_other', 'QA'),
      ])),
      http.post(base + '/actors/:id/rotate-key', ({ params, request }) => {
        rotations.push(params.id + ':' + request.headers.get('X-Force-Rotate'));
        return HttpResponse.json({ registration_ticket_id: 'rgt_test' });
      }),
      http.post(base + '/registration-tickets/rgt_test/exchange', () =>
        HttpResponse.json({ api_key: 'new-key' })),
    );
  });

  it('limits --force to sponsored participants even with identical names across projects', async () => {
    writeCredential();
    writeFileSync(join(fakeCwd, 'moot.toml'), '[convo]\nspace_id = "spc_other"');
    const { cmdInit } = await import('../src/index.js');
    const confirm = vi.fn(async () => true);
    await cmdInit({ cwd: fakeCwd, spaceId: target, force: true, confirm });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(target));
    expect(rotations).toEqual(['agt_here:true']);
    const saved = JSON.parse(readFileSync(actorsPath(), 'utf8'));
    expect(saved.space_id).toBe(target);
    expect(saved.actors).toEqual({
      leader: { actor_id: 'agt_here', display_name: 'Leader', api_key: 'new-key' },
    });
  });

  it('uses the TOML space for OAuth with Codex and skips keyed and unrelated agents', async () => {
    writeOAuthCredential(fakeHome);
    writeFileSync(join(fakeCwd, 'moot.toml'), "[convo]\nspace_id = 'spc_target' # project");
    server.use(
      http.get(url + '/participants', () => HttpResponse.json([
        { participant_id: 'p1', actor_id: 'agt_here', participant_type: 'agent' },
        { participant_id: 'agt_keyed', participant_type: 'agent' },
        { participant_id: 'agt_other', participant_type: 'human' },
      ])),
      http.get(base + '/actors/me/agents', () => HttpResponse.json([
        agent('agt_here', 'Doc-Leader'), agent('agt_keyed', 'QA', 'old'), agent('agt_other', 'Other'),
      ])),
    );
    const { cmdInit } = await import('../src/index.js');
    await cmdInit({ cwd: fakeCwd, harness: 'codex' });
    expect(rotations).toEqual(['agt_here:null']);
    expect(JSON.parse(readFileSync(actorsPath(), 'utf8')).actors['doc-leader'].actor_id).toBe('agt_here');
    expect(readFileSync(join(fakeCwd, '.devcontainer', 'devcontainer.json'), 'utf8')).toContain('moot-agent-team-codex');
  });

  it('also scopes forced adoption when falling back to the account default', async () => {
    writeCredential();
    server.use(http.get(base + '/actors/me', () =>
      HttpResponse.json({ actor_id: 'usr_1', default_space_id: target })));
    const { cmdInit } = await import('../src/index.js');
    await cmdInit({ cwd: fakeCwd, force: true, yes: true });
    expect(rotations).toEqual(['agt_here:true']);
    expect(JSON.parse(readFileSync(actorsPath(), 'utf8')).space_id).toBe(target);
  });

  it('retains the saved space on re-init and respects cancellation before mutation', async () => {
    writeCredential();
    mkdirSync(join(fakeCwd, '.moot'));
    const saved = JSON.stringify({ space_id: target });
    writeFileSync(actorsPath(), saved);
    const { cmdInit } = await import('../src/index.js');
    const confirm = vi.fn(async () => false);
    await cmdInit({ cwd: fakeCwd, force: true, confirm });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(target));
    expect(rotations).toEqual([]);
    expect(readFileSync(actorsPath(), 'utf8')).toBe(saved);
  });

  it.each([
    ['unknown space', http.get(url, () => new HttpResponse(null, { status: 404 })), /verify space/],
    ['archived space', http.get(url, () => HttpResponse.json({ space_id: target, status: 'archived' })), /not active/],
    ['unavailable roster', http.get(url + '/participants', () => new HttpResponse(null, { status: 403 })), /participants/],
    ['empty roster', http.get(url + '/participants', () => HttpResponse.json([])), /No sponsored/],
    ['role collision', http.get(base + '/actors/me/agents', () => HttpResponse.json([
      agent('agt_here', 'Doc Lead'), agent('agt_guest', 'doc_lead'),
    ])), /Duplicate or empty role/],
  ] as const)('stops before rotation on %s', async (_, handler, error) => {
    writeCredential();
    server.use(handler);
    const { cmdInit } = await import('../src/index.js');
    await expect(cmdInit({ cwd: fakeCwd, force: true, yes: true, spaceId: target })).rejects.toThrow(error);
    expect(rotations).toEqual([]);
    expect(existsSync(actorsPath())).toBe(false);
  });

  it('rejects invalid bindings and incompatible flags before authentication', async () => {
    const { cmdInit } = await import('../src/index.js');
    await expect(cmdInit({ cwd: fakeCwd, spaceId: '../other' })).rejects.toThrow(/Invalid space/);
    await expect(cmdInit({ cwd: fakeCwd, spaceId: target, harness: 'sdk' })).rejects.toThrow(/--space-id/);
    await expect(cmdInit({ cwd: fakeCwd, spaceId: target, archetype: 'mootup/loop-3' })).rejects.toThrow(/--archetype/);
    writeFileSync(join(fakeCwd, 'moot.toml'), '[convo]\nspace_id = ""');
    await expect(cmdInit({ cwd: fakeCwd })).rejects.toThrow(/Invalid space/);
    writeFileSync(join(fakeCwd, 'moot.toml'), '[convo');
    await expect(cmdInit({ cwd: fakeCwd })).rejects.toThrow(/Cannot read moot.toml/);
  });
});
