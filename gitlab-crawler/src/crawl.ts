/** The crawl: one group, over as many runs as it takes. */
import { ErrorCode, LIMITS, isAddonError, type AddonEntityInput, type SyncResult } from '@shoehorn-dev/addon-sdk/backend';
import { entityId, toEntity } from './entity.js';
import { GitLab, GitLabRefused, isDeleted, NOT_ALLOWED, type Project, type Settings } from './gitlab.js';
import { type Crawl, known, MOST_SKIPPED_KEPT, readCrawl, saveCrawl, seen, type Finished } from './memory.js';

const PAGE = 25;
// What a run keeps back for its last write and its answer.
const SPARE_MS = 6000;

// This many repositories in a row that GitLab fails on is GitLab failing, not they.
const MOST_FAILED_IN_A_ROW = 3;
const REMOVED_AT_A_TIME = 50;

/** A project as read. Without an entity it is deleted, or its files couldn't be read and what the catalog has stays. */
type Read = { project: Project; entity: AddonEntityInput | null; deleted?: boolean };

/** Why a run stopped before the crawl was done. */
type Stop = {
  failed: boolean;
  message: string;
  /** `one`: maybe this request only. `all`: GitLab is down, though that can look the same for one repository. */
  gitlabFailed?: 'one' | 'all';
};

function whyStopped(e: unknown): Stop {
  if (e instanceof GitLabRefused) {
    const gitlabFailed = e.status < 500 ? undefined : [502, 503, 504].includes(e.status) ? 'all' : 'one';
    return { failed: true, message: e.message, gitlabFailed };
  }
  if (isAddonError(e)) {
    if (e.code === ErrorCode.RATE_LIMITED) return { failed: false, message: 'the requests for this run are used up' };
    if (e.code === ErrorCode.UPSTREAM) return { failed: true, message: `GitLab didn't answer: ${e.message}`, gitlabFailed: 'all' };
    if (e.code === ErrorCode.PERMISSION_DENIED) return { failed: true, message: e.message };
  }
  throw e;
}

function skip(crawl: Crawl, project: Project, reason: string): void {
  if (crawl.skipped.length < MOST_SKIPPED_KEPT) crawl.skipped.push({ project: project.id, path: project.path_with_namespace, reason });
  ctx.log.warn('project skipped', { project: project.id, path: project.path_with_namespace, reason });
}

/** One request to GitLab, or why the run has to stop. */
function ask<T>(request: () => T): { value: T } | Stop {
  try {
    return { value: request() };
  } catch (e) {
    return whyStopped(e);
  }
}

/** The files of a page in one request. What it doesn't give, the crawl asks for project by project. */
function filesOfPage(gitlab: GitLab, crawl: Crawl, page: Project[], timeUp: () => Stop | null): Map<number, string[] | null> | Stop {
  const none = new Map<number, string[] | null>();
  if (page[0]!.id <= (crawl.oneByOneTo ?? 0)) return none;
  try {
    return gitlab.manyRootFiles(page);
  } catch (e) {
    const stops = e instanceof GitLabRefused ? [0, 401, 429].includes(e.status)
      : !isAddonError(e) || e.code === ErrorCode.RATE_LIMITED || e.code === ErrorCode.PERMISSION_DENIED;
    if (stops) return whyStopped(e);
    // With little time left it may just have been cut short: the next run tries the page again.
    const late = timeUp();
    if (late !== null) return late;
    crawl.oneByOneTo = page[page.length - 1]!.id;
    saveCrawl(crawl);
    ctx.log.warn('reading a page project by project', { from: page[0]!.id, to: crawl.oneByOneTo, error: (e as Error).message });
    return none;
  }
}

