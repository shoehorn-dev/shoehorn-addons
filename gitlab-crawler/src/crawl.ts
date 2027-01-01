/** The crawl: one group, over as many runs as it takes. */
import { ErrorCode, LIMITS, isAddonError, type AddonEntityInput, type SyncResult } from '@shoehorn-dev/addon-sdk/backend';
import { entityId, fitting, toEntity } from './entity.js';
import { GitLab, GitLabRefused, isDeleted, NOT_ALLOWED, sourceOf, type Project, type Root, type Settings } from './gitlab.js';
import { type Crawl, known, MOST_SKIPPED_KEPT, SKIPPED_BYTES, readCrawl, saveCrawl, seen, withReadme, type Finished } from './memory.js';
import { readReadme, removeOtherReadmes, removeReadme, writeReadmes } from './readme.js';

const PAGE = 25;
// What a run keeps back for its last write and its answer.
const SPARE_MS = 6000;

// This many repositories in a row that GitLab fails on is GitLab failing, not they.
const MOST_FAILED_IN_A_ROW = 3;
const REMOVED_AT_A_TIME = 50;

/**
 * A project as read. Without an entity it is deleted, or its files couldn't be read and what the
 * catalog has stays. The same goes for a README that isn't set; `null` is a project without one, or
 * with one that is too large.
 */
type Read = { project: Project; entity: AddonEntityInput | null; readme?: string | null; deleted?: boolean };

/** Why a run stopped before the crawl was done. */
type Stop = {
  failed: boolean;
  message: string;
  /** `one`: maybe this request only. `all`: GitLab is down, though that can look the same for one repository. */
  gitlabFailed?: 'one' | 'all';
};

function whyStopped(e: unknown): Stop {
  if (e instanceof GitLabRefused) {
    const gitlabFailed = e.stopsAll ? undefined : [502, 503, 504].includes(e.status) ? 'all' : 'one';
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
  const all = [...crawl.skipped, { project: project.id, path: project.path_with_namespace, reason }];
  crawl.skipped = fitting(all.slice(0, MOST_SKIPPED_KEPT), SKIPPED_BYTES);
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

/** The files and READMEs of a page in one request. What it doesn't give, the crawl asks for project by project. */
function filesOfPage(gitlab: GitLab, crawl: Crawl, page: Project[], timeUp: () => Stop | null): Map<number, Root | null> | Stop {
  const none = new Map<number, Root | null>();
  if (page[0]!.id <= (crawl.oneByOneTo ?? 0)) return none;
  try {
    return gitlab.manyRoots(page);
  } catch (e) {
    const stops = e instanceof GitLabRefused ? e.stopsAll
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
  const source = sourceOf(settings);

  let crawl = readCrawl();
  if (crawl === null || crawl.source !== source) {
    crawl = { source, startedAt: new Date(started).toISOString(), after: 0, seen: 0, skipped: [], removing: false, removed: 0 };
    seen.write(new Set());
    withReadme.write(new Set());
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
      const files = listed !== undefined ? { value: listed } : ask(() => gitlab.root(project));
      if ('value' in files) {
        failedInARow = 0;
        if (files.value === null) {
          batch.push({ project, entity: null });
          skip(crawl, project, NOT_ALLOWED);
          continue;
        }
        let { readme } = files.value;
        if (readme === undefined) {
          stop = timeUp();
          if (stop !== null) break;
          const asked = ask(() => readReadme(gitlab, project));
          if ('value' in asked) {
            readme = asked.value.text;
            if (asked.value.refused) skip(crawl, project, asked.value.refused.reason);
          } else {
            // Cut short by the end of the run: the next one starts with this project.
            stop = asked.gitlabFailed === undefined ? asked : timeUp();
            if (stop !== null) break;
            skip(crawl, project, `README: ${asked.message}`);
          }
        }
        batch.push({ project, entity: toEntity(project, files.value.names), readme });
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
  keepReadmes(crawl, alive);
  seen.write(new Set([...seen.read(), ...ids]));
  crawl.after = batch[batch.length - 1]!.project.id;
  crawl.seen += ids.length;
  saveCrawl(crawl);
  return result.created + result.updated;
}

/** Write the READMEs. The copy of one that Shoehorn refuses is old, so it goes with those of projects without one. */
function keepReadmes(crawl: Crawl, alive: Read[]): void {
  const { refused } = writeReadmes(alive.flatMap(({ project, readme }) => (typeof readme === 'string' ? [{ project, text: readme }] : [])));
  for (const { project, reason } of refused) skip(crawl, project, reason);
  const gone = new Set(refused.map(r => r.project.id));
  const stay = alive.filter(({ project, readme }) => readme !== null && !gone.has(project.id)).map(r => r.project.id);
  if (stay.length > 0) withReadme.write(new Set([...withReadme.read(), ...stay]));
}

/** Remove what the crawl didn't meet, over as many runs as it takes. */
function removeGone(crawl: Crawl, deadline: number): SyncResult {
  const met = seen.read();
  const left = known.read();
  const gone = [...left].filter(id => !met.has(id));
  const timeUp = (): SyncResult => ({ success: true, message: `Crawled ${crawl.seen} projects, removed ${crawl.removed} so far: the time for this run is used up` });
  while (gone.length > 0) {
    let removed = 0;
    while (removed < REMOVED_AT_A_TIME && gone.length > 0 && Date.now() < deadline) {
      const id = gone.pop()!;
      removeEntity(id);
      left.delete(id);
      removed += 1;
    }
    if (removed === 0) return timeUp();
    known.write(left);
    crawl.removed += removed;
    saveCrawl(crawl);
  }
  if (!removeOtherReadmes(withReadme.read(), deadline)) return timeUp();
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

/** Remove a project from the catalog and its README from search. */
export function remove(project: number): void {
  removeReadme(project);
  removeEntity(project);
}

/** Remove a project's entity. One that isn't there is fine. */
function removeEntity(project: number): void {
  try {
    ctx.entities.delete(entityId(project));
  } catch (e) {
    if (!(isAddonError(e) && e.code === ErrorCode.NOT_FOUND)) throw e;
  }
}
