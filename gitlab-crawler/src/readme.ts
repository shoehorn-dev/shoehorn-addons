/** The copy of a project's README that search finds. */
import { ErrorCode, LIMITS, isAddonError, type AddonDocInput } from '@shoehorn-dev/addon-sdk/backend';
import { cut, entityId } from './entity.js';
import type { GitLab, Project } from './gitlab.js';

// The project's number, as for its entity.
const docId = (project: number): string => String(project);

function toDoc(project: Project, text: string): AddonDocInput {
  return {
    id: docId(project.id),
    title: `${cut(project.path_with_namespace, LIMITS.docTitleLength - 7)} README`,
    body: text,
    url: `${project.web_url}/-/blob/HEAD/README.md`,
    category: 'readme',
    entities: [entityId(project.id)],
  };
}

export interface Refused {
  project: Project;
  reason: string;
}

/** The README's text, null without one. One that is too large to fetch is too large to copy: `refused` says so. */
export function readReadme(gitlab: GitLab, project: Project): { text: string | null; refused?: Refused } {
  try {
    return { text: gitlab.readme(project) };
  } catch (e) {
    if (!isAddonError(e) || e.code !== ErrorCode.RESPONSE_TOO_LARGE) throw e;
    return { text: null, refused: { project, reason: `README: ${e.message}` } };
  }
}

// What a document takes of a call's bytes, at most: what it names counts too, and a character of a JavaScript string
// is up to 3 bytes.
const size = (doc: AddonDocInput): number => 3 * [doc.body, ...(doc.entities ?? [])].reduce((sum, text) => sum + text.length, 0);

/** Write these READMEs. Returns how many changed, and the ones Shoehorn refused. */
export function writeReadmes(readmes: Array<{ project: Project; text: string }>): { changed: number; refused: Refused[] } {
  let changed = 0;
  const refused: Refused[] = [];
  const docs = readmes.map(r => toDoc(r.project, r.text));
  for (let start = 0; start < docs.length; ) {
    let end = start;
    let bytes = 0;
    do bytes += size(docs[end++]!);
    while (end < docs.length && bytes + size(docs[end]!) <= LIMITS.docBatchBytes);
    const result = ctx.docs.upsertMany(docs.slice(start, end));
    for (const f of result.failed) {
      const { project } = readmes[start + f.index]!;
      if (f.code === ErrorCode.INTERNAL) throw new Error(`Shoehorn didn't store the README of ${project.path_with_namespace}: ${f.error}`);
      refused.push({ project, reason: `README: ${f.error}` });
    }
    changed += result.created + result.updated;
    start = end;
  }
  return { changed, refused };
}

/** Delete the copy of a project's README. Says whether there was one. */
export function removeReadme(project: number): boolean {
  try {
    ctx.docs.delete(docId(project));
    return true;
  } catch (e) {
    if (isAddonError(e) && e.code === ErrorCode.NOT_FOUND) return false;
    throw e;
  }
}

/** Delete every copy but these projects'. False when the time is up before that is done. */
export function removeOtherReadmes(stay: Set<number>, deadline: number): boolean {
  let after: string | undefined;
  do {
    if (Date.now() >= deadline) return false;
    const page = ctx.docs.listMine({ after, limit: LIMITS.docListMax });
    for (const { id } of page.documents) {
      if (stay.has(Number(id))) continue;
      if (Date.now() >= deadline) return false;
      removeReadme(Number(id));
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  return true;
}
