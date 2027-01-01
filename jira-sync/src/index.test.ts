import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockCtx, type MockCtxOptions, type MockCtxResult } from '@shoehorn-dev/addon-sdk/testing';
import { ErrorCode, LIMITS, type AddonContext, type AddonEntityInput } from '@shoehorn-dev/addon-sdk/backend';
import { handleRoute, sync } from './index.js';
// The addon's own manifest. The mock takes the slug from it and applies its permissions, so a
// request or an entity write the manifest doesn't allow fails here as it would in Shoehorn. It is
// imported, not read from disk: this file is type-checked like the backend, without Node.
import manifest from '../manifest.json';

const configured = {
  config: {
    jira_base_url: 'https://acme.atlassian.net',
    jira_project: 'PROJ',
    jira_email: 'bot@acme.test',
  },
  secrets: { jira_api_token: 'token-123' },
};

/** What a pass over that project reads: the site and the project, as the addon keeps it in the pass. */
const SOURCE = 'https://acme.atlassian.net PROJ';

let mock: MockCtxResult;

/** What Jira answers when it is asked for the project, and for the account. */
let access = { project: 200, account: 200 };
const isProject = (url: string): boolean => /\/rest\/api\/3\/project\/\w+$/.test(url);
const isAccount = (url: string): boolean => url.endsWith('/rest/api/3/myself');
const accessRequests = (): string[] => mock.httpRequests.map(r => r.url).filter(u => isProject(u) || isAccount(u));

function installCtx(options: Omit<MockCtxOptions, 'manifest'> = configured): MockCtxResult {
  mock = createMockCtx({ manifest, ...options });
  (globalThis as { ctx?: AddonContext }).ctx = mock.ctx;
  for (const status of [200, 401, 403, 404, 429, 503]) {
    mock.mockHttpResponse((_, u) => (isProject(u) && access.project === status) || (isAccount(u) && access.account === status), { status, body: {}, headers: {} });
  }
  return mock;
}

beforeEach(() => {
  access = { project: 200, account: 200 };
  installCtx();
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { ctx?: AddonContext }).ctx;
});

// --- Jira, as the addon sees it ---

type Issue = { key: string; fields: Record<string, unknown> };

const issue = (key: string, fields: Record<string, unknown> = {}): Issue => ({ key, fields: { summary: `Summary of ${key}`, ...fields } });

/** One page of Jira's enhanced search: no total, and a token while there is more. */
function page(issues: Issue[], nextPageToken?: string): { status: number; body: unknown; headers: Record<string, string> } {
  return { status: 200, body: nextPageToken === undefined ? { issues, isLast: true } : { issues, nextPageToken, isLast: false }, headers: {} };
}

const isSearch = (url: string): boolean => url.includes('/rest/api/3/search/jql?');
// These tests are type-checked like the backend, without the DOM and Node, so they read a URL and
// count bytes with what the sandbox has too.
/** A query parameter of a URL, or null when it has none of that name. */
const param = (url: string, name: string): string | null => {
  const found = new RegExp('[?&]' + name + '=([^&#]*)').exec(url);
  return found ? decodeURIComponent(found[1]!.replace(/\+/g, ' ')) : null;
};
/** How many bytes a text is as UTF-8. */
const bytes = (s: string | undefined): number => encodeURIComponent(s ?? '').replace(/%[0-9A-F]{2}/g, 'x').length;
/** The request for the issues the widget shows: the most recently updated ones. */
const isRecent = (url: string): boolean => isSearch(url) && decodeURIComponent(url).includes('ORDER BY updated DESC');
/** A page of the pass over the whole project. */
const isPassPage = (url: string, token?: string): boolean =>
  isSearch(url) &&
  decodeURIComponent(url).includes('ORDER BY key ASC') &&
  (token === undefined ? !url.includes('nextPageToken=') : param(url, 'nextPageToken') === token);

/** Jira with these pages of the project, in order. The recent-issues request gets the first page. */
function jiraHas(...pages: Issue[][]): void {
  mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page(pages[0] ?? []));
  pages.forEach((issues, i) => {
    const token = i === 0 ? undefined : `token-${i}`;
    const next = i === pages.length - 1 ? undefined : `token-${i + 1}`;
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, token), page(issues, next));
  });
}

/** How many issues a search request asks for. */
const sizeOf = (url: string): number => Number(param(url, 'maxResults'));
/** The time, in seconds, a request was given. */
const timeouts = (): Array<number | undefined> => mock.httpRequests.map(r => r.options?.timeout);

const written = (): AddonEntityInput[] =>
  mock.entityOps.filter(op => op.op === 'upsertMany').flatMap(op => op.args as AddonEntityInput[]);
const deleted = (): string[] => mock.entityOps.filter(op => op.op === 'delete').map(op => op.args as string);
const passRequests = (): string[] => mock.httpRequests.map(r => r.url).filter(u => isPassPage(u) || u.includes('nextPageToken='));

describe('sync: one pass', () => {
  it('writes one entity for each issue, in one batch a page', () => {
    jiraHas([issue('PROJ-101'), issue('PROJ-102')]);

    const result = sync();

    expect(result.success).toBe(true);
    expect(result.itemsSynced).toBe(2);
    expect(result.errors).toBeUndefined();
    expect(mock.entityOps.filter(op => op.op === 'upsertMany')).toHaveLength(1);
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:proj-101', 'jira-sync:proj-102']);
    expect(written()[0]).toMatchObject({
      name: 'PROJ-101: Summary of PROJ-101',
      type: 'component',
      links: [{ name: 'Jira', url: 'https://acme.atlassian.net/browse/PROJ-101', icon: 'Jira' }],
    });
  });

  it('asks for the project in a stable order, a batch at a time, with the fields it uses', () => {
    jiraHas([]);

    sync();

    const url = passRequests()[0]!;
    expect(decodeURIComponent(url)).toContain('jql=project=PROJ ORDER BY key ASC');
    expect(url).toContain(`maxResults=${LIMITS.entityBatch}`);
    expect(url).toContain('fields=summary,status,issuetype,priority,assignee,updated,description');
  });

  it('leaves the API token to Shoehorn, which sends it to Jira and nowhere else', () => {
    jiraHas([]);

    sync();

    expect(mock.httpRequests[0]!.options?.secretHeaders).toEqual({ Authorization: { secret: 'jira_api_token', username: 'bot@acme.test' } });
    expect(mock.httpRequests[0]!.options?.headers).toEqual({ Accept: 'application/json' });
    expect(() => mock.ctx.secrets.get('jira_api_token')).toThrow();
  });

  it('follows the page tokens to the last page', () => {
    jiraHas([issue('PROJ-1'), issue('PROJ-2')], [issue('PROJ-3')], [issue('PROJ-4')]);

    const result = sync();

    expect(result.success).toBe(true);
    expect(result.itemsSynced).toBe(4);
    expect(passRequests()).toHaveLength(3);
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:proj-1', 'jira-sync:proj-2', 'jira-sync:proj-3', 'jira-sync:proj-4']);
    expect(result.message).toBe('Synced 4 issues.');
  });

  it('treats a page with no token as the last, whatever isLast says', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), { status: 200, body: { issues: [issue('PROJ-1')] }, headers: {} });

    expect(sync()).toMatchObject({ success: true, itemsSynced: 1, message: 'Synced 1 issue.' });
    expect(passRequests()).toHaveLength(1);
  });

  it('stops at the page Jira calls the last, even with a token on it', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), {
      status: 200, body: { issues: [issue('PROJ-1')], isLast: true, nextPageToken: 'left-over' }, headers: {},
    });

    expect(sync()).toMatchObject({ success: true, itemsSynced: 1, message: 'Synced 1 issue.' });
    expect(passRequests()).toHaveLength(1);
  });

  it('treats an empty token as none', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), {
      status: 200, body: { issues: [issue('PROJ-1')], nextPageToken: '' }, headers: {},
    });

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue.' });
    expect(passRequests()).toHaveLength(1);
  });

  it('leaves nothing in state once the pass is done, but the issues the widget shows', () => {
    jiraHas([issue('PROJ-1')]);

    sync();

    expect(mock.ctx.state.get('pass')).toBeNull();
    expect(mock.ctx.state.get('seen:0')).toBeNull();
    expect(mock.ctx.state.get('recent')).not.toBeNull();
  });
});

