/**
 * The Workshop page's API. The service is tested on its own; what the route adds is held here:
 * the GitHub token is write-only over HTTP too, the arm switch takes a boolean or null and
 * nothing that merely looks like one, and a refusal reaches the page with its own status.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GitHubTokenStore } from '../store/githubtoken.js';
import { WorkshopStore } from '../store/workshop.js';
import { EventLog } from '../services/events.js';
import { GitHubClient } from '../services/github.js';
import { GitHubProbe } from '../services/githubprobe.js';
import { Workshop } from '../services/workshop.js';
import routes from './workshop.js';

const ORIGIN = { id: 'yundera', repo: 'Yundera/AppStore', ref: 'main', apps_path: 'Apps' };

let dir: string;
let events: EventLog;
let tokens: GitHubTokenStore;
let app: FastifyInstance | undefined;

/** GitHub answers `/user` as whoever the bearer names. */
const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const p = String(url).replace('https://api.github.com', '');
  const json = (status: number, body: unknown) =>
    ({ ok: status < 400, status, text: async () => JSON.stringify(body) }) as Response;
  if (p === '/user') return json(200, { login: auth.endsWith('boot') ? 'Boot' : 'Page', id: 1 });
  if (p === '/repos/Yundera/AppStore') return json(200, { permissions: { push: true } });
  if (p === '/repos/Yundera/AppStore/labels/touchstone') return json(200, { name: 'touchstone' });
  return json(404, { message: 'Not Found' });
}) as typeof fetch;

const make = (token: string) => new GitHubClient({ token, repo: ORIGIN.repo, fetchImpl });

async function workshop(bootToken: string): Promise<Workshop> {
  const store = new WorkshopStore(path.join(dir, 'state'), path.join(dir, 'workshop'), { maxFileBytes: 1 << 20, maxTotalBytes: 1 << 22 });
  await store.load();
  const github = bootToken ? make(bootToken) : undefined;
  return new Workshop({
    store,
    settings: { origin: 'yundera', armed: false, auto_submit: false, prs_per_day: 1, max_rounds: 2, session_minutes: 10, currency_section: 'currency', login: '', commit_name: 'x', commit_email: '' },
    origins: [ORIGIN],
    ...(github ? { github } : {}),
    probe: new GitHubProbe({ ...(github ? { client: github } : {}), expectedLogin: '' }),
    tokens,
    tokenSource: 'boot',
    bootToken,
    makeGitHub: (token) => make(token),
    publicBaseUrl: 'https://touchstone.example',
    callbackUrl: 'http://touchstone/api/v1/mcp/workshop',
    agent: {},
    runner: { enabled: true, busyBackoffMin: 10 },
    index: { all: () => [], read: () => null },
    trialDeps: () => ({}) as never,
    trialsRoot: path.join(dir, 'trials'),
    events,
  });
}

async function serve(ws: Workshop): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(routes, { workshop: ws });
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-wsroute-'));
  events = new EventLog(path.join(dir, 'state'));
  await events.load();
  tokens = new GitHubTokenStore(dir);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  await events.flush();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('PUT /workshop/github', () => {
  it('sets the token and never sends it back', async () => {
    const ws = await workshop('');
    app = await serve(ws);
    const res = await app.inject({ method: 'PUT', url: '/workshop/github', payload: { token: 'ghp_SECRET' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ github: { state: 'ok', login: 'Page' }, github_token: { source: 'page' } });
    expect(res.body).not.toContain('ghp_SECRET');
    expect(res.body).not.toContain('SECRET');
    expect((await tokens.read())?.token).toBe('ghp_SECRET');

    const read = await app.inject({ method: 'GET', url: '/workshop/github' });
    expect(read.body).not.toContain('SECRET');
  });

  it('refuses something that is not a token with a 400, and stores nothing', async () => {
    const ws = await workshop('');
    app = await serve(ws);
    const res = await app.inject({ method: 'PUT', url: '/workshop/github', payload: { token: 42 } });
    expect(res.statusCode).toBe(400);
    expect(await tokens.read()).toBeNull();
    expect(ws.tokenInfo().source).toBeNull();
  });
});

describe('POST /workshop/arm', () => {
  it('arms on a boolean true', async () => {
    const ws = await workshop('');
    app = await serve(ws);
    const res = await app.inject({ method: 'POST', url: '/workshop/arm', payload: { armed: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ armed: true });
    expect(ws.armed).toBe(true);
  });

  it('refuses a string that looks like a boolean rather than arming on it', async () => {
    const ws = await workshop('');
    app = await serve(ws);
    for (const armed of ['false', 'true', 1]) {
      const res = await app.inject({ method: 'POST', url: '/workshop/arm', payload: { armed } });
      expect(res.statusCode, String(armed)).toBe(400);
      expect(ws.armed).toBe(false);
    }
  });
});

describe('a refusal', () => {
  it('reaches the page with its own status code', async () => {
    const ws = await workshop('ghp_boot');
    app = await serve(ws);
    const res = await app.inject({ method: 'POST', url: '/workshop/proposals/nope/submit' });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: string }).error).toContain('no such proposal: nope');
  });
});
