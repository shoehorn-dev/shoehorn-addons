/** What people and AI agents can ask this addon. The manifest names the same two reads. */
import { ErrorCode, isAddonError } from '@shoehorn-dev/addon-sdk/backend';
import { entityId, fitting } from './entity.js';
import { GitLab, gitlabFailure, readSettings, sourceOf } from './gitlab.js';
import { known, readCrawl, readFinished, SKIPPED_BYTES } from './memory.js';

const isTooLarge = (e: unknown): boolean => isAddonError(e) && e.code === ErrorCode.RESPONSE_TOO_LARGE;

/** GitLab sends whole descriptions, and an addon gets at most 1 MB in one answer. */
function waitingLongest(gitlab: GitLab, project: number | undefined): ReturnType<GitLab['openMergeRequests']> {
  try {
    return gitlab.openMergeRequests(50, project);
  } catch (e) {
    if (!isTooLarge(e)) throw e;
    return gitlab.openMergeRequests(10, project);
  }
}

/** Asks GitLab now, so the answer is newer than the catalog. */
export function openMergeRequests(project: string | undefined): unknown {
  const settings = readSettings();
  if (typeof settings === 'string') return { error: settings };
  let id: number | undefined;
  if (project) {
    // Until a crawl of this group has ended, the known projects can be another GitLab's.
    if (readFinished()?.source !== sourceOf(settings)) return { error: "This GitLab group hasn't been crawled to the end yet. Ask without a project, or try again after the crawl" };
    // Only a project the crawl put in the catalog: the token may see others, and those aren't for everyone to ask about.
    id = [...known.read()].find(k => project === String(k) || project === entityId(k));
    if (id === undefined) return { error: `No project ${project} in the catalog. Use the number at the end of its Shoehorn id, as in gitlab-crawler:12` };
  }
  try {
    const { found, more } = waitingLongest(new GitLab(settings, Date.now() + 12_000), id);
    return {
      mergeRequests: found.map(m => ({
        id: m.references.full,
        title: m.title,
        author: m.author?.username ?? null,
        draft: m.draft,
        conflicts: ['unchecked', 'checking'].includes(m.merge_status) ? null : m.has_conflicts,
        openedAt: m.created_at,
        updatedAt: m.updated_at,
        url: m.web_url,
      })),
      more,
    };
  } catch (e) {
    // What a read throws stays in the addon's log. Whoever asked gets this message.
    const error = isTooLarge(e) ? `GitLab's answer was over 1 MB, even for 10 merge requests${id === undefined ? '. Ask for one project' : ''}` : gitlabFailure(e);
    if (error === undefined) throw e;
    // Whoever can mend it reads the log, and isn't always the one who asked.
    ctx.log.warn(`open-merge-requests: ${error}`);
    return { error };
  }
}

export function skippedProjects(): unknown {
  const last = readFinished();
  const now = readCrawl();
  return {
    crawledAt: last?.finishedAt ?? null,
    skipped: fitting(last?.skipped ?? [], SKIPPED_BYTES),
    crawling: now && { startedAt: now.startedAt, skipped: fitting(now.skipped, SKIPPED_BYTES) },
  };
}