describe('sync: a pass that takes more than one run', () => {
  // Jira takes its time: each page of the pass costs 11 seconds of the run's 30.
  function slowJira(...pages: Issue[][]): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page(pages[0] ?? []));
    pages.forEach((issues, i) => {
      const token = i === 0 ? undefined : `token-${i}`;
      const next = i === pages.length - 1 ? undefined : `token-${i + 1}`;
      mock.mockHttpResponse((m, u) => {
        const mine = m === 'GET' && isPassPage(u, token);
        if (mine) vi.advanceTimersByTime(11_000);
        return mine;
      }, page(issues, next));
    });
  }

  it('stops with time to spare, says so, and goes on from there in the next run', () => {
    slowJira([issue('PROJ-1')], [issue('PROJ-2')], [issue('PROJ-3')]);

    const first = sync();

    // Two thirds of LIMITS.syncSeconds: after two pages of 11 seconds there is no time for a third.
    expect(first).toMatchObject({ success: true, itemsSynced: 2 });
    expect(first.message).toBe('Synced 2 issues so far. The pass goes on in the next run.');
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'fetch', token: 'token-2', synced: 2 });
    expect(deleted()).toEqual([]);

    const second = sync();

    expect(second).toMatchObject({ success: true, itemsSynced: 1, message: 'Synced 3 issues.' });
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:proj-1', 'jira-sync:proj-2', 'jira-sync:proj-3']);
    expect(passRequests().filter(u => !u.includes('nextPageToken='))).toHaveLength(1);
    expect(mock.ctx.state.get('pass')).toBeNull();
  });

  it("doesn't delete anything before the last page has been read", () => {
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-9', name: 'PROJ-9: gone', type: 'component' }] });
    slowJira([issue('PROJ-1')], [issue('PROJ-2')], [issue('PROJ-3')]);

    sync();
    expect(deleted()).toEqual([]);

    sync();
    expect(deleted()).toEqual(['jira-sync:proj-9']);
  });

  it('starts the pass over when Jira refuses the saved page token', () => {
    installCtx({ ...configured, state: { pass: { phase: 'fetch', token: 'expired', size: 100, source: SOURCE, chunks: 1, synced: 100 }, 'seen:0': ['proj-1'] } });
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, 'expired'), { status: 400, body: { errorMessages: ['Invalid nextPageToken'] }, headers: {} });

    const result = sync();

    expect(result.success).toBe(false);
    expect(result.message).toBe('Jira refused the saved page position. The next run starts the pass over.');
    expect(mock.ctx.state.get('pass')).toBeNull();
    expect(mock.ctx.state.get('seen:0')).toBeNull();
    expect(deleted()).toEqual([]);
  });

  it('saves its place and stops when it is out of calls', () => {
    jiraHas([issue('PROJ-1')], [issue('PROJ-2')]);
    const upsertMany = mock.ctx.entities.upsertMany;
    let calls = 0;
    mock.ctx.entities.upsertMany = (entities) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('rate limit reached: 1200 entity calls a minute'), { code: ErrorCode.RATE_LIMITED });
      return upsertMany(entities);
    };

    const result = sync();

    expect(result).toMatchObject({ success: true, itemsSynced: 1 });
    expect(result.message).toBe('Synced 1 issue so far. The pass goes on in the next run.');
    // The page that couldn't be written is read again: its token is the one saved.
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'fetch', token: 'token-1', synced: 1 });
  });
});

describe('sync: what Jira sends that is no issue', () => {
  it('leaves out an issue without a key, says so, and writes the others', () => {
    const keyless = { fields: { summary: 'No key on this one' } } as unknown as Issue;
    const emptyKey = { key: '', fields: { summary: 'An empty key' } } as Issue;
    jiraHas([issue('PROJ-1'), keyless, emptyKey, issue('PROJ-2')]);

    const result = sync();

    expect(result).toMatchObject({ success: true, itemsSynced: 2, message: 'Synced 2 issues.' });
    expect(result.errors).toEqual(['An issue without a key was left out.', 'An issue without a key was left out.']);
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:proj-1', 'jira-sync:proj-2']);
  });
});

