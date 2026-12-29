import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonContext, SyncResult } from '@shoehorn-dev/addon-sdk/backend';
import { createMockCtx, type MockCtxResult } from '@shoehorn-dev/addon-sdk/testing';
import manifest from '../manifest.json';
import { cut, kindOf } from './entity.js';
import { handleRoute, handleWebhook, sync } from './index.js';

// The addon only writes, and the mock keeps ctx.entities.list from a test as it does from the addon.
// So these tests may read, and one below runs on the manifest as it is.
const readable = { ...manifest, addon: { ...manifest.addon, permissions: { ...manifest.addon.permissions, shoehorn: [...manifest.addon.permissions.shoehorn, 'entities:read'] } } };

const URL = 'https://gitlab.corp.internal';
let mock: MockCtxResult;

/** A GitLab with these projects, changed by a test as it goes. */
let projects: Map<number, Record<string, unknown>>;
let files: Map<number, string[]>;
/** Answers a test puts in front of GitLab's own, by the text the path has. */
let faults: Array<{ has: string; status: number }>;

function project(id: number, more: Record<string, unknown> = {}): void {
  const path = `platform/p${id}`;
  projects.set(id, {
    id, name: `p${id}`, path_with_namespace: path, description: null, web_url: `${URL}/${path}`,
    archived: false, visibility: 'internal', topics: [], namespace: { full_path: 'platform' }, ...more,
  });
}

function answer(url: string): { status: number; body: unknown; headers: Record<string, string> } {
  const fault = faults.find(f => url.includes(f.has));
  if (fault) return { status: fault.status, body: { message: 'no' }, headers: {} };
  const ok = (body: unknown) => ({ status: 200, body, headers: {} });
  const missing = { status: 404, body: { message: '404 Not Found' }, headers: {} };
  const tree = /\/projects\/(\d+)\/repository\/tree/.exec(url);
  if (tree) {
    const names = files.get(Number(tree[1]));
    return names === undefined ? missing : ok(names.map(name => ({ name })));
  }
  const one = /\/projects\/(\d+)$/.exec(url);
  if (one) return projects.has(Number(one[1])) ? ok(projects.get(Number(one[1]))) : missing;
  if (/\/groups\/7\?/.test(url)) return ok({ full_path: 'platform' });
  const list = /\/groups\/7\/projects\?.*per_page=(\d+)&id_after=(\d+)$/.exec(url);
  if (list) return ok([...projects.values()].filter(p => (p.id as number) > Number(list[2])).sort((a, b) => (a.id as number) - (b.id as number)).slice(0, Number(list[1])));
  return missing;
}

function start(asked: typeof manifest = readable): void {
  const secrets = { gitlab_token: 'a-token' };
  mock = createMockCtx({ manifest: asked, config: { gitlab_url: `${URL}/`, group_id: '7' }, secrets });
  // The mock's answers are fixed when they are registered, and this GitLab changes.
  mock.mockHttpResponse(() => true, new Proxy({} as { status: number; body: unknown; headers: Record<string, string> }, {
    get: (_t, key) => answer(lastUrl)[key as 'status' | 'body' | 'headers'],
    has: () => true,
  }));
  const real = mock.ctx.http.request.bind(mock.ctx.http);
  mock.ctx.http.request = ((method: string, url: string, options?: never) => {
    lastUrl = url;
    tick?.();
    return real(method, url, options);
  }) as AddonContext['http']['request'];
  (globalThis as { ctx?: AddonContext }).ctx = mock.ctx;
}
let lastUrl = '';
let tick: (() => void) | undefined;

const names = (): string[] => mock.ctx.entities.list({ limit: 100 }).entities.map(e => e.serviceId).sort();
const last = (runs: SyncResult[]): SyncResult => runs[runs.length - 1]!;
function untilDone(most = 50): SyncResult[] {
  const runs: SyncResult[] = [];
  do {
    runs.push(sync());
    if (runs.length > most) throw new Error('the crawl never ends');
  } while (mock.ctx.state.get('crawl') !== null);
  return runs;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T12:00:00Z') });
  projects = new Map();
  files = new Map();
  faults = [];
  tick = undefined;
  start();
});
afterEach(() => vi.useRealTimers());