export function crawlOn(settings: Settings, started = Date.now()): SyncResult {
  const deadline = started + LIMITS.syncSeconds * 1000 - SPARE_MS;
  const gitlab = new GitLab(settings, deadline);
  const source = `${settings.url}#${settings.group}`;

  let crawl = readCrawl();
  if (crawl === null || crawl.source !== source) {
    crawl = { source, startedAt: new Date(started).toISOString(), after: 0, seen: 0, skipped: [], removing: false, removed: 0 };
    seen.write(new Set());
    saveCrawl(crawl);
  }

  let changed = 0;
  let failedInARow = 0;
  let stop: Stop | null = null;
  let stuckOn: number | undefined;
  const timeUp = (): Stop | null => (Date.now() >= deadline ? { failed: false, message: 'the time for this run is used up' } : null);

  while (!crawl.removing && stop === null) {
    stop = timeUp();
    if (stop !== null) break;
    const page = ask(() => gitlab.projects(crawl!.after, PAGE));
    if (!('value' in page)) { stop = page; break; }
    if (page.value.length === 0) {
      // An empty group can be a token that lost its rights. Removing everything on that is worse
      // than keeping entities of projects that are gone.
      if (crawl.seen === 0 && known.read().size > 0) {
        return { success: false, message: 'GitLab lists no projects in this group. Nothing was removed: check the token and the group' };
      }
      crawl.removing = true;
      saveCrawl(crawl);
      break;
    }

    stop = timeUp();
    if (stop !== null) break;
    const lists = filesOfPage(gitlab, crawl, page.value, timeUp);
    if (!(lists instanceof Map)) { stop = lists; break; }

    const batch: Read[] = [];
    for (const project of page.value) {
      const listed = lists.get(project.id);
      if (listed === undefined) stop = timeUp();
      if (stop !== null) break;
      if (isDeleted(project)) {
        batch.push({ project, entity: null, deleted: true });
        continue;
      }
      const files = listed !== undefined ? { value: listed } : ask(() => gitlab.rootFiles(project));
      if ('value' in files) {
        failedInARow = 0;
        batch.push({ project, entity: files.value === null ? null : toEntity(project, files.value) });
        if (files.value === null) skip(crawl, project, NOT_ALLOWED);
        continue;
      }
      const again = crawl.stuckOn === project.id;
      failedInARow += 1;
      if (files.gitlabFailed === undefined || (!again && (files.gitlabFailed === 'all' || failedInARow >= MOST_FAILED_IN_A_ROW))) {
        stop = files;
        if (files.gitlabFailed !== undefined) stuckOn = project.id;
        break;
      }
      batch.push({ project, entity: null });
      skip(crawl, project, files.message);
    }
    changed += keep(crawl, batch);
  }

  if (!crawl.removing) {
    if (stuckOn !== crawl.stuckOn) {
      crawl.stuckOn = stuckOn;
      saveCrawl(crawl);
    }
    const message = `${crawl.seen} projects so far: ${stop?.message ?? 'stopped'}`;
    return { success: stop?.failed !== true, itemsSynced: changed, message };
  }
  return { ...removeGone(crawl, deadline), itemsSynced: changed };
}

/** Write what was read and move the crawl past it. Returns how many entities changed. */
function keep(crawl: Crawl, batch: Read[]): number {
  if (batch.length === 0) return 0;
  const alive = batch.filter(b => b.deleted !== true);
  const ids = alive.map(b => b.project.id);
  const before = known.read();
  if (ids.some(id => !before.has(id))) known.write(new Set([...before, ...ids]));

  // Files that can't be read say nothing about a project the catalog has. A new one starts without them.
  const wanted = alive.flatMap(({ project, entity }) =>
    entity !== null ? [{ project, entity }] : before.has(project.id) ? [] : [{ project, entity: toEntity(project, []) }],
  );
  const result = ctx.entities.upsertMany(wanted.map(w => w.entity));
  for (const f of result.failed) {
    if (f.code === ErrorCode.INTERNAL) throw new Error(`Shoehorn didn't store ${f.serviceId}: ${f.error}`);
    skip(crawl, wanted[f.index]!.project, f.error);
  }
  seen.write(new Set([...seen.read(), ...ids]));
  crawl.after = batch[batch.length - 1]!.project.id;
  crawl.seen += ids.length;
  saveCrawl(crawl);
  return result.created + result.updated;
}

/** Remove what the crawl didn't meet, over as many runs as it takes. */
function removeGone(crawl: Crawl, deadline: number): SyncResult {
  const met = seen.read();
  const left = known.read();
  const gone = [...left].filter(id => !met.has(id));
  while (gone.length > 0) {
    let removed = 0;
    while (removed < REMOVED_AT_A_TIME && gone.length > 0 && Date.now() < deadline) {
      const id = gone.pop()!;
      remove(id);
      left.delete(id);
      removed += 1;
    }
    if (removed === 0) {
      return { success: true, message: `Crawled ${crawl.seen} projects, removed ${crawl.removed} so far: the time for this run is used up` };
    }
    known.write(left);
    crawl.removed += removed;
    saveCrawl(crawl);
  }
  known.write(met);
  const finished: Finished = {
    source: crawl.source, startedAt: crawl.startedAt, finishedAt: new Date().toISOString(),
    projects: crawl.seen, removed: crawl.removed, skipped: crawl.skipped,
  };
  ctx.state.set('finished', finished);
  // Last: until this is gone, a run that stopped in between comes back here and does it again.
  ctx.state.delete('crawl');
  return { success: true, message: `Crawled ${crawl.seen} projects, removed ${crawl.removed}, skipped ${crawl.skipped.length}` };
}

/** Remove a project's entity. One that isn't there is fine. */
export function remove(project: number): void {
  try {
    ctx.entities.delete(entityId(project));
  } catch (e) {
    if (!(isAddonError(e) && e.code === ErrorCode.NOT_FOUND)) throw e;
  }
}