describe('sync: cleaning up', () => {
  it('deletes its own entities whose issue is gone from Jira, and nobody else\'s', () => {
    installCtx({
      ...configured,
      entities: [
        { serviceId: 'jira-sync:proj-1', name: 'PROJ-1: still there', type: 'component' },
        { serviceId: 'jira-sync:proj-7', name: 'PROJ-7: deleted in Jira', type: 'component' },
        { serviceId: 'jira-sync:proj-8', name: 'PROJ-8: moved away', type: 'component' },
        { serviceId: 'payments-api', name: 'Payments API', type: 'component' },
        { serviceId: 'other-addon:proj-7', name: 'Another addon\'s', type: 'component' },
      ],
    });
    jiraHas([issue('PROJ-1'), issue('PROJ-2')]);

    const result = sync();

    expect(deleted().sort()).toEqual(['jira-sync:proj-7', 'jira-sync:proj-8']);
    expect(result).toMatchObject({ success: true, itemsSynced: 2 });
    expect(result.message).toBe('Synced 2 issues and removed 2 that are no longer in Jira.');
  });

  it('finds its own entities in a large catalog', () => {
    const others = Array.from({ length: LIMITS.entityListMax + 20 }, (_, i) => ({
      serviceId: `svc-${String(i).padStart(4, '0')}`, name: `A service ${String(i).padStart(4, '0')}`, type: 'component' as const,
    }));
    installCtx({ ...configured, entities: [...others, { serviceId: 'jira-sync:proj-9', name: 'PROJ-9: gone', type: 'component' }] });
    jiraHas([issue('PROJ-1')]);

    sync();

    expect(deleted()).toEqual(['jira-sync:proj-9']);
    expect(mock.entityOps.filter(op => op.op === 'list'), 'the rest of the catalog is never read').toEqual([]);
  });

  it('remembers every issue of a long pass, in more than one state key', () => {
    const first = Array.from({ length: LIMITS.entityBatch }, (_, i) => issue(`PROJ-${i + 1}`));
    const many = Array.from({ length: 21 }, (_, p) => (p === 0 ? first : Array.from({ length: LIMITS.entityBatch }, (_, i) => issue(`PROJ-${p * LIMITS.entityBatch + i + 1}`))));
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: from an earlier pass', type: 'component' }] });
    jiraHas(...many);

    const result = sync();

    // 2,100 issues: more than one chunk of seen keys, and the first one is still known at the end.
    expect(result).toMatchObject({ success: true, itemsSynced: 2100, message: 'Synced 2100 issues.' });
    expect(deleted()).toEqual([]);
    expect(mock.stateOps.some(op => op.op === 'set' && op.key === 'seen:1')).toBe(true);
    expect(mock.ctx.state.get('seen:1')).toBeNull();
    // A key that is full is left as it is and the next one starts empty: 2,000 keys and then 100.
    // A second key that also held the first one's would outgrow what a state value may hold.
    const sizes = (key: string): number[] =>
      mock.stateOps.filter(op => op.op === 'set' && op.key === key).map(op => (op.value as string[]).length);
    expect(Math.max(...sizes('seen:0'))).toBe(2000);
    expect(sizes('seen:1')).toEqual([100]);
    expect(mock.stateOps.some(op => op.op === 'set' && op.key === 'seen:2')).toBe(false);
  });

  it("doesn't mind an entity that someone else deleted first", () => {
    installCtx({ ...configured, entities: [
      { serviceId: 'jira-sync:proj-7', name: 'PROJ-7: gone', type: 'component' },
      { serviceId: 'jira-sync:proj-8', name: 'PROJ-8: gone too', type: 'component' },
    ] });
    jiraHas([issue('PROJ-1')]);
    const remove = mock.ctx.entities.delete;
    mock.ctx.entities.delete = (id) => {
      if (id === 'jira-sync:proj-7') throw Object.assign(new Error('delete entity failed: entity not found'), { code: ErrorCode.NOT_FOUND });
      return remove(id);
    };

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 2 that are no longer in Jira.' });
    expect(deleted()).toEqual(['jira-sync:proj-8']);
  });

  // --- More entities than one run gets through ---

  /** A pass that has read 450 issues, all in the catalog, with five entities among them whose issues are gone. */
  function largeProject(): Omit<MockCtxOptions, 'manifest'> {
    const keys = Array.from({ length: 450 }, (_, i) => `proj-${1000 + i}`);
    const gone = [1050, 1150, 1250, 1350, 1449].map(n => `proj-${n}-gone`);
    return {
      ...configured,
      entities: [...keys, ...gone].map(key => ({ serviceId: `jira-sync:${key}`, name: key, type: 'component' as const })),
      state: { pass: { phase: 'clean', size: 100, source: SOURCE, chunks: 1, synced: 450 }, 'seen:0': keys },
    };
  }
  /** Makes every listing take this long. */
  function listingTakes(ms: number): void {
    const listMine = mock.ctx.entities.listMine.bind(mock.ctx.entities);
    mock.ctx.entities.listMine = asked => {
      const answer = listMine(asked);
      vi.advanceTimersByTime(ms);
      return answer;
    };
  }
  const listedAfter = (): Array<string | undefined> =>
    mock.entityOps.filter(op => op.op === 'listMine').map(op => (op.args as { after?: string }).after?.replace('jira-sync:', ''));

  it('goes on with the cleaning where the last run stopped', () => {
    installCtx(largeProject());
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    jiraHas([issue('PROJ-1000')]);
    listingTakes(8_000); // a run lists three pages before its time for new work is up

    const first = sync();

    expect(first).toMatchObject({ success: true, itemsSynced: 0 });
    expect(first.message).toBe('Synced 450 issues. Removing the issues that are gone from Jira goes on in the next run.');
    // The third page was listed when the time ran out: the run stops at the first entity on it that has to go.
    expect(listedAfter()).toEqual([undefined, 'proj-1098', 'proj-1197']);
    expect(deleted()).toEqual(['jira-sync:proj-1050-gone', 'jira-sync:proj-1150-gone']);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-1250', removed: 2 });

    vi.setSystemTime(new Date('2026-12-26T10:05:00Z'));
    const second = sync();

    expect(listedAfter().slice(3)).toEqual(['proj-1250', 'proj-1349', 'proj-1448']);
    expect(deleted().slice(2)).toEqual(['jira-sync:proj-1250-gone', 'jira-sync:proj-1350-gone']);
    expect(second.message).toBe('Synced 450 issues. Removing the issues that are gone from Jira goes on in the next run.');
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-1449', removed: 4 });

    vi.setSystemTime(new Date('2026-12-26T10:10:00Z'));
    const third = sync();

    expect(listedAfter().slice(6)).toEqual(['proj-1449']);
    expect(deleted().slice(4)).toEqual(['jira-sync:proj-1449-gone']);
    expect(third).toMatchObject({ success: true, itemsSynced: 0, message: 'Synced 450 issues and removed 5 that are no longer in Jira.' });
    expect(mock.ctx.state.get('pass')).toBeNull();
    expect(passRequests(), 'the cleaning asks Jira for nothing').toHaveLength(0);

    // The pass is over: the next run reads Jira again.
    vi.setSystemTime(new Date('2026-12-26T10:15:00Z'));
    sync();
    expect(passRequests()).toHaveLength(1);
  });

  it('keeps its place when the time runs out in the middle of a page', () => {
    installCtx({ ...configured, entities: [
      { serviceId: 'jira-sync:proj-7', name: 'PROJ-7: gone', type: 'component' },
      { serviceId: 'jira-sync:proj-8', name: 'PROJ-8: gone', type: 'component' },
      { serviceId: 'jira-sync:proj-9', name: 'PROJ-9: gone', type: 'component' },
      { serviceId: 'payments-api', name: 'Payments API', type: 'component' },
    ] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    jiraHas([issue('PROJ-1')]);
    const remove = mock.ctx.entities.delete.bind(mock.ctx.entities);
    mock.ctx.entities.delete = id => {
      const answer = remove(id);
      vi.advanceTimersByTime(11_000); // two deletes fit
      return answer;
    };

    const first = sync();

    expect(first.message).toBe('Synced 1 issue. Removing the issues that are gone from Jira goes on in the next run.');
    expect(deleted()).toEqual(['jira-sync:proj-7', 'jira-sync:proj-8']);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-8', removed: 2 });

    vi.setSystemTime(new Date('2026-12-26T10:05:00Z'));
    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 3 that are no longer in Jira.' });
    expect(deleted()).toEqual(['jira-sync:proj-7', 'jira-sync:proj-8', 'jira-sync:proj-9']);
  });

  it('keeps its place when it is out of calls for this run', () => {
    installCtx(largeProject());
    const listMine = mock.ctx.entities.listMine.bind(mock.ctx.entities);
    let calls = 0;
    mock.ctx.entities.listMine = asked => {
      calls += 1;
      if (calls === 3) throw Object.assign(new Error('ctx.entities: the next call is after the run ends'), { code: ErrorCode.RATE_LIMITED });
      return listMine(asked);
    };

    const first = sync();

    expect(first).toMatchObject({ success: true, message: 'Synced 450 issues. Removing the issues that are gone from Jira goes on in the next run.' });
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-1197', removed: 2 });

    expect(sync()).toMatchObject({ success: true, message: 'Synced 450 issues and removed 5 that are no longer in Jira.' });
    expect(deleted()).toHaveLength(5);
  });

  /** Three of this addon's entities whose issues are gone, and one that isn't the addon's. */
  const threeGone = [
    { serviceId: 'jira-sync:proj-7', name: 'PROJ-7: gone', type: 'component' as const },
    { serviceId: 'jira-sync:proj-8', name: 'PROJ-8: gone', type: 'component' as const },
    { serviceId: 'jira-sync:proj-9', name: 'PROJ-9: gone', type: 'component' as const },
    { serviceId: 'payments-api', name: 'Payments API', type: 'component' as const },
  ];
  /** Makes the second delete of a test fail with this code, once. */
  function secondDeleteFails(code: string, message: string): void {
    const remove = mock.ctx.entities.delete.bind(mock.ctx.entities);
    let calls = 0;
    mock.ctx.entities.delete = id => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error(message), { code });
      return remove(id);
    };
  }

  it('keeps its place when it is out of calls in the middle of deleting, and counts nothing twice', () => {
    installCtx({ ...configured, entities: threeGone });
    jiraHas([issue('PROJ-1')]);
    secondDeleteFails(ErrorCode.RATE_LIMITED, 'ctx.entities: the next call is after the run ends');

    const first = sync();

    // The entity whose delete was refused is not removed, and isn't counted as removed.
    expect(first).toMatchObject({ success: true, message: 'Synced 1 issue. Removing the issues that are gone from Jira goes on in the next run.' });
    expect(mock.ctx.entities.get('jira-sync:proj-8').entity).not.toBeNull();
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-7', removed: 1 });

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 3 that are no longer in Jira.' });
    // What is left: the issue Jira still has, and what was never the addon's.
    expect(mock.ctx.entities.list({ limit: 100 }).entities.map(e => e.serviceId).sort()).toEqual(['jira-sync:proj-1', 'payments-api']);
  });

  it('reports a delete that Shoehorn failed, keeps its place, and counts what it removed once', () => {
    installCtx({ ...configured, entities: threeGone });
    jiraHas([issue('PROJ-1')]);
    secondDeleteFails(ErrorCode.INTERNAL, 'delete entity failed');

    const first = sync();

    // It is Shoehorn's failure: reported, and never thrown as a crash of the addon.
    expect(first).toMatchObject({ success: false, message: 'Shoehorn failed during the sync: delete entity failed. The next run tries again.' });
    expect(mock.ctx.entities.get('jira-sync:proj-8').entity).not.toBeNull();
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean', cleanAfter: 'jira-sync:proj-7', removed: 1 });

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 3 that are no longer in Jira.' });
    expect(deleted().filter(id => id === 'jira-sync:proj-7')).toHaveLength(1);
  });

  it('reports the failure that stopped the cleaning when the place cannot be saved either', () => {
    installCtx({ ...configured, entities: threeGone });
    jiraHas([issue('PROJ-1')]);
    secondDeleteFails(ErrorCode.INTERNAL, 'delete entity failed');
    const set = mock.ctx.state.set.bind(mock.ctx.state);
    let cleaning = false;
    mock.ctx.state.set = (key, value) => {
      if (cleaning && key === 'pass') throw Object.assign(new Error('state write failed'), { code: ErrorCode.INTERNAL });
      set(key, value);
    };
    const listMine = mock.ctx.entities.listMine.bind(mock.ctx.entities);
    mock.ctx.entities.listMine = page => {
      cleaning = true;
      return listMine(page);
    };

    expect(sync()).toMatchObject({ success: false, message: 'Shoehorn failed during the sync: delete entity failed. The next run tries again.' });
  });

  it('stops cleaning when its time is up, and cleans in the next run', () => {
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-9', name: 'PROJ-9: gone', type: 'component' }] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => {
      const mine = m === 'GET' && isPassPage(u);
      if (mine) vi.advanceTimersByTime(25_000); // the one page took most of the run
      return mine;
    }, page([issue('PROJ-1')]));

    const first = sync();

    expect(first).toMatchObject({ success: true, itemsSynced: 1 });
    expect(first.message).toBe('Synced 1 issue. Removing the issues that are gone from Jira goes on in the next run.');
    expect(deleted()).toEqual([]);
    expect(mock.entityOps.filter(op => op.op === 'listMine'), "with no time left it doesn't start on the catalog").toEqual([]);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'clean' });

    const second = sync();

    expect(second).toMatchObject({ success: true, itemsSynced: 0, message: 'Synced 1 issue and removed 1 that is no longer in Jira.' });
    expect(deleted()).toEqual(['jira-sync:proj-9']);
    expect(passRequests()).toHaveLength(1);
  });

  // Jira answers a search with 200 and an empty last page when it doesn't accept the token, on the
  // first page and on a later one. Seen on Jira Cloud on 2026-12-30.
  describe('when the account loses access', () => {
    const twoIssues = [
      { serviceId: 'jira-sync:proj-1', name: 'PROJ-1', type: 'component' as const },
      { serviceId: 'jira-sync:proj-2', name: 'PROJ-2', type: 'component' as const },
    ];
    const badToken = "Jira doesn't accept the email and the API token, so nothing was removed. Check both in the addon's settings.";
    const noProject = "Jira has no project PROJ that this account can see, so nothing was removed. Check the project key and what the account may see.";

    it.each([
      ['the token stops working', { project: 404, account: 401 }, badToken],
      ['the account is refused', { project: 403, account: 403 }, badToken],
      // Jira answers a wrong token as it answers a visitor, who may see a public project.
      ['the token stops working on a public project', { project: 200, account: 401 }, badToken],
      ['the project is hidden from the account', { project: 404, account: 200 }, noProject],
    ])('keeps every entity when %s between two pages', (_, now, message) => {
      installCtx({ ...configured, entities: twoIssues });
      jiraHas([issue('PROJ-1')], []);
      access = now;

      expect(sync()).toMatchObject({ success: false, itemsSynced: 1, message });
      expect(deleted()).toEqual([]);
      expect(mock.ctx.state.get('pass'), 'what this pass saw is no good').toBeNull();
    });

    it('fails a first sync with a wrong token, which has nothing to compare with', () => {
      jiraHas([]);
      access = { project: 404, account: 401 };

      expect(sync()).toMatchObject({ success: false, itemsSynced: 0, message: badToken });
    });

    it('asks once a pass, also when the cleaning takes several runs', () => {
      installCtx({ ...configured, entities: twoIssues });
      jiraHas([issue('PROJ-1')]);
      const remove = mock.ctx.entities.delete.bind(mock.ctx.entities);
      let refused = false;
      mock.ctx.entities.delete = id => {
        if (!refused) {
          refused = true;
          throw Object.assign(new Error('out of calls'), { code: ErrorCode.RATE_LIMITED });
        }
        return remove(id);
      };

      sync();
      sync();

      expect(deleted()).toEqual(['jira-sync:proj-2']);
      expect(accessRequests()).toEqual(['https://acme.atlassian.net/rest/api/3/myself', 'https://acme.atlassian.net/rest/api/3/project/PROJ']);
    });

    it.each([
      ['the project', { project: 503, account: 200 }, 'Jira answered 503.'],
      ['the account', { project: 404, account: 429 }, 'Jira answered 429.'],
    ])('blames nobody and reads the last page again when Jira cannot say about %s', (_, now, message) => {
      installCtx({ ...configured, entities: twoIssues });
      jiraHas([issue('PROJ-1')], [issue('PROJ-3')]);
      access = now;

      expect(sync()).toMatchObject({ success: false, message });
      expect(deleted()).toEqual([]);

      access = { project: 200, account: 200 };
      expect(sync()).toMatchObject({ success: true, message: 'Synced 2 issues and removed 1 that is no longer in Jira.' });
      expect(passRequests().map(u => param(u, 'nextPageToken')), 'the first page is not read twice').toEqual([null, 'token-1', 'token-1']);
    });

    // The empty last page may be the lost access itself. What it hid must not be taken for gone
    // when somebody has put the token right before Jira could be asked.
    it('never cleans up on the word of a last page it could not confirm', () => {
      installCtx({ ...configured, entities: twoIssues });
      let tokenWorks = false;
      mock.mockHttpResponse((m, u) => m === 'GET' && tokenWorks && isPassPage(u, 'token-1'), page([issue('PROJ-2')]));
      jiraHas([issue('PROJ-1')], []);
      access = { project: 503, account: 503 };
      expect(sync()).toMatchObject({ success: false });

      // The token works again, and now the last page has the issue it hid.
      tokenWorks = true;
      access = { project: 200, account: 200 };

      expect(sync()).toMatchObject({ success: true, message: 'Synced 2 issues.' });
      expect(deleted()).toEqual([]);
    });

    it('reads the last page again when the run had no time left to ask', () => {
      vi.useFakeTimers();
      installCtx({ ...configured, entities: twoIssues });
      jiraHas([issue('PROJ-1')]);
      const write = mock.ctx.entities.upsertMany.bind(mock.ctx.entities);
      mock.ctx.entities.upsertMany = entities => {
        vi.advanceTimersByTime((LIMITS.syncSeconds - 2) * 1000);
        return write(entities);
      };

      expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue so far. The pass goes on in the next run.' });
      expect(accessRequests()).toEqual([]);
      expect(deleted()).toEqual([]);

      mock.ctx.entities.upsertMany = write;
      expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 1 that is no longer in Jira.' });
    });

    it('leaves the widget its issues, and says how old they are', () => {
      vi.useFakeTimers({ now: new Date('2027-01-10T08:00:00Z') });
      jiraHas([issue('PROJ-1')]);
      sync();
      vi.setSystemTime(new Date('2027-01-10T09:00:00Z'));
      const saved = mock.ctx.state.get('recent');
      installCtx(configured);
      mock.ctx.state.set('recent', saved);
      jiraHas([]);
      access = { project: 404, account: 401 };

      expect(sync()).toMatchObject({ success: false, message: badToken });

      const answer = handleRoute({ method: 'GET', path: '/issues' } as Parameters<typeof handleRoute>[0]);
      expect(answer.body).toMatchObject({ total: 1, syncedAt: '2027-01-10T08:00:00.000Z' });
    });
  });

  it('shows no issues, and when it looked, for a project that is empty', () => {
    vi.useFakeTimers({ now: new Date('2027-01-10T08:00:00Z') });
    jiraHas([]);

    expect(sync()).toMatchObject({ success: true });

    const answer = handleRoute({ method: 'GET', path: '/issues' } as Parameters<typeof handleRoute>[0]);
    expect(answer.body).toEqual({ issues: [], total: 0, syncedAt: '2027-01-10T08:00:00.000Z' });
  });

  it('goes on writing, removes nothing and says why when a project has more issues than it can remember', () => {
    const most = (LIMITS.stateKeys - 2) * 2000;
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-gone', name: 'PROJ-GONE', type: 'component' }] });
    jiraHas([], [issue('PROJ-900001')], [issue('PROJ-900002')]);
    // The last chunk is full: everything before it is as a long pass leaves it.
    mock.ctx.state.set('pass', { phase: 'fetch', source: SOURCE, token: 'token-1', size: 100, chunks: LIMITS.stateKeys - 2, synced: most });
    mock.ctx.state.set('recent', { syncedAt: '2027-01-10T08:00:00.000Z', issues: [] });
    for (let i = 0; i < LIMITS.stateKeys - 2; i++) mock.ctx.state.set('seen:' + i, i === LIMITS.stateKeys - 3 ? Array.from({ length: 2000 }, (_, n) => 'proj-' + n) : ['proj-x']);

    expect(sync()).toMatchObject({
      success: false,
      itemsSynced: 2,
      message: 'PROJ has more than 196000 issues, which is more than this addon can compare with the catalog. Synced 196002 issues and removed nothing.',
    });
    expect(deleted()).toEqual([]);
    expect(mock.ctx.state.get('pass'), 'the next run starts a new pass').toBeNull();
    expect(mock.ctx.state.get('seen:0')).toBeNull();
  });

  it('removes nothing when Jira lists no issues at all, says so, and reads Jira again next time', () => {
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: was here', type: 'component' }] });
    jiraHas([]);

    for (const run of [1, 2]) {
      expect(sync()).toMatchObject({
        success: false,
        itemsSynced: 0,
        message: 'Jira lists no issues in PROJ, and the catalog has issues from before. Nothing was removed: check the project and what the Jira account may see. If the project really is empty, uninstall the addon to remove them.',
      });
      expect(deleted()).toEqual([]);
      expect(mock.ctx.state.get('pass')).toBeNull();
      expect(passRequests()).toHaveLength(run);
    }
  });

  it('syncs an empty project when it has written nothing yet, whatever else the catalog holds', () => {
    installCtx({ ...configured, entities: [{ serviceId: 'payments-api', name: 'Payments API', type: 'component' }] });
    jiraHas([]);

    expect(sync()).toMatchObject({ success: true, itemsSynced: 0, message: 'Synced 0 issues.' });
  });

  it('pauses when it is out of calls before it knows whether an empty answer can be true', () => {
    installCtx({ ...configured, entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: was here', type: 'component' }] });
    jiraHas([]);
    const listMine = mock.ctx.entities.listMine.bind(mock.ctx.entities);
    mock.ctx.entities.listMine = () => {
      throw Object.assign(new Error('ctx.entities: the next call is after the run ends'), { code: ErrorCode.RATE_LIMITED });
    };

    expect(sync()).toMatchObject({ success: true });
    mock.ctx.entities.listMine = listMine;
    expect(sync()).toMatchObject({ success: false });
    expect(deleted()).toEqual([]);
  });
});

