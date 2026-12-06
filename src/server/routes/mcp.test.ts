/**
 * `POST /mcp` — the only way an audit agent records anything.
 *
 * Every verdict is computed from what comes through here, so the mapping from tool name to
 * ledger call is held: the three tools and no `record_result`, the run token read from the
 * arguments, the reply the agent reads back, and a token we never minted refused visibly.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EventLog } from '../services/events.js';
import { RunLedger, type CanonicalRequirement } from '../services/ledger.js';
import routes from './mcp.js';

const SECTIONS = [
  { id: 'static', name: 'Static Review Protocol', phases: [] as string[] },
  { id: 'functional', name: 'Functional Review Protocol', phases: ['A', 'C', 'D'] },
];

const CANONICAL: CanonicalRequirement[] = [
  { id: 'cpu-shares', text: 'cpu_shares set on all services', section: 'static' },
  { id: 'phase-g-persistence', text: 'G — data survives a reinstall', section: 'functional', requires: 'bench' },
];

const RUN = 'Ntfy@yundera';

let dir: string;
let events: EventLog;
let ledger: RunLedger;
let app: FastifyInstance;

interface ToolResult {
  result: { isError?: boolean; content: { type: string; text: string }[] };
}

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult['result']> {
  const res = await app.inject({ method: 'POST', url: '/mcp', payload: rpc('tools/call', { name, arguments: args }) });
  expect(res.statusCode).toBe(200);
  return (res.json() as ToolResult).result;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'touchstone-mcp-'));
  events = new EventLog(dir);
  ledger = new RunLedger({ events });
  app = Fastify();
  await app.register(routes, { ledger });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await events.flush();
  await fs.rm(dir, { recursive: true, force: true });
});

function open() {
  return ledger.open({ subject: 'Ntfy', run: RUN, sections: SECTIONS, canonical: CANONICAL });
}

describe('POST /mcp', () => {
  it('offers the three recording tools and no way to post a verdict', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp', payload: rpc('tools/list') });
    const names = (res.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    expect(names).toEqual(['list_requirements', 'record_phase', 'record_requirement']);
    expect(names).not.toContain('record_result');
  });

  it('hands the agent this run’s sections and canonical ids', async () => {
    const t = open();
    const out = await call('list_requirements', { run_token: t.token });
    expect(out.isError).toBeUndefined();
    const body = JSON.parse(out.content[0]!.text) as { sections: { id: string }[]; requirements: { id: string }[] };
    expect(body.sections.map((s) => s.id)).toEqual(['static', 'functional']);
    expect(body.requirements.map((r) => r.id)).toEqual(['cpu-shares', 'phase-g-persistence']);
  });

  it('records a requirement against the run the token names, and says what it recorded', async () => {
    const t = open();
    const out = await call('record_requirement', {
      run_token: t.token,
      id: 'cpu-shares',
      verdict: 'fail',
      severity: 'Major',
      note: 'no cpu_shares on dufs',
    });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content[0]!.text)).toEqual({
      recorded: 'cpu-shares',
      section: 'static',
      verdict: 'fail',
      unlisted: false,
    });
    expect(ledger.liveFor(RUN)?.requirements).toEqual([
      expect.objectContaining({ id: 'cpu-shares', section: 'static', verdict: 'fail', severity: 'major', note: 'no cpu_shares on dufs' }),
    ]);
  });

  it('passes the agent’s section through for an item the list does not name', async () => {
    const t = open();
    const out = await call('record_requirement', { run_token: t.token, id: 'invented', section: 'functional', verdict: 'pass' });
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({ recorded: 'invented', section: 'functional', unlisted: true });
  });

  it('refuses a token it never minted as a tool error, and records nothing', async () => {
    const t = open();
    const out = await call('record_requirement', { run_token: 'made-up', id: 'cpu-shares', verdict: 'pass' });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.text).toContain('unknown or expired run_token');
    expect(ledger.liveFor(RUN)?.requirements).toEqual([]);
    expect(t.token).not.toBe('made-up');
  });

  it('refuses a stale token after its run has closed', async () => {
    const t = open();
    ledger.close(t.token);
    const out = await call('record_phase', { run_token: t.token, phase: 'A', result: 'pass' });
    expect(out.isError).toBe(true);
  });

  it('routes a phase to the section the agent names', async () => {
    const t = open();
    // Without a section, an unplanned phase goes to the only section with a plan (`functional`).
    const out = await call('record_phase', { run_token: t.token, phase: 'X', section: 'static', result: 'errored' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content[0]!.text)).toEqual({ recorded: 'X', section: 'static', result: 'errored' });
    expect(ledger.liveFor(RUN)?.phases).toEqual([expect.objectContaining({ phase: 'X', section: 'static', result: 'errored' })]);
  });

  it('answers an unknown tool as a tool error rather than a crash', async () => {
    const t = open();
    const out = await call('record_result', { run_token: t.token, verdict: 'compliant' });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.text).toContain('no such tool');
  });
});