describe('sync', () => {
  it('puts every project of the group in the catalog', () => {
    project(1, { description: 'Takes payments', topics: ['payments'] });
    files.set(1, ['Dockerfile', 'go.mod']);
    project(2, { archived: true });
    for (let id = 3; id <= 60; id++) project(id);

    expect(sync()).toMatchObject({ success: true, itemsSynced: 60 });

    expect(mock.ctx.entities.list({ limit: 1 }).total).toBe(60);
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity).toMatchObject({
      name: 'platform/p1', type: 'service', lifecycle: 'production', description: 'Takes payments', owner: 'platform',
    });
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity?.tags).toEqual(['gitlab', 'go', 'internal', 'payments']);
    expect(mock.ctx.entities.get('gitlab-crawler:2').entity).toMatchObject({ lifecycle: 'deprecated', type: 'component' });
  });

  it('needs no more than its manifest asks for', () => {
    start(manifest);
    project(1);
    untilDone();
    projects.delete(1);
    project(2);
    expect(last(untilDone())).toMatchObject({ success: true, itemsSynced: 1 });
    expect(handleWebhook({ event: 'project.changed', headers: {}, body: '{"project":2}' }).status).toBe(200);
  });

  it('sends the token only as a header, and only to the configured GitLab', () => {
    project(1);
    sync();
    expect(mock.httpRequests.length).toBeGreaterThan(0);
    for (const r of mock.httpRequests) {
      expect(r.url.startsWith(`${URL}/api/v4/`)).toBe(true);
      expect(r.url).not.toContain('a-token');
    }
    expect(JSON.stringify(mock.logs)).not.toContain('a-token');
  });

  it('says so when nobody has set the token', () => {
    mock = createMockCtx({ manifest, config: { gitlab_url: URL, group_id: '7' } });
    (globalThis as { ctx?: AddonContext }).ctx = mock.ctx;
    expect(sync()).toMatchObject({ success: false, message: expect.stringContaining('Set the gitlab_token secret first') });
    expect(mock.httpRequests).toEqual([]);
  });

  // Whatever the time each request takes, the crawl ends with the same catalog.
  it.each([0, 400, 1100, 2500, 9000])('ends with every project when a request takes %i ms', ms => {
    for (let id = 1; id <= 70; id++) project(id * 3);
    tick = () => vi.advanceTimersByTime(ms);

    const runs = untilDone(150);

    expect(runs.every(r => r.success)).toBe(true);
    if (ms >= 1100) expect(runs.length).toBeGreaterThan(1);
    expect(mock.ctx.entities.list({ limit: 1 }).total).toBe(70);
    expect(handleRoute({ method: 'GET', path: '/progress', query: {}, headers: {} }).body).toMatchObject({ crawling: false, lastCrawl: { projects: 70, removed: 0 } });
  });

  it('removes what is gone, and keeps an entity through a rename', () => {
    for (let id = 1; id <= 5; id++) project(id);
    untilDone();
    projects.delete(2);
    project(3, { path_with_namespace: 'platform/renamed' });

    expect(last(untilDone()).message).toBe('Crawled 4 projects, removed 1, skipped 0');

    expect(names()).toEqual([1, 3, 4, 5].map(id => `gitlab-crawler:${id}`));
    expect(mock.ctx.entities.get('gitlab-crawler:3').entity?.name).toBe('platform/renamed');
  });

  // GitLab keeps a deleted project for days, under another name, and still lists it.
  it('removes a project that waits for its deletion, also when a whole page does', () => {
    for (let id = 1; id <= 60; id++) project(id);
    untilDone();
    for (let id = 1; id <= 30; id++) project(id, { path_with_namespace: `platform/p${id}-deletion_scheduled-${id}`, marked_for_deletion_on: '2026-12-28' });

    expect(last(untilDone()).message).toBe('Crawled 30 projects, removed 30, skipped 0');
    expect(names()).toEqual([...projects.keys()].filter(id => id > 30).map(id => `gitlab-crawler:${id}`).sort());
  });

  it.each([401, 403, 404, 429, 500, 503])('removes nothing when GitLab answers %i, and goes on afterwards', status => {
    for (let id = 1; id <= 40; id++) project(id);
    untilDone();
    projects.delete(1);
    // The second page: project 1 is gone, so the first ends at 26.
    faults = [{ has: 'id_after=26', status }];

    const failed = sync();
    expect(failed.success).toBe(false);
    expect(mock.ctx.entities.list({ limit: 1 }).total).toBe(40);

    faults = [];
    untilDone();
    expect(mock.ctx.entities.list({ limit: 1 }).total).toBe(39);
  });

  it('removes nothing when the group is suddenly empty', () => {
    project(1);
    untilDone();
    projects.clear();

    expect(sync()).toMatchObject({ success: false, message: expect.stringContaining('Nothing was removed') });
    expect(names()).toEqual(['gitlab-crawler:1']);
  });

  it('gets past a project GitLab fails on, and says which', () => {
    for (let id = 1; id <= 3; id++) project(id);
    faults = [{ has: '/projects/2/repository', status: 500 }];

    expect(last(untilDone()).success).toBe(true);
    expect(names()).toHaveLength(3);
    expect(handleRoute({ method: 'GET', path: '/skipped', query: {}, headers: {} }).body).toEqual({
      skipped: [{ project: 2, path: 'platform/p2', reason: 'GitLab answered 500' }],
    });
  });

  // A run can end between any two writes. Whichever one it is, the next runs repair it.
  it('ends with the right catalog wherever a run is cut off', () => {
    for (let cutAt = 1; cutAt <= 40; cutAt++) {
      projects.clear();
      start();
      for (let id = 1; id <= 30; id++) project(id);
      untilDone();
      projects.delete(4);
      project(31);

      let writes = 0;
      const { state, entities } = mock.ctx;
      const real = { set: state.set.bind(state), delete: state.delete.bind(state), upsertMany: entities.upsertMany.bind(entities), remove: entities.delete.bind(entities) };
      const count = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
        if (++writes === cutAt) throw new Error('cut off');
        return f(...a);
      };
      Object.assign(state, { set: count(real.set), delete: count(real.delete) });
      Object.assign(entities, { upsertMany: count(real.upsertMany), delete: count(real.remove) });
      let wasCut = false;
      try { sync(); } catch { wasCut = true; }
      Object.assign(state, { set: real.set, delete: real.delete });
      Object.assign(entities, { upsertMany: real.upsertMany, delete: real.remove });

      untilDone();
      const want = [...projects.keys()].map(id => `gitlab-crawler:${id}`).sort();
      expect(names(), `cut at write ${cutAt}`).toEqual(want);
      if (!wasCut) { expect(cutAt).toBeGreaterThan(8); return; }
    }
    throw new Error('the run has more writes than this test cuts');
  });

  it.each([
    [{ gitlab_url: '', group_id: '7' }, 'gitlab_url'],
    [{ gitlab_url: 'http://gitlab.corp.internal', group_id: '7' }, 'https://'],
    [{ gitlab_url: URL, group_id: 'platform/backend' }, 'number'],
  ])('says what is wrong with the settings %j', (config, says) => {
    mock = createMockCtx({ manifest, config, secrets: { gitlab_token: 'a-token' } });
    (globalThis as { ctx?: AddonContext }).ctx = mock.ctx;
    expect(sync()).toMatchObject({ success: false, message: expect.stringContaining(says) });
    expect(mock.httpRequests).toEqual([]);
  });
});