describe('sync: a run that stops in the wrong place', () => {
  const five = [issue('PROJ-1'), issue('PROJ-2'), issue('PROJ-3'), issue('PROJ-4'), issue('PROJ-5')];
  const ids = ['jira-sync:proj-1', 'jira-sync:proj-2', 'jira-sync:proj-3', 'jira-sync:proj-4', 'jira-sync:proj-5'];
  const inCatalog = (): string[] => mock.ctx.entities.list({ limit: 100 }).entities.map(e => e.serviceId).sort();

  // The end of a pass is several state calls, and a run can stop between any two of them: the time
  // limit, a restart, a reload. Whatever is left must never read as "Jira has none of these".
  it.each([
    ['marking the pass done', (op: string, key: string, value?: unknown) => op === 'set' && key === 'pass' && (value as { phase?: string }).phase === 'done'],
    ['dropping what it saw', (op: string, key: string) => op === 'delete' && key === 'seen:0'],
    ['dropping the pass', (op: string, key: string) => op === 'delete' && key === 'pass'],
  ])('keeps every entity when the run stops while %s', (_where, isTheCall) => {
    jiraHas(five);
    const { set, delete: remove } = mock.ctx.state;
    let stopped = false;
    const stopOnce = (op: string, key: string, value?: unknown): void => {
      if (!stopped && isTheCall(op, key, value)) {
        stopped = true;
        throw new Error('the run ended here');
      }
    };
    mock.ctx.state.set = (key, value) => { stopOnce('set', key, value); set(key, value); };
    mock.ctx.state.delete = (key) => { stopOnce('delete', key); remove(key); };

    expect(() => sync()).toThrow('the run ended here');
    expect(inCatalog()).toEqual(ids);

    const next = sync();

    expect(next.success).toBe(true);
    expect(deleted()).toEqual([]);
    expect(inCatalog()).toEqual(ids);

    // And the pass after that is an ordinary one, with nothing left over in state.
    expect(sync()).toMatchObject({ success: true, message: 'Synced 5 issues.' });
    expect(deleted()).toEqual([]);
    expect(mock.ctx.state.get('pass')).toBeNull();
    expect(mock.ctx.state.get('seen:0')).toBeNull();
  });

  it('deletes nothing on the word of a pass that lost what it saw, and starts over', () => {
    installCtx({
      ...configured,
      entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: still in Jira', type: 'component' }],
      state: { pass: { phase: 'clean', size: 100, source: SOURCE, chunks: 1, synced: 1 } },
    });
    jiraHas([issue('PROJ-1')]);

    expect(sync()).toEqual({
      success: false,
      itemsSynced: 0,
      message: 'Part of what this pass had seen is missing, so nothing was removed. The next run starts the pass over.',
    });
    expect(deleted()).toEqual([]);
    expect(mock.ctx.state.get('pass')).toBeNull();

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue.' });
    expect(deleted()).toEqual([]);
  });

  it('notices what is missing while it is still reading pages, too', () => {
    installCtx({
      ...configured,
      entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: on a page read earlier', type: 'component' }],
      state: { pass: { phase: 'fetch', token: 'token-1', size: 100, source: SOURCE, chunks: 1, synced: 1 } },
    });
    jiraHas([issue('PROJ-1')], [issue('PROJ-2')]);

    const result = sync();

    expect(result.success).toBe(false);
    expect(result.message).toContain('The next run starts the pass over.');
    expect(deleted()).toEqual([]);
    expect(mock.ctx.state.get('pass')).toBeNull();
    expect(mock.ctx.state.get('seen:0')).toBeNull();
  });

  // A pass belongs to the site and the project it reads. With other settings its page token and
  // what it has seen say nothing, whatever Jira makes of the token.
  it.each([
    ['the project', { jira_project: 'OTHER' }, 'OTHER'],
    ['the site', { jira_base_url: 'https://other.atlassian.net' }, 'PROJ'],
  ])('starts the pass over when %s changed in the middle of one', (_what, changed, project) => {
    installCtx({
      ...configured,
      config: { ...configured.config, ...changed },
      entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: from the settings before', type: 'component' }],
      state: { pass: { phase: 'fetch', token: 'token-1', size: 100, source: SOURCE, chunks: 3, synced: 4001 }, 'seen:0': ['proj-1'], 'seen:1': ['proj-2001'], 'seen:2': ['proj-4001'] },
    });
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), page([issue(`${project}-7`)]));

    const result = sync();

    expect(result).toMatchObject({ success: true, itemsSynced: 1, message: 'Synced 1 issue and removed 1 that is no longer in Jira.' });
    expect(passRequests(), 'one page, asked for from the start').toHaveLength(1);
    expect(passRequests()[0]).not.toContain('nextPageToken=');
    expect(deleted()).toEqual(['jira-sync:proj-1']);
    expect(written().map(e => e.serviceId)).toEqual([`jira-sync:${project.toLowerCase()}-7`]);
    expect(mock.ctx.state.get('seen:2'), 'what the old pass saw is dropped, past what the new one reaches').toBeNull();
  });

  it('starts over, too, when the settings changed while it was cleaning up', () => {
    installCtx({
      ...configured,
      config: { ...configured.config, jira_project: 'OTHER' },
      entities: [{ serviceId: 'jira-sync:proj-1', name: 'PROJ-1: from the project before', type: 'component' }],
      state: { pass: { phase: 'clean', size: 100, source: SOURCE, chunks: 1, synced: 1 }, 'seen:0': ['proj-1'] },
    });
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), page([issue('OTHER-7')]));

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 1 that is no longer in Jira.' });
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:other-7']);
  });

  it('finishes dropping a pass that was done when its run stopped', () => {
    // The pass that stopped was a long one. The project is small now, so the next pass alone
    // would never reach its later keys.
    installCtx({
      ...configured,
      state: { pass: { phase: 'done', size: 100, source: SOURCE, chunks: 3, synced: 5000 }, 'seen:1': ['proj-2001'], 'seen:2': ['proj-4001'] },
    });
    jiraHas([issue('PROJ-1')]);

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue.' });
    expect(deleted()).toEqual([]);
    expect(['pass', 'seen:0', 'seen:1', 'seen:2'].map(key => mock.ctx.state.get(key))).toEqual([null, null, null, null]);
    expect(mock.stateOps.filter(op => op.op === 'delete' && op.key === 'seen:2')).toHaveLength(1);
  });

  it('drops the keys of a page it had saved when the run stopped before the pass was', () => {
    // Two full chunks are behind it, and the page under way started a third that the pass doesn't count yet.
    installCtx({
      ...configured,
      state: { pass: { phase: 'fetch', token: 'expired', size: 100, source: SOURCE, chunks: 2, synced: 4000 }, 'seen:0': ['proj-1'], 'seen:1': ['proj-2'], 'seen:2': ['proj-3'] },
    });
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, 'expired'), { status: 400, body: { errorMessages: ['Invalid nextPageToken'] }, headers: {} });

    sync();

    expect(['seen:0', 'seen:1', 'seen:2'].map(key => mock.ctx.state.get(key))).toEqual([null, null, null]);
  });
});

