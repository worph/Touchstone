/**
 * `POST /assays` — an operator asking for one more audit of one app.
 *
 * The route enqueues and does not run, so what it owns is admission: a name outside the store
 * list and a runner switched off are refused rather than written, because either would leave a
 * request at the head of a queue nothing can drain. And a second press is not a second request.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ReportIndex } from '../store/index.js';
import type { SubjectRegistry } from '../store/registry.js';
import { EventLog } from '../services/events.js';
import { Scheduler } from '../scheduler/index.js';
import routes from './assays.js';

let dir: string;
let events: EventLog;
let app: FastifyInstance | undefined;

const index = {
  sections: () => ['static'],
  latest: () => null,
  latestAny: () => null,
  subjects: () => [],
} as unknown as ReportIndex;

const registry = {
  list: () => ['yundera~Alpha', 'yundera~Beta'],
  isLive: true,
  status: () => [{ id: 'yundera', repo: 'Yundera/AppStore', ref: 'main', count: 2, live: true }],
} as unknown as SubjectRegistry;

function runner(enabled: boolean) {
  return { enabled, status: () => ({ runs: [], last: null }) } as never;
}

async function make(): Promise<Scheduler> {
  const s = new Scheduler({
    constants: { fresh_days: 7, stuck_days: 7, lease_min: 120, cooldown_min: 55, max_tries: 3 },
    armed: false,
    stateDir: dir,
    index,
    registry,
    events,
  });
  await s.load();
  return s;
}

async function serve(scheduler: Scheduler, enabled = true): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(routes, { scheduler, runner: runner(enabled) });
  await instance.ready();
  return instance;
}

const ask = (subject: string) => app!.inject({ method: 'POST', url: '/assays', payload: { subject } });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'touchstone-assays-'));
  events = new EventLog(dir);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  await events.flush();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('POST /assays', () => {
  it('refuses an app the store list does not name, and writes nothing', async () => {
    const s = await make();
    app = await serve(s);
    const res = await ask('Gamma');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: string }).error).toContain('Gamma');
    // A row here would be a request the tick never reads and only a delete removes.
    expect(Object.keys(s.snapshot().subjects)).toEqual([]);
    expect(s.isFlagged('Gamma')).toBe(false);
  });

  it('refuses while the runner is switched off, and flags nothing', async () => {
    const s = await make();
    app = await serve(s, false);
    const res = await ask('Alpha');
    expect(res.statusCode).toBe(409);
    expect(s.isFlagged('yundera~Alpha')).toBe(false);
    expect(s.snapshot().subjects['yundera~Alpha']?.flagged_at).toBeUndefined();
  });

  it('queues a known app at the front of the line', async () => {
    const s = await make();
    app = await serve(s);
    const res = await ask('Alpha');
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ queued: true, already: false, subject: 'yundera~Alpha', position: 1 });
    expect(s.isFlagged('yundera~Alpha')).toBe(true);
  });

  it('does not send an app to the back of its own queue when pressed twice', async () => {
    const s = await make();
    app = await serve(s);
    await ask('Alpha');
    const first = s.snapshot().subjects['yundera~Alpha']?.flagged_at;
    expect(first).toBeDefined();
    await new Promise((r) => setTimeout(r, 5));
    const res = await ask('Alpha');
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ queued: true, already: true, position: 1 });
    expect(s.snapshot().subjects['yundera~Alpha']?.flagged_at).toBe(first);
  });
});
