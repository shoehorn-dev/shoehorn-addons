import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, type AddonContext, type SyncResult } from '@shoehorn-dev/addon-sdk/backend';
import { createMockCtx, type MockCtxResult } from '@shoehorn-dev/addon-sdk/testing';
import manifest from '../manifest.json';
import { cut, kindOf } from './entity.js';
import { handleRoute, handleWebhook, sync } from './index.js';
import { known } from './memory.js';

// The addon only writes, and the mock keeps ctx.entities.list from a test as it does from the addon.
// So these tests may read, and one below runs on the manifest as it is.
const readable = { ...manifest, addon: { ...manifest.addon, permissions: { ...manifest.addon.permissions, shoehorn: [...manifest.addon.permissions.shoehorn, 'entities:read'] } } };

const URL = 'https://gitlab.corp.internal';
let mock: MockCtxResult;

/** A GitLab with these projects, changed by a test as it goes. */
let projects: Map<number, Record<string, unknown>>;
let files: Map<number, string[]>;
let readmes: Map<number, unknown>;
/** Answers a test puts in front of GitLab's own, by the text the path has. */
let faults: Array<{ has: string; status: number }>;

function project(id: number, more: Record<string, unknown> = {}): void {
  if (!files.has(id)) files.set(id, []);
  const path = `platform/p${id}`;
  projects.set(id, {
    id, name: `p${id}`, path_with_namespace: path, description: null, web_url: `${URL}/${path}`,
    archived: false, visibility: 'internal', topics: [], namespace: { full_path: 'platform' }, ...more,
  });
}

/** GitLab's GraphQL: the file lists of many projects. One it fails on fails them all. */
function fileLists(ids: string[]): { status: number; body: unknown; headers: Record<string, string> } {
  const nodes = [];
  for (const id of ids) {
    const number = Number(id.split('/').pop());
    const fault = faults.find(f => `/projects/${number}/repository/tree`.includes(f.has));
    if (fault && fault.status !== 403 && fault.status !== 404) return { status: fault.status, body: { message: 'no' }, headers: {} };
    const blobs = { nodes: (files.get(number) ?? []).map(name => ({ name })) };
    const readme = { nodes: readmes.has(number) ? [{ name: 'README.md', rawTextBlob: readmes.get(number) }] : [] };
    nodes.push({ id, repository: fault ? null : { empty: false, tree: { trees: { nodes: [{ name: 'src' }] }, blobs }, blobs: readme } });
  }
  return { status: 200, body: { data: { projects: { nodes } } }, headers: {} };
}

function answer(url: string): { status: number; body: unknown; headers: Record<string, string> } {
  if (url.endsWith('/api/graphql')) return faults.find(f => f.has === 'graphql') ? { status: faults.find(f => f.has === 'graphql')!.status, body: {}, headers: {} } : fileLists(lastIds);
  const fault = faults.find(f => url.includes(f.has));
  if (fault) return { status: fault.status, body: { message: 'no' }, headers: {} };
  const ok = (body: unknown) => ({ status: 200, body, headers: {} });
  const missing = { status: 404, body: { message: '404 Not Found' }, headers: {} };
  const tree = /\/projects\/(\d+)\/repository\/tree/.exec(url);
  if (tree) {
    const names = files.get(Number(tree[1]));
    return names === undefined ? missing : ok([...names, ...(readmes.has(Number(tree[1])) ? ['README.md'] : [])].map(name => ({ name })));
  }
  const readme = /\/projects\/(\d+)\/repository\/files\/README\.md\/raw\?ref=HEAD$/.exec(url);
  if (readme) return readmes.has(Number(readme[1])) ? ok(readmes.get(Number(readme[1]))) : missing;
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
    const sent = (options as { body?: string } | undefined)?.body;
    lastIds = sent === undefined ? [] : (JSON.parse(sent) as { variables: { ids: string[] } }).variables.ids;
    tick?.();
    return real(method, url, options);
  }) as AddonContext['http']['request'];
  (globalThis as { ctx?: AddonContext }).ctx = mock.ctx;
}
let lastUrl = '';
let lastIds: string[] = [];
let tick: (() => void) | undefined;