describe('sync: a page that fails', () => {
  /** What Shoehorn throws for an answer over LIMITS.httpResponseBytes. */
  const tooLarge = (): Error =>
    Object.assign(new Error(`response body size ${LIMITS.httpResponseBytes + 1} exceeds maximum ${LIMITS.httpResponseBytes} bytes`), {
      code: ErrorCode.RESPONSE_TOO_LARGE,
    });

  /** Jira's pages for a project of 150 issues, whatever size is asked for. A page of more than `most` issues is too large to read. */
  function jiraIsTooLargeOver(most: number): void {
    const all = Array.from({ length: 150 }, (_, i) => issue(`PROJ-${i + 1}`));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpError((m, u) => m === 'GET' && isSearch(u) && !isRecent(u) && sizeOf(u) > most, tooLarge());
    for (let from = 0; from < all.length; from += 1) {
      for (const size of [100, 64, 50, 32, 25, 16, 13, 8, 7, 4, 2, 1]) {
        const to = Math.min(from + size, all.length);
        mock.mockHttpResponse(
          (m, u) => m === 'GET' && isPassPage(u, from === 0 ? undefined : `at-${from}`) && sizeOf(u) === size,
          page(all.slice(from, to), to === all.length ? undefined : `at-${to}`),
        );
      }
    }
  }
  const passSizes = (): number[] => mock.httpRequests.map(r => r.url).filter(u => isSearch(u) && !isRecent(u)).map(sizeOf);

  it('asks again for half as many issues, in the same run, and gets past the page', () => {
    // 100 issues are over LIMITS.httpResponseBytes, 50 fit.
    jiraIsTooLargeOver(50);

    const result = sync();

    expect(result).toMatchObject({ success: true, itemsSynced: 150, message: 'Synced 150 issues.' });
    expect(result.errors).toBeUndefined();
    // 100 is too large, 50 works and the size doubles, 100 is too large again, and so on to the end.
    expect(passSizes()).toEqual([100, 50, 100, 50, 100, 50]);
    expect(new Set(written().map(e => e.serviceId)).size).toBe(150);
  });

  it('gets past a page whose answer is over the size limit', () => {
    // 100 issues with 11 KB of description each are more than LIMITS.httpResponseBytes. 50 fit.
    const big = Array.from({ length: 100 }, (_, i) => issue(`PROJ-${i + 1}`, { description: 'x'.repeat(11_000) }));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u) && sizeOf(u) === 100, page(big));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u) && sizeOf(u) === 50, page(big.slice(0, 50), 'at-50'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, 'at-50'), page(big.slice(50)));

    expect(sync()).toMatchObject({ success: true, itemsSynced: 100, message: 'Synced 100 issues.' });
    expect(passSizes()).toEqual([100, 50, 100]);
  });

  it('keeps the smaller size in the pass, and reports the failure when one issue is still too much', () => {
    jiraIsTooLargeOver(0);

    const result = sync();

    expect(result).toEqual({
      success: false,
      itemsSynced: 0,
      message: `Jira's answer was too large to read: response body size ${LIMITS.httpResponseBytes + 1} exceeds maximum ${LIMITS.httpResponseBytes} bytes`,
    });
    expect(passSizes()).toEqual([100, 50, 25, 13, 7, 4, 2, 1]);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'fetch', size: 1, synced: 0 });
    expect(deleted()).toEqual([]);

    // The next run starts where this one stopped: one request, for one issue.
    sync();
    expect(passSizes().slice(8)).toEqual([1]);
  });

  it('grows back to full pages once the pages fit again', () => {
    installCtx({ ...configured, state: { pass: { phase: 'fetch', size: 1, source: SOURCE, chunks: 0, synced: 0 } } });
    jiraIsTooLargeOver(100);

    expect(sync()).toMatchObject({ success: true, message: 'Synced 150 issues.' });
    expect(passSizes()).toEqual([1, 2, 4, 8, 16, 32, 64, 100]);
  });

  it("doesn't ask again once the run's time for new work is up, but still asks for less next time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpError((m, u) => {
      const mine = m === 'GET' && isPassPage(u);
      if (mine) vi.advanceTimersByTime(21_000); // the answer came after most of the run
      return mine;
    }, tooLarge());

    expect(sync()).toMatchObject({ success: false, message: expect.stringContaining("Jira's answer was too large to read") });
    expect(passSizes()).toEqual([100]);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'fetch', size: 50 });
  });

  // A request that fails on the way says nothing about the size of the page. Halving on it sent a
  // Jira that was down up to seven more requests, and left a page size of 1 to grow back from.
  it.each(['connection', 'timeout', 'dns'] as const)('asks once, and for no less, when the request fails on the way: %s', kind => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpFailure((m, u) => m === 'GET' && isPassPage(u), kind);

    const result = sync();

    expect(result).toMatchObject({ success: false, message: expect.stringContaining('The request to Jira failed: ') });
    expect(passSizes()).toEqual([100]);
    expect(deleted()).toEqual([]);

    // The next run asks for a full page again.
    sync();
    expect(passSizes()).toEqual([100, 100]);
  });

  it('keeps the size a too-large page left when a later request fails on the way', () => {
    installCtx({ ...configured, state: { pass: { phase: 'fetch', size: 25, source: SOURCE, chunks: 0, synced: 0 } } });
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpFailure((m, u) => m === 'GET' && isSearch(u) && !isRecent(u), 'connection');

    expect(sync()).toMatchObject({ success: false });
    expect(passSizes()).toEqual([25]);
    expect(mock.ctx.state.get('pass')).toMatchObject({ phase: 'fetch', size: 25 });
  });

  it('pauses, and asks for no less, when the request is out of calls for this run', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpError(
      (m, u) => m === 'GET' && isPassPage(u),
      Object.assign(new Error('rate limit reached: 60 requests a minute'), { code: ErrorCode.RATE_LIMITED }),
    );

    expect(sync()).toMatchObject({ success: true, message: 'Synced 0 issues so far. The pass goes on in the next run.' });
    expect(passSizes()).toEqual([100]);
  });

  it('leaves the page size alone for a failure that a smaller page would not help', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), { status: 503, body: {}, headers: {} });

    expect(sync()).toEqual({ success: false, itemsSynced: 0, message: 'Jira answered 503.' });
    expect(passSizes()).toEqual([100]);
    expect(mock.ctx.state.get('pass')).toBeNull();
  });

  it('gives a request no more time than the run has left', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => {
      const mine = m === 'GET' && isPassPage(u);
      if (mine) vi.advanceTimersByTime(11_000);
      return mine;
    }, page([issue('PROJ-1')], 'token-1'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, 'token-1'), page([issue('PROJ-2')]));

    sync();

    // Three seconds before Shoehorn ends the run at LIMITS.syncSeconds: enough to save the place and report.
    const late = LIMITS.syncSeconds - 3 - 11;
    expect(timeouts()).toEqual([LIMITS.syncSeconds - 3, LIMITS.syncSeconds - 3, late, late, late]);
  });
});

