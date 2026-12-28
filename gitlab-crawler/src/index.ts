/**
 * GitLab Crawler: puts the projects of a GitLab group and its subgroups in the catalog.
 *
 * sync crawls, over as many runs as it takes. handleRoute answers how far it is, and
 * handleWebhook reads one project again without waiting for the crawl.
 */
import { ErrorCode, isAddonError } from '@shoehorn-dev/addon-sdk/backend';
import type { RouteRequest, RouteResponse, SyncResult, WebhookRequest, WebhookResponse } from '@shoehorn-dev/addon-sdk/backend';
import { crawlOn, remove } from './crawl.js';
import { toEntity } from './entity.js';
import { GitLab, GitLabRefused, isDeleted, readSettings } from './gitlab.js';
import { known, readCrawl, readFinished } from './memory.js';

export function sync(): SyncResult {
  const settings = readSettings();
  if (typeof settings === 'string') return { success: false, message: settings };
  return crawlOn(settings);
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
    // Only the crawl writes the list of known projects: ctx.state can't add to a value that a
    // running sync is changing too. A new project waits for the crawl.
    if (!known.read().has(id)) return { status: 202, body: { project: id, result: 'new, the next crawl adds it' } };
    const { status } = ctx.entities.upsert(toEntity(project, gitlab.rootFiles(id)));
    return { status: 200, body: { project: id, result: status } };
  } catch (e) {
    if (e instanceof GitLabRefused) return { status: 502, body: { error: e.message } };
    if (isAddonError(e) && (e.code === ErrorCode.UPSTREAM || e.code === ErrorCode.PERMISSION_DENIED)) return { status: 502, body: { error: e.message } };
    throw e;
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
