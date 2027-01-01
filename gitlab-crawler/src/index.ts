/**
 * GitLab Crawler: puts the projects of a GitLab group and its subgroups in the catalog, and their
 * READMEs in search.
 *
 * sync crawls, over as many runs as it takes. handleRoute answers how far it is, handleWebhook
 * reads one project again without waiting for the crawl, and handleRead answers people and agents.
 */
import type { ReadRequest, RouteRequest, RouteResponse, SyncResult, WebhookRequest, WebhookResponse } from '@shoehorn-dev/addon-sdk/backend';
import { crawlOn, remove } from './crawl.js';
import { toEntity } from './entity.js';
import { GitLab, gitlabFailure, GitLabRefused, isDeleted, NOT_ALLOWED, readSettings } from './gitlab.js';
import { known, readCrawl, readFinished } from './memory.js';
import { readReadme, removeReadme, writeReadmes } from './readme.js';
import { openMergeRequests, skippedProjects } from './reads.js';

export function sync(): SyncResult {
  const settings = readSettings();
  const result = typeof settings === 'string' ? { success: false, message: settings } : crawlOn(settings);
  ctx.log[result.success ? 'info' : 'error']('sync ended', { changed: result.itemsSynced ?? 0, message: result.message });
  return result;
}

export function handleRoute(request: RouteRequest): RouteResponse {
  if (request.method !== 'GET') return { status: 405, body: { error: 'Only GET is served here' } };
  const crawl = readCrawl();
  const last = readFinished();
  if (request.path === '/progress') {
    return {
      status: 200,
      body: {
        crawling: crawl !== null,
        projectsSoFar: crawl?.seen ?? 0,
        startedAt: crawl?.startedAt ?? null,
        lastCrawl: last === null ? null : { finishedAt: last.finishedAt, projects: last.projects, removed: last.removed, skipped: last.skipped.length },
      },
    };
  }
  if (request.path === '/skipped') return { status: 200, body: { skipped: (crawl ?? last)?.skipped ?? [] } };
  return { status: 404, body: { error: 'Try /progress or /skipped' } };
}

/** Shoehorn only passes on the reads the manifest names. */
export function handleRead({ name, params }: ReadRequest): unknown {
  return name === 'open-merge-requests' ? openMergeRequests(params.project) : skippedProjects();
}

/** `{"project": 12}` with the event `project.changed` reads that project again. */
export function handleWebhook(delivery: WebhookRequest): WebhookResponse {
  if (delivery.event !== 'project.changed') return { status: 400, body: { error: 'Send the event project.changed' } };
  const id = projectId(delivery.body);
  if (id === null) return { status: 400, body: { error: 'Send {"project": <number>}' } };
  const settings = readSettings();
  if (typeof settings === 'string') return { status: 409, body: { error: settings } };

  const gitlab = new GitLab(settings, Date.now() + 12_000);
  try {
    const project = gitlab.project(id);
    if (project === null || isDeleted(project)) {
      remove(id);
      return { status: 200, body: { project: id, result: 'removed' } };
    }
    const group = gitlab.groupPath();
    if (!`${project.namespace.full_path}/`.startsWith(`${group}/`)) return { status: 404, body: { error: "That project isn't in the crawled group" } };
    // Only the crawl writes the list of known projects: it reads the whole list, over several keys,
    // and writes it back. A new project waits for the crawl.
    if (!known.read().has(id)) return { status: 202, body: { project: id, result: 'new, the next crawl adds it' } };
    const files = gitlab.root(project);
    if (files === null) throw new GitLabRefused(403, NOT_ALLOWED);
    const read = files.readme === undefined ? readReadme(gitlab, project) : { text: files.readme };
    const { status } = ctx.entities.upsert(toEntity(project, files.names));
    // A README that is new during a crawl which is past this project goes when that crawl ends, and
    // comes back with the next.
    const { changed, refused } = writeReadmes(read.text === null ? [] : [{ project, text: read.text }]);
    const [notCopied = read.refused] = refused;
    const removed = (read.text === null || notCopied !== undefined) && removeReadme(id);
    if (notCopied !== undefined) {
      ctx.log.warn('README not copied', { project: id, reason: notCopied.reason });
      return { status: 422, body: { project: id, error: notCopied.reason } };
    }
    return { status: 200, body: { project: id, result: status === 'unchanged' && (changed > 0 || removed) ? 'updated' : status } };
  } catch (e) {
    const error = gitlabFailure(e);
    if (error === undefined) throw e;
    ctx.log.warn('webhook failed', { project: id, error });
    return { status: 502, body: { error } };
  }
}

function projectId(body: string | undefined): number | null {
  try {
    const { project } = JSON.parse(body ?? '') as { project?: unknown };
    return typeof project === 'number' && Number.isInteger(project) && project > 0 ? project : null;
  } catch {
    return null;
  }
}