describe('sync: saying what went wrong', () => {
  it('reports the settings that are missing, and calls nothing', () => {
    installCtx({ config: { jira_email: 'bot@acme.test' } });

    const result = sync();

    expect(result).toEqual({ success: false, itemsSynced: 0, message: "Not set up yet. Missing in the addon's settings: jira_base_url, jira_project, jira_api_token." });
    expect(mock.httpRequests).toHaveLength(0);
    expect(mock.entityOps).toHaveLength(0);
  });

  it('has no project key of its own to fall back on', () => {
    installCtx({ config: { jira_base_url: 'https://acme.atlassian.net', jira_email: 'bot@acme.test' }, secrets: { jira_api_token: 't' } });

    expect(sync().message).toContain('jira_project');
    expect(mock.httpRequests).toHaveLength(0);
  });

  it("refuses a project key that isn't one, before it reaches a query", () => {
    installCtx({ ...configured, config: { ...configured.config, jira_project: 'PROJ OR project=SECRET' } });

    const result = sync();

    expect(result.success).toBe(false);
    expect(result.message).toBe('"PROJ OR project=SECRET" isn\'t a Jira project key. A key is letters, digits and underscores, such as PROJ.');
    expect(mock.httpRequests).toHaveLength(0);
  });

  it.each([
    [401, 'Jira answered 401. Check the email and the API token.'],
    [403, 'Jira answered 403. Check the email and the API token.'],
    [503, 'Jira answered 503.'],
  ])('reports a %i from Jira and writes nothing', (status, message) => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isSearch(u), { status, body: { errorMessages: ['nope'] }, headers: {} });

    expect(sync()).toEqual({ success: false, itemsSynced: 0, message });
    expect(mock.entityOps).toHaveLength(0);
    expect(deleted()).toEqual([]);
  });

  it("reports Jira's own words for a query it refuses", () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isSearch(u), {
      status: 400, body: { errorMessages: ["The value 'PROJ' does not exist for the field 'project'."] }, headers: {},
    });

    expect(sync()).toEqual({ success: false, itemsSynced: 0, message: "Jira answered 400: The value 'PROJ' does not exist for the field 'project'. Check the project key." });
  });

  it('reports a request that failed on the way, without throwing', () => {
    mock.mockHttpFailure((m, u) => m === 'GET' && isSearch(u), 'timeout');

    expect(sync()).toEqual({ success: false, itemsSynced: 0, message: 'The request to Jira failed: request timed out' });
  });

  it('reports a host its manifest may not call', () => {
    installCtx({ ...configured, config: { ...configured.config, jira_base_url: 'https://jira.internal.example' } });

    const result = sync();

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/^Shoehorn refused the request to Jira: .*permissions\.network/);
  });

  it('reports a request Shoehorn refuses for what it is, such as a base URL that is no URL', () => {
    mock.mockHttpError(
      (m, u) => m === 'GET' && isSearch(u),
      Object.assign(new Error('ctx.http.request: the URL has to start with http:// or https://'), { code: ErrorCode.VALIDATION }),
    );

    expect(sync()).toEqual({
      success: false,
      itemsSynced: 0,
      message: 'Shoehorn refused the request to Jira: ctx.http.request: the URL has to start with http:// or https://',
    });
  });

  it("doesn't blame Jira for a request Shoehorn itself failed", () => {
    mock.mockHttpError((m, u) => m === 'GET' && isSearch(u), Object.assign(new Error('http request failed'), { code: ErrorCode.INTERNAL }));

    expect(sync()).toEqual({
      success: false,
      itemsSynced: 0,
      message: 'Shoehorn failed during the sync: http request failed. The next run tries again.',
    });
  });

  it("reports an answer that isn't a list of issues", () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isSearch(u), { status: 200, body: '<html>not json</html>', headers: {} });

    expect(sync()).toEqual({ success: false, itemsSynced: 0, message: "Jira's answer wasn't a list of issues." });
  });

  it('lists an entity Shoehorn refuses, and still writes the others', () => {
    jiraHas([issue('PROJ-1'), { key: 'PROJ 2', fields: { summary: 'A key that makes no id' } }, issue('PROJ-3')]);

    const result = sync();

    expect(result.success).toBe(true);
    expect(result.itemsSynced).toBe(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0]).toMatch(/^jira-sync:proj 2: /);
  });

  it('fails a run in which Shoehorn refused every issue', () => {
    jiraHas([{ key: 'PROJ 2', fields: { summary: 'A key that makes no id' } }]);

    expect(sync()).toMatchObject({ success: false, itemsSynced: 0, message: 'Synced 0 issues.', errors: [expect.stringMatching(/^jira-sync:proj 2: /)] });
  });

  // A refusal is Jira's to explain only when the call was a request to Jira. The same codes come
  // from ctx.state, ctx.entities and ctx.secrets, and there they are a bug in this addon: told to
  // an admin as a Jira setting, nobody could act on them.
  it.each([ErrorCode.VALIDATION, ErrorCode.PERMISSION_DENIED, ErrorCode.UPSTREAM, ErrorCode.RESPONSE_TOO_LARGE, ErrorCode.NOT_FOUND])(
    "throws %s from a call that isn't a request to Jira: a bug, not a setting",
    code => {
      jiraHas([issue('PROJ-1')]);
      const thrown = Object.assign(new Error('"seen:98" would be one key too many, and 100 is the most'), { code });
      mock.ctx.entities.upsertMany = () => {
        throw thrown;
      };

      expect(() => sync()).toThrow(thrown);
      expect(mock.logs.filter(l => l.level === 'warn')).toEqual([]);
    },
  );

  it('throws them from ctx.state too', () => {
    jiraHas([issue('PROJ-1')]);
    const thrown = Object.assign(new Error('"seen:98" would be one key too many, and 100 is the most'), { code: ErrorCode.VALIDATION });
    const set = mock.ctx.state.set.bind(mock.ctx.state);
    mock.ctx.state.set = (key: string, value: unknown) => {
      if (key.startsWith('seen:')) throw thrown;
      set(key, value);
    };

    expect(() => sync()).toThrow(thrown);
  });

  // INTERNAL means Shoehorn failed, whichever call threw it. It isn't a bug here and it passes,
  // so it is reported, and the next run goes on.
  it("reports Shoehorn's own failure as Shoehorn's, from whichever call it came", () => {
    jiraHas([issue('PROJ-1')]);
    mock.ctx.entities.upsertMany = () => {
      throw Object.assign(new Error('upsert entities failed'), { code: ErrorCode.INTERNAL });
    };

    expect(sync()).toEqual({
      success: false,
      itemsSynced: 0,
      message: 'Shoehorn failed during the sync: upsert entities failed. The next run tries again.',
    });
  });

  it('keeps what a run did before it failed: the issues it wrote and the entities Shoehorn refused', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse(
      (m, u) => m === 'GET' && isPassPage(u),
      page([issue('PROJ-1'), { key: 'PROJ 2', fields: { summary: 'A key that makes no id' } }, issue('PROJ-3')], 'token-1'),
    );
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u, 'token-1'), { status: 503, body: {}, headers: {} });

    const result = sync();

    expect(result).toEqual({
      success: false,
      itemsSynced: 2,
      message: 'Jira answered 503.',
      errors: [expect.stringMatching(/^jira-sync:proj 2: /)],
    });
  });

  it('lets a bug through as a throw: it is nobody else\'s failure', () => {
    jiraHas([issue('PROJ-1')]);
    mock.ctx.entities.upsertMany = () => {
      throw new TypeError('undefined is not a function');
    };

    expect(() => sync()).toThrow('undefined is not a function');
  });

  it('logs one line at info for a run that pauses, too', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page([]));
    mock.mockHttpResponse((m, u) => {
      const mine = m === 'GET' && isPassPage(u);
      if (mine) vi.advanceTimersByTime(25_000); // the one page took most of the run
      return mine;
    }, page([issue('PROJ-1')], 'token-1'));

    const result = sync();

    expect(result.message).toBe('Synced 1 issue so far. The pass goes on in the next run.');
    expect(mock.logs.filter(l => l.level !== 'debug')).toEqual([{ level: 'info', message: result.message }]);
  });

  it('logs one line for the run at info, and the requests at debug', () => {
    jiraHas([issue('PROJ-1')]);

    sync();

    expect(mock.logs.filter(l => l.level === 'info')).toEqual([{ level: 'info', message: 'Synced 1 issue.' }]);
    expect(mock.logs.some(l => l.level === 'debug')).toBe(true);
    expect(JSON.stringify(mock.logs)).not.toContain('token-123');
  });

  it("logs what a request is for, and never its path or a page token", () => {
    jiraHas([issue('PROJ-1')], [issue('PROJ-2')]);

    sync();

    const requests = mock.logs.filter(l => l.level === 'debug');
    expect(requests).toEqual([
      { level: 'debug', message: 'Jira search', fields: { order: 'ORDER BY updated DESC', maxResults: 50, firstPage: true } },
      { level: 'debug', message: 'Jira search', fields: { order: 'ORDER BY key ASC', maxResults: 100, firstPage: true } },
      { level: 'debug', message: 'Jira search', fields: { order: 'ORDER BY key ASC', maxResults: 100, firstPage: false } },
      { level: 'debug', message: 'Jira access' },
    ]);
    const all = JSON.stringify(mock.logs);
    for (const never of ['rest/api', 'jql', 'nextPageToken', 'token-1', 'acme.atlassian.net', 'bot@acme.test']) {
      expect(all).not.toContain(never);
    }
  });

  it('logs a failure once, with the reason', () => {
    mock.mockHttpResponse((m, u) => m === 'GET' && isSearch(u), { status: 401, body: {}, headers: {} });

    sync();

    expect(mock.logs.filter(l => l.level !== 'debug')).toEqual([
      { level: 'warn', message: 'Jira answered 401. Check the email and the API token.' },
    ]);
  });
});