const docs = () => mock.storedDocs().map(d => d.id).sort((a, b) => Number(a) - Number(b));
const names = (): string[] => mock.ctx.entities.list({ limit: 100 }).entities.map(e => e.serviceId).sort();
const lastLog = () => mock.logs[mock.logs.length - 1];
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
  readmes = new Map();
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
      expect(r.url.startsWith(`${URL}/api/v4/`) || r.url === `${URL}/api/graphql`).toBe(true);
      expect(r.url).not.toContain('a-token');
    }
    expect(JSON.stringify(mock.logs)).not.toContain('a-token');
    expect(mock.httpRequests.every(r => r.sent.headers['private-token'] === 'a-token')).toBe(true);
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
    // 70 projects are three pages of two requests, and an empty one: 9 s each is more than a run has.
    if (ms === 9000) expect(runs.length).toBeGreaterThan(1);
    else expect(runs).toHaveLength(1);
    expect(mock.ctx.entities.list({ limit: 1 }).total).toBe(70);
    expect(handleRoute({ method: 'GET', path: '/progress', query: {}, headers: {} }).body).toMatchObject({ crawling: false, lastCrawl: { projects: 70, removed: 0 } });
  });

  it('asks for the files of a page in one request', () => {
    for (let id = 1; id <= 60; id++) project(id);
    files.set(31, ['Dockerfile', 'go.mod']);
    untilDone();
    expect(mock.httpRequests.filter(r => r.url.endsWith('/api/graphql'))).toHaveLength(3);
    expect(mock.httpRequests.filter(r => r.url.includes('/tree'))).toHaveLength(0);
    expect(mock.ctx.entities.get('gitlab-crawler:31').entity).toMatchObject({ type: 'service', tags: expect.arrayContaining(['go']) });
  });

  // One bad repository fails the request for its page. Only that page is read one by one.
  it('reads a page one by one when the request for all of it fails', () => {
    for (let id = 1; id <= 60; id++) project(id);
    files.set(3, ['Dockerfile']);
    faults = [{ has: '/projects/30/repository', status: 500 }];
    expect(last(untilDone())).toMatchObject({ success: true, message: 'Crawled 60 projects, removed 0, skipped 1' });
    expect(mock.httpRequests.filter(r => r.url.endsWith('/api/graphql'))).toHaveLength(3);
    expect(mock.httpRequests.filter(r => r.url.includes('/tree'))).toHaveLength(25);
    expect(mock.ctx.entities.get('gitlab-crawler:3').entity?.type).toBe('service');
  });

  it.each([403, 404, 500])('works with a GitLab whose GraphQL answers %i', status => {
    for (let id = 1; id <= 3; id++) project(id);
    files.set(2, ['Dockerfile']);
    faults = [{ has: 'graphql', status }];
    expect(last(untilDone()).message).toBe('Crawled 3 projects, removed 0, skipped 0');
    expect(mock.ctx.entities.get('gitlab-crawler:2').entity?.type).toBe('service');
  });

  it.each([401, 429])('stops when the request for a page answers %i', status => {
    project(1);
    faults = [{ has: 'graphql', status }];
    expect(sync().success).toBe(false);
    expect(mock.httpRequests.filter(r => r.url.includes('/tree'))).toHaveLength(0);
  });

  // A repository that hangs GitLab takes all the time of a request. The next run mustn't start with the same one.
  it('gets past a page whose request never ends', () => {
    for (let id = 1; id <= 30; id++) project(id);
    const { http } = mock.ctx;
    const real = http.request;
    let hung = 0;
    http.request = ((method: string, url: string, options: { body?: string; timeout: number }) => {
      const asked = url.endsWith('/api/graphql') ? options.body! : url;
      if (/Project\/7"|projects\/7\/repository/.test(asked)) {
        hung += 1;
        vi.advanceTimersByTime(options.timeout * 1000);
        throw Object.assign(new Error('request timed out'), { code: 'UPSTREAM' });
      }
      vi.advanceTimersByTime(500);
      return real(method as 'GET', url, options as never);
    }) as AddonContext['http']['request'];
    expect(last(untilDone(8)).message).toBe('Crawled 30 projects, removed 0, skipped 1');
    expect(hung).toBeLessThanOrEqual(4);
  });

  it.each([
    ['an error next to the data', { errors: [{ message: 'timeout' }], data: { projects: { nodes: [] } } }],
    ['no data', {}],
    ['a project left out', { data: { projects: { nodes: [] } } }],
    ['no tree in a repository that has files', { data: { projects: { nodes: [{ id: 'gid://gitlab/Project/1', repository: { empty: false, tree: null } }] } } }],
  ])('asks for the project itself when the answer has %s', (_name, body) => {
    project(1);
    files.set(1, ['Dockerfile']);
    const { http } = mock.ctx;
    const real = http.request;
    http.request = ((method: string, url: string, options: never) => (url.endsWith('/api/graphql') ? { status: 200, headers: {}, body } : real(method as 'GET', url, options))) as AddonContext['http']['request'];
    untilDone();
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity?.type).toBe('service');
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

  // A tree that can't be read says nothing about a project the catalog has (P-ERR-2).
  it.each([500, 503])('keeps what the catalog has when GitLab answers %i for a repository', status => {
    project(1);
    files.set(1, ['Dockerfile', 'go.mod']);
    untilDone();
    project(2);
    faults = [{ has: '/projects/1/repository', status }];
    expect(last(untilDone()).success).toBe(true);
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity).toMatchObject({ type: 'service', tags: expect.arrayContaining(['go']) });
    expect(names()).toEqual(['gitlab-crawler:1', 'gitlab-crawler:2']);
  });

  it.each([[503, 1], [500, 3]])('stops when GitLab answers %i for every repository, after %i of them', (status, asked) => {
    for (let id = 1; id <= 20; id++) project(id);
    files.set(5, ['Dockerfile']);
    untilDone();
    const before = mock.httpRequests.length;
    faults = [{ has: '/repository/tree', status }];

    expect(sync()).toMatchObject({ success: false, itemsSynced: 0, message: expect.stringContaining(`GitLab answered ${status}`) });
    expect(mock.httpRequests.slice(before).filter(r => r.url.includes('/tree'))).toHaveLength(asked);

    faults = [];
    untilDone();
    expect(mock.ctx.entities.get('gitlab-crawler:5').entity?.type).toBe('service');
    expect(names()).toHaveLength(20);
  });

  // The same project first in every run would be the end of every crawl (P-ERR-3).
  it('goes on without a repository that stopped the run before', () => {
    for (let id = 1; id <= 4; id++) project(id);
    faults = [{ has: '/projects/2/repository', status: 504 }];

    expect(sync()).toMatchObject({ success: false, message: expect.stringContaining('1 projects so far') });
    expect(sync()).toMatchObject({ success: true, message: 'Crawled 4 projects, removed 0, skipped 1' });
    expect(names()).toHaveLength(4);
  });

  it('does the same for one that never answers in time', () => {
    for (let id = 1; id <= 3; id++) project(id);
    const { http } = mock.ctx;
    const real = http.request;
    http.request = ((method: string, url: string, options?: never) => {
      const { body } = (options ?? {}) as { body?: string };
      if (url.includes('/projects/2/repository') || body?.includes('Project/2"')) throw Object.assign(new Error('request timed out'), { code: 'UPSTREAM' });
      return real(method as 'GET', url, options);
    }) as AddonContext['http']['request'];
    expect(sync().success).toBe(false);
    expect(sync()).toMatchObject({ success: true, message: 'Crawled 3 projects, removed 0, skipped 1' });
  });

  // One run has time for some hundred deletes. The next goes on where it stopped (P-CR-3).
  it('removes more than one run has time for', () => {
    for (let id = 1; id <= 300; id++) project(id);
    untilDone();
    for (let id = 2; id <= 300; id++) projects.delete(id);
    const remove = mock.ctx.entities.delete.bind(mock.ctx.entities);
    mock.ctx.entities.delete = id => { vi.advanceTimersByTime(200); return remove(id); };

    const begun = Date.now();
    const runs = [sync()];
    expect(Date.now() - begun).toBeLessThan(LIMITS.syncSeconds * 1000 - 5000);
    runs.push(...untilDone());
    expect(runs.length).toBeGreaterThan(2);
    expect(runs[0]).toMatchObject({ success: true, message: expect.stringMatching(/removed \d+ so far/) });
    expect(last(runs).message).toBe('Crawled 1 projects, removed 299, skipped 0');
    expect(names()).toEqual(['gitlab-crawler:1']);
  });

  // Over 5,000 ids the lists take more than one value (P-QA-4).
  it('remembers more projects than one value holds', () => {
    const ids = Array.from({ length: 5001 }, (_, i) => i + 1);
    known.write(new Set(ids));
    expect(mock.ctx.state.get('known:parts')).toBe(2);
    expect([...known.read()]).toEqual(ids);
    known.write(new Set([7]));
    expect([...known.read()]).toEqual([7]);
    expect(mock.ctx.state.get('known:1')).toBeNull();
  });

  it('starts over when the group changes in the middle of a crawl', () => {
    for (let id = 1; id <= 40; id++) project(id);
    faults = [{ has: 'id_after=25', status: 500 }];
    expect(sync().success).toBe(false);
    faults = [];
    const state = mock.ctx.state.get<{ source: string }>('crawl')!;
    mock.ctx.state.set('crawl', { ...state, source: `${URL}#8` });
    expect(sync()).toMatchObject({ success: true, message: 'Crawled 40 projects, removed 0, skipped 0' });
  });

  it('does not move past a project Shoehorn failed to store', () => {
    project(1);
    const { entities } = mock.ctx;
    const real = entities.upsertMany;
    entities.upsertMany = () => ({ created: 0, updated: 0, unchanged: 0, failed: [{ index: 0, serviceId: 'gitlab-crawler:1', code: 'INTERNAL', error: 'no' }] }) as never;
    expect(() => sync()).toThrow("Shoehorn didn't store gitlab-crawler:1");
    entities.upsertMany = real;
    expect(untilDone()[0]).toMatchObject({ success: true, itemsSynced: 1 });
  });

  // A token whose role drops still lists the projects. Read as empty, every entity lost its type and language.
  it.each([403, 404])('keeps what the catalog has when the token may not read the files any more (%i)', status => {
    for (const id of [1, 2]) {
      project(id);
      files.set(id, ['Dockerfile', 'go.mod']);
    }
    untilDone();
    project(3);
    faults = [{ has: '/repository/tree', status }];
    expect(last(untilDone())).toMatchObject({ success: true, message: 'Crawled 3 projects, removed 0, skipped 3' });
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity).toMatchObject({ type: 'service' });
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity?.tags).toContain('go');
    expect(mock.ctx.entities.get('gitlab-crawler:3').entity).toMatchObject({ type: 'component' });
    const skipped = handleRoute({ method: 'GET', path: '/skipped' } as never).body as { skipped: Array<{ reason: string }> };
    expect(skipped.skipped[0]!.reason).toBe("GitLab doesn't let the token read the files");

    expect(handleWebhook({ event: 'project.changed', body: '{"project": 1}' } as never)).toMatchObject({ status: 502 });
    expect(mock.ctx.entities.get('gitlab-crawler:1').entity).toMatchObject({ type: 'service' });
  });

  it.each([{ empty_repo: true }, { repository_access_level: 'disabled' }])('asks for no files of a project with %j', more => {
    project(1, more);
    faults = [{ has: '/repository/tree', status: 404 }];
    expect(last(untilDone()).message).toBe('Crawled 1 projects, removed 0, skipped 0');
    expect(names()).toEqual(['gitlab-crawler:1']);
  });

  it('goes on with a crawl that an older version of this addon started', () => {
    project(1);
    const { removed: _new, ...older } = { source: `${URL}#7`, startedAt: '2026-12-28T11:55:00Z', after: 0, seen: 0, skipped: [], removing: false, removed: 0 };
    mock.ctx.state.set('crawl', older);
    expect(last(untilDone()).message).toBe('Crawled 1 projects, removed 0, skipped 0');
  });

  it('keeps 100 of the skipped', () => {
    for (let id = 1; id <= 130; id++) project(id);
    const real = mock.ctx.entities.upsertMany.bind(mock.ctx.entities);
    mock.ctx.entities.upsertMany = batch => ({ ...real([]), failed: batch.map((e, index) => ({ index, serviceId: e.serviceId, code: 'VALIDATION', error: 'no' })) });
    expect(last(untilDone()).message).toBe('Crawled 130 projects, removed 0, skipped 100');
  });

  it('says in the log how each run ended', () => {
    project(1);
    sync();
    expect(lastLog()).toMatchObject({ level: 'info', message: 'sync ended' });
    faults = [{ has: '/groups/7/projects', status: 401 }];
    sync();
    expect(lastLog()).toMatchObject({ level: 'error', message: 'sync ended' });
    expect(JSON.stringify(lastLog())).toContain('GitLab refused the token');
  });

  // A run can end between any two writes. Whichever one it is, the next runs repair it.
  it('ends with the right catalog wherever a run is cut off', () => {
    for (let cutAt = 1; cutAt <= 40; cutAt++) {
      projects.clear();
      start();
      for (let id = 1; id <= 30; id++) { project(id); readmes.set(id, `README ${id}`); }
      untilDone();
      projects.delete(4);
      readmes.delete(5);
      project(31);
      readmes.set(31, 'README 31');

      let writes = 0;
      const { state, entities, docs: pages } = mock.ctx;
      const real = {
        set: state.set.bind(state), delete: state.delete.bind(state), upsertMany: entities.upsertMany.bind(entities), remove: entities.delete.bind(entities),
        writePages: pages.upsertMany.bind(pages), removePage: pages.delete.bind(pages),
      };
      const count = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
        if (++writes === cutAt) throw new Error('cut off');
        return f(...a);
      };
      Object.assign(state, { set: count(real.set), delete: count(real.delete) });
      Object.assign(entities, { upsertMany: count(real.upsertMany), delete: count(real.remove) });
      Object.assign(pages, { upsertMany: count(real.writePages), delete: count(real.removePage) });
      let wasCut = false;
      try { sync(); } catch { wasCut = true; }
      Object.assign(state, { set: real.set, delete: real.delete });
      Object.assign(entities, { upsertMany: real.upsertMany, delete: real.remove });
      Object.assign(pages, { upsertMany: real.writePages, delete: real.removePage });

      untilDone();
      expect(docs(), `cut at write ${cutAt}`).toEqual([...projects.keys()].filter(id => id !== 5).sort((a, b) => a - b).map(String));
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

describe('READMEs', () => {
  const graphqlOff = { has: 'graphql', status: 500 };

  it.each([[[]], [[graphqlOff]]])('puts each README in search, next to its project (faults %j)', broken => {
    project(1);
    project(2);
    project(3);
    readmes.set(1, '# Payments\n\nTakes card payments.');
    readmes.set(3, '  \n');
    faults = broken;
    expect(last(untilDone()).message).toBe('Crawled 3 projects, removed 0, skipped 0');
    expect(mock.storedDocs()).toEqual([expect.objectContaining({
      id: '1', title: 'platform/p1 README', body: '# Payments\n\nTakes card payments.', url: `${URL}/platform/p1/-/blob/HEAD/README.md`,
      category: 'readme', entities: ['gitlab-crawler:1'],
    })]);
  });

  it('keeps the text of a README that is valid JSON', () => {
    project(1);
    readmes.set(1, 42);
    faults = [graphqlOff];
    untilDone();
    expect(mock.storedDocs()[0]!.body).toBe('42');
  });

  it('follows a change, and deletes what is gone', () => {
    for (let id = 1; id <= 60; id++) { project(id); readmes.set(id, `README ${id}`); }
    untilDone();
    expect(docs()).toHaveLength(60);
    readmes.set(1, 'New text');
    readmes.delete(2);
    readmes.set(3, '');
    projects.delete(4);
    project(5, { marked_for_deletion_on: '2026-12-28' });
    project(6, { repository_access_level: 'disabled' });
    project(7, { empty_repo: true });
    untilDone();
    expect(docs()).toEqual(['1', ...Array.from({ length: 53 }, (_, i) => String(i + 8))]);
    expect(mock.storedDocs().find(d => d.id === '1')!.body).toBe('New text');
  });

  // What GitLab doesn't let us read says nothing about the copy we have.
  it.each([
    ['the files', '/projects/1/repository', 403],
    ['the files', '/projects/1/repository', 500],
    ['the README alone', '/projects/1/repository/files', 500],
    ['the README alone', '/projects/1/repository/files', 403],
    ['the README alone', '/projects/1/repository/files', 400],
  ])('keeps the copy when %s can not be read (%s, %i)', (_what, has, status) => {
    project(1);
    project(2);
    readmes.set(1, 'One');
    readmes.set(2, 'Two');
    untilDone();
    readmes.set(2, 'Two, changed');
    faults = [graphqlOff, { has, status }];
    expect(last(untilDone())).toMatchObject({ success: true, message: 'Crawled 2 projects, removed 0, skipped 1' });
    expect(mock.storedDocs().map(d => d.body).sort()).toEqual(['One', 'Two, changed']);
    if (status !== 403) return;
    expect(handleRoute({ method: 'GET', path: '/skipped' } as never).body).toMatchObject({ skipped: [{ reason: expect.stringContaining("doesn't let the token read the files") }] });
  });

  it.each([401, 429])('stops when the request for a README answers %i, and goes on afterwards', status => {
    project(1);
    readmes.set(1, 'One');
    faults = [graphqlOff, { has: '/repository/files', status }];
    expect(sync().success).toBe(false);
    faults = [];
    untilDone();
    expect(docs()).toEqual(['1']);
  });

  it('says which README Shoehorn refused, and leaves no old copy of it', () => {
    project(1);
    readmes.set(1, 'Short');
    untilDone();
    readmes.set(1, 'a'.repeat(LIMITS.docBodyBytes + 1));
    expect(last(untilDone())).toMatchObject({ success: true, message: 'Crawled 1 projects, removed 0, skipped 1' });
    expect(docs()).toEqual([]);
    expect(names()).toEqual(['gitlab-crawler:1']);
  });

  // ctx.http takes 1 MB. The page's answer is over it as well, so the page is read project by project.
  it.each([1, 2])('goes on past README %i when it is larger than a whole answer', large => {
    for (const id of [1, 2, 3]) { project(id); readmes.set(id, `README ${id}`); }
    untilDone();
    readmes.set(large, 'a'.repeat(LIMITS.httpResponseBytes + 1));
    project(4);
    projects.delete(3);
    const run = last(untilDone());
    expect(run).toMatchObject({ success: true, message: 'Crawled 3 projects, removed 1, skipped 1' });
    expect(names()).toEqual(['gitlab-crawler:1', 'gitlab-crawler:2', 'gitlab-crawler:4']);
    expect(docs()).toEqual([large === 1 ? '2' : '1']);
    expect(mock.logs).toContainEqual(expect.objectContaining({
      message: 'project skipped', fields: expect.objectContaining({ project: large, reason: expect.stringMatching(/^README: .*1048576/) }),
    }));
  });

  // 25 READMEs of the longest kind are over 6 MB, and one call takes 2 MB.
  it('sends long READMEs in more than one call', () => {
    for (let id = 1; id <= 25; id++) { project(id); readmes.set(id, 'ö'.repeat(LIMITS.docBodyBytes / 2)); }
    expect(last(untilDone()).message).toBe('Crawled 25 projects, removed 0, skipped 0');
    expect(docs()).toHaveLength(25);
  });

  // Eight of these are 8 bytes short of the 2 MB a call takes, and what they name counts too.
  it('leaves room for the names in a call that is full', () => {
    for (let id = 1; id <= 9; id++) { project(id); readmes.set(id, '\u597d'.repeat(Math.floor(LIMITS.docBodyBytes / 3))); }
    untilDone();
    expect(docs()).toHaveLength(9);
  });

  it('does not move past a README Shoehorn failed to store', () => {
    project(1);
    readmes.set(1, 'One');
    const real = mock.ctx.docs.upsertMany;
    mock.ctx.docs.upsertMany = () => ({ created: 0, updated: 0, unchanged: 0, failed: [{ index: 0, id: '1', code: 'INTERNAL', error: 'no' }] }) as never;
    expect(() => sync()).toThrow("Shoehorn didn't store the README of platform/p1");
    mock.ctx.docs.upsertMany = real;
    untilDone();
    expect(docs()).toEqual(['1']);
  });

  it('deletes more than one run has time for', () => {
    for (let id = 1; id <= 300; id++) { project(id); readmes.set(id, `README ${id}`); }
    untilDone();
    for (let id = 2; id <= 300; id++) readmes.delete(id);
    const remove = mock.ctx.docs.delete.bind(mock.ctx.docs);
    mock.ctx.docs.delete = id => { vi.advanceTimersByTime(200); return remove(id); };
    const runs = untilDone();
    expect(runs.length).toBeGreaterThan(2);
    expect(runs.every(r => r.success)).toBe(true);
    expect(docs()).toEqual(['1']);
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

  it('reads the README again, and deletes the copy of one that is gone', () => {
    project(1);
    readmes.set(1, 'Old');
    untilDone();
    readmes.set(1, 'New');
    expect(send(1)).toEqual({ status: 200, body: { project: 1, result: 'updated' } });
    expect(mock.storedDocs()[0]!.body).toBe('New');
    expect(send(1).body).toMatchObject({ result: 'unchanged' });
    readmes.delete(1);
    expect(send(1).body).toMatchObject({ result: 'updated' });
    expect(docs()).toEqual([]);

    readmes.set(1, 'Back');
    send(1);
    projects.delete(1);
    expect(send(1).body).toMatchObject({ result: 'removed' });
    expect(docs()).toEqual([]);
  });

  it.each([503, 403])('answers 502 when GitLab gives %i for the README, and keeps the copy', status => {
    project(1);
    readmes.set(1, 'Old');
    untilDone();
    faults = [{ has: '/repository/files', status }];
    expect(send(1).status).toBe(502);
    expect(docs()).toEqual(['1']);
  });

  it.each([LIMITS.docBodyBytes, LIMITS.httpResponseBytes])('answers 422 for a README over %i bytes, and keeps no old copy', most => {
    project(1);
    readmes.set(1, 'Old');
    untilDone();
    readmes.set(1, 'a'.repeat(most + 1));
    expect(send(1)).toMatchObject({ status: 422, body: { error: expect.stringContaining('README') } });
    expect(docs()).toEqual([]);
    expect(lastLog()).toMatchObject({ level: 'warn', message: 'README not copied', fields: { project: 1, reason: expect.stringContaining('README') } });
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

  it.each([
    ['the project', '/projects/1', 500],
    ['its files', '/repository/tree', 503],
    ['the group', '/groups/7?', 401],
  ])('answers 502 and logs it when GitLab fails on %s', (_, has, status) => {
    project(1);
    untilDone();
    faults = [{ has, status }];
    expect(send(1)).toMatchObject({ status: 502 });
    expect(lastLog()).toMatchObject({ level: 'warn', message: 'webhook failed' });
    expect(names()).toEqual(['gitlab-crawler:1']);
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