describe('handleWebhook', () => {
  const send = (project: unknown, event = 'project.changed') => handleWebhook({ event, headers: {}, body: JSON.stringify({ project }) });

  it('reads one project again', () => {
    project(1);
    untilDone();
    project(1, { description: 'New text' });
    expect(send(1)).toEqual({ status: 200, body: { project: 1, result: 'updated' } });
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity?.description).toBe('New text');
  });

  it('removes one that is gone, and the next crawl still ends well', () => {
    project(1);
    project(2);
    untilDone();
    projects.delete(1);
    expect(send(1).body).toMatchObject({ result: 'removed' });
    expect(names()).toEqual(['gitlab-crawler:2']);
    expect(last(untilDone()).success).toBe(true);
  });

  it('removes one that waits for its deletion', () => {
    project(1);
    untilDone();
    project(1, { marked_for_deletion_on: '2026-12-28' });
    expect(send(1).body).toMatchObject({ result: 'removed' });
    expect(names()).toEqual([]);
  });

  it('writes nothing for a project outside the group, or one the crawl has not met', () => {
    project(1);
    untilDone();
    project(8, { namespace: { full_path: 'platform-secrets' } });
    project(9);
    expect(send(8).status).toBe(404);
    expect(send(9).status).toBe(202);
    expect(names()).toEqual(['gitlab-crawler:1']);
  });

  it.each([['1'], [1.5], [0], [null], [undefined]])('refuses the project %j', bad => {
    expect(send(bad).status).toBe(400);
    expect(mock.httpRequests).toEqual([]);
  });

  it('refuses another event', () => expect(send(1, 'push').status).toBe(400));
});

describe('entities', () => {
  it.each([
    [['Dockerfile', 'go.mod'], { type: 'service', language: 'go' }],
    [['go.mod'], { type: 'library', language: 'go' }],
    [['mkdocs.yml'], { type: 'website' }],
    [['README.md'], { type: 'component' }],
    [[], { type: 'component' }],
  ])('%j is %j', (names, want) => expect(kindOf(names)).toEqual(want));

  it('cuts text to its bytes and never through a character', () => {
    for (const text of ['a'.repeat(5000), 'ö'.repeat(5000), '漢'.repeat(5000), '🦊'.repeat(5000), 'a' + '🦊'.repeat(5000)]) {
      const got = cut(text, 4096);
      // encodeURIComponent throws on half a character.
      expect(encodeURIComponent(got).replace(/%../g, '.').length).toBeLessThanOrEqual(4096);
      expect(text.startsWith(got)).toBe(true);
    }
    expect(cut('short', 4096)).toBe('short');
    expect(cut('a'.repeat(300), 255)).toHaveLength(255);
    expect(cut('ö'.repeat(300), 255)).toHaveLength(127);
  });
});