describe('sync: what an entity gets from its issue', () => {
  it('builds the exact tag set for a fully populated issue', () => {
    jiraHas([issue('PROJ-7', {
      issuetype: { name: 'Bug' },
      priority: { name: 'High' },
      status: { name: 'In Progress' },
      assignee: { displayName: 'Jane Doe' },
      updated: '2026-11-01T00:00:00Z',
    })]);

    sync();

    expect(written()[0]!.tags).toEqual([
      'jira', 'proj', 'type:bug', 'priority:high', 'status:in progress', 'assignee:Jane Doe', 'updated:2026-11-01T00:00:00Z',
    ]);
  });

  it('writes the issues of a project whose key has underscores under ids Shoehorn takes', () => {
    installCtx({ ...configured, config: { ...configured.config, jira_project: 'MY_BIG_PROJ' } });
    jiraHas([issue('MY_BIG_PROJ-1'), issue('MY_BIG_PROJ-2')]);

    const result = sync();

    expect(result).toMatchObject({ success: true, itemsSynced: 2 });
    expect(result.errors).toBeUndefined();
    expect(written().map(e => e.serviceId)).toEqual(['jira-sync:my-big-proj-1', 'jira-sync:my-big-proj-2']);
    expect(written()[0]!.links).toEqual([{ name: 'Jira', url: 'https://acme.atlassian.net/browse/MY_BIG_PROJ-1', icon: 'Jira' }]);
  });

  it('knows those entities again when it cleans up', () => {
    installCtx({
      ...configured,
      config: { ...configured.config, jira_project: 'MY_BIG_PROJ' },
      entities: [
        { serviceId: 'jira-sync:my-big-proj-1', name: 'MY_BIG_PROJ-1: still there', type: 'component' },
        { serviceId: 'jira-sync:my-big-proj-2', name: 'MY_BIG_PROJ-2: deleted in Jira', type: 'component' },
      ],
    });
    jiraHas([issue('MY_BIG_PROJ-1')]);

    expect(sync()).toMatchObject({ success: true, message: 'Synced 1 issue and removed 1 that is no longer in Jira.' });
    expect(deleted()).toEqual(['jira-sync:my-big-proj-2']);
  });

  it('takes the comma out of a name, because a tag may not hold one', () => {
    jiraHas([
      issue('PROJ-200', { assignee: { displayName: 'Smith, John' } }),
      issue('PROJ-201', { assignee: { displayName: 'Doe,Jane' } }),
    ]);

    const result = sync();

    expect(result.errors).toBeUndefined();
    expect(written()[0]!.tags).toContain('assignee:Smith John');
    expect(written()[1]!.tags).toContain('assignee:Doe Jane');
  });

  it('flattens a description in Atlassian Document Format into text', () => {
    jiraHas([issue('PROJ-300', {
      description: {
        type: 'doc', version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Users report' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'a timeout.' }] },
        ],
      },
    })]);

    expect(sync().errors).toBeUndefined();
    expect(written()[0]!.description).toContain('Users report');
    expect(written()[0]!.description).toContain('a timeout.');
  });

  it('cuts a name and a description at the limit, in bytes', () => {
    jiraHas([
      issue('PROJ-301', { summary: 'x'.repeat(300), description: 'x'.repeat(5000) }),
      issue('PROJ-302', { description: 'ä'.repeat(4000) }),
    ]);

    const result = sync();

    expect(result.errors).toBeUndefined();
    expect(bytes(written()[0]!.name)).toBe(LIMITS.entityNameBytes);
    expect(bytes(written()[0]!.description)).toBe(LIMITS.entityDescriptionBytes);
    expect(bytes(written()[1]!.description)).toBeLessThanOrEqual(LIMITS.entityDescriptionBytes);
  });
});

describe('handleRoute', () => {
  const get = (path: string) => handleRoute({ method: 'GET', path, query: {}, headers: {} });

  it('GET /ping answers with the addon', () => {
    expect(get('/ping')).toEqual({ status: 200, body: { message: 'pong', addon: 'jira-sync' } });
  });

  it('GET /issues answers from the last sync, without calling Jira', () => {
    jiraHas([issue('PROJ-10', {
      status: { name: 'Open' }, issuetype: { name: 'Task' }, priority: { name: 'Low' },
      assignee: { displayName: 'A B' }, updated: '2026-11-05T00:00:00Z',
    })]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    sync();
    const requestsBefore = mock.httpRequests.length;

    const res = get('/issues');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issues: [{
        key: 'PROJ-10', summary: 'Summary of PROJ-10', issueType: 'task', priority: 'low', status: 'open',
        assignee: 'A B', updated: '2026-11-05T00:00:00Z', jiraUrl: 'https://acme.atlassian.net/browse/PROJ-10',
      }],
      total: 1,
      syncedAt: '2026-12-26T10:00:00.000Z',
    });
    expect(mock.httpRequests).toHaveLength(requestsBefore);
  });

  it('GET /issues shows the most recently updated issues, at most 50', () => {
    const recent = Array.from({ length: 60 }, (_, i) => issue(`PROJ-${900 - i}`));
    mock.mockHttpResponse((m, u) => m === 'GET' && isRecent(u), page(recent.slice(0, 50)));
    mock.mockHttpResponse((m, u) => m === 'GET' && isPassPage(u), page([issue('PROJ-900')]));

    sync();

    const recentRequest = mock.httpRequests.map(r => r.url).find(isRecent)!;
    expect(param(recentRequest, 'maxResults')).toBe('50');
    expect(recentRequest).not.toContain('description');
    const body = get('/issues').body as { issues: Array<{ key: string }>; total: number };
    expect(body.total).toBe(50);
    expect(body.issues[0]!.key).toBe('PROJ-900');
  });

  it('answers /issues to GET only', () => {
    expect(handleRoute({ method: 'POST', path: '/issues', query: {}, headers: {} }).status).toBe(404);
  });

  it('GET /issues is empty before the first sync', () => {
    expect(get('/issues')).toEqual({ status: 200, body: { issues: [], total: 0, syncedAt: null } });
  });

  it('GET /config says what is set, without the token', () => {
    const res = get('/config');

    expect(res.body).toEqual({ configured: true, project: 'PROJ', hasCredentials: true });
    expect(JSON.stringify(res.body)).not.toContain('token-123');
  });

  it('GET /config says when nothing is set', () => {
    installCtx({ config: {} });

    expect(get('/config').body).toEqual({ configured: false, project: '', hasCredentials: false });
  });

  it('has no route that starts a sync: a sync has its own time limit', () => {
    expect(handleRoute({ method: 'POST', path: '/sync', query: {}, headers: {} }).status).toBe(404);
    expect(mock.httpRequests).toHaveLength(0);
  });

  it('answers 404 for a path it has no route for, and names it', () => {
    expect(get('/nonexistent')).toEqual({ status: 404, body: { error: 'not found', path: '/nonexistent' } });
  });
});

describe('the manifest', () => {
  // The addon holds an API token and only ever reads from Jira. A manifest that left the methods
  // out allowed all five, so a later version could have written to Jira with that token and
  // publishing it would have asked nobody: the methods were already granted.
  it('asks for the one method the addon uses', () => {
    const network = (manifest as { addon: { permissions: { network: Array<{ url: string; methods?: string[] }> } } }).addon.permissions.network;

    expect(network).toEqual([{ url: 'https://*.atlassian.net/*', methods: ['GET'] }]);
  });

  it('sends nothing but GET requests, in a sync and from a route', () => {
    jiraHas([issue('PROJ-1')], [issue('PROJ-2')]);

    sync();
    handleRoute({ method: 'GET', path: '/issues', query: {}, headers: {} });

    expect(mock.httpRequests.length).toBeGreaterThan(1);
    expect(new Set(mock.httpRequests.map(r => r.sent.method))).toEqual(new Set(['GET']));
  });

  it("is refused a write to Jira by the manifest's own rules", () => {
    let thrown: unknown;
    try {
      mock.ctx.http.request('POST', 'https://acme.atlassian.net/rest/api/3/issue', { body: '{}' });
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toMatchObject({ code: ErrorCode.PERMISSION_DENIED });
    expect(mock.httpRequests.map(r => r.sent.method)).not.toContain('POST');
  });
});
