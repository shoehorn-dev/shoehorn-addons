/** The part of GitLab's API the crawler reads. */
import { ErrorCode, isAddonError, type HttpResponse } from '@shoehorn-dev/addon-sdk/backend';

export interface Project {
  id: number;
  name: string;
  path_with_namespace: string;
  description: string | null;
  web_url: string;
  archived: boolean;
  /** Set on a project that is deleted and waits for GitLab to remove it. */
  marked_for_deletion_on?: string | null;
  empty_repo?: boolean;
  /** `disabled` when the project has its repository switched off. */
  repository_access_level?: string;
  visibility?: string;
  topics?: string[];
  default_branch?: string | null;
  namespace: { full_path: string };
}

export interface MergeRequest {
  title: string;
  /** `full` is `group/project!12`. */
  references: { full: string };
  /** null when the account is gone. */
  author: { username: string } | null;
  draft: boolean;
  /** false as well while GitLab hasn't looked, which `merge_status` says. */
  has_conflicts: boolean;
  merge_status: string;
  created_at: string;
  updated_at: string;
  web_url: string;
}

/** What a repository has in its root. */
export interface Root {
  names: string[];
  /** The README's text, `null` without one. Not set when it still has to be asked for. */
  readme?: string | null;
}

const README = 'README.md';
const NAMES_AT_MOST = 100;

/** A README with nothing in it is no README. */
const readmeText = (text: string | null | undefined): string | null => (text == null || text.trim() === '' ? null : text);

const hasNoFiles = (project: Project): boolean => project.empty_repo === true || project.repository_access_level === 'disabled';

export const isDeleted = (project: Project): boolean => typeof project.marked_for_deletion_on === 'string';

/** The file lists and READMEs of many projects in one request, for which the REST API has two requests each. */
const FILE_LISTS = `query($ids:[ID!]){projects(ids:$ids,first:100){nodes{id repository{empty blobs(paths:["${README}"]){nodes{rawTextBlob}} tree{trees(first:100){nodes{name}} blobs(first:100){nodes{name}}}}}}}`;

interface Names { nodes: Array<{ name: string }> }
interface Repository {
  empty: boolean;
  blobs?: { nodes: Array<{ rawTextBlob: string | null }> } | null;
  tree: { trees: Names; blobs: Names } | null;
}
interface FileLists {
  errors?: unknown[];
  data?: { projects?: { nodes: Array<{ id: string; repository: Repository | null }> } | null };
}

export const NOT_ALLOWED = "GitLab doesn't let the token read the files";

/** GitLab answered, and not with what was asked for. The message is for the admin. */
export class GitLabRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }

  /** The next request gets the same answer, whatever it asks for: no token, a wrong one, or too many requests. */
  get stopsAll(): boolean {
    return [0, 401, 429].includes(this.status);
  }
}

export const NOT_GITLAB = "GitLab's answer isn't what its API gives. Check gitlab_url, and a proxy in front of it";

/** GitLab gave no list of merge requests. The message is for whoever asked, who has no next crawl to wait for. */
function noMergeRequests(status: number, project: number | undefined): string | undefined {
  if (status === 429) return 'GitLab asked for fewer requests. Ask again in a minute';
  if (project === undefined) return undefined;
  if (status === 403) return `GitLab doesn't let the token read the merge requests of project ${project}. They may be switched off there, or the token lacks read_api`;
  if (status === 404) return `GitLab has no project ${project} any more, or the token can't see it`;
  return undefined;
}

/** What to tell people about a request GitLab refused or never answered, or undefined for a bug of ours. */
export function gitlabFailure(e: unknown): string | undefined {
  const theirs = e instanceof GitLabRefused || (isAddonError(e) && (e.code === ErrorCode.UPSTREAM || e.code === ErrorCode.PERMISSION_DENIED));
  return theirs ? (e as Error).message : undefined;
}

export interface Settings {
  url: string;
  group: string;
}

/** Which GitLab and group the crawl's memory is of. */
export const sourceOf = (settings: Settings): string => `${settings.url}#${settings.group}`;

/** The addon's settings, or what is missing from them. */
export function readSettings(): Settings | string {
  const url = ctx.config.get('gitlab_url').trim().replace(/\/+$/, '');
  const group = ctx.config.get('group_id').trim();
  if (url === '' || group === '') return 'Set gitlab_url and group_id first';
  if (!url.startsWith('https://')) return 'gitlab_url has to start with https://';
  // A path such as platform/backend would need %2F, which Shoehorn refuses under a path pattern.
  if (!/^\d+$/.test(group)) return "group_id has to be the group's number, not its path";
  return { url, group };
}

export class GitLab {
  constructor(private readonly settings: Settings, private readonly deadline: number) {}

  /** The projects of the group and its subgroups with an id over `after`, lowest first. */
  projects(after: number, count: number): Project[] {
    const query = `include_subgroups=true&with_shared=false&order_by=id&sort=asc&pagination=keyset&per_page=${count}&id_after=${after}`;
    return this.list(this.get<Project[]>(`/groups/${this.settings.group}/projects?${query}`));
  }

  /** One project, or null when it is gone or the token can't see it. */
  project(id: number): Project | null {
    const answer = this.get<Project>(`/projects/${id}`);
    return answer.status === 404 ? null : this.like(answer, body => typeof body?.id === 'number');
  }

  /** The open merge requests of the group, or of one project: the `count` that wait longest. GitLab then looks for conflicts where it hasn't yet. */
  openMergeRequests(count: number, project?: number): { found: MergeRequest[]; more: boolean } {
    const from = project === undefined ? `/groups/${this.settings.group}` : `/projects/${project}`;
    const answer = this.get<MergeRequest[]>(`${from}/merge_requests?state=opened&scope=all&order_by=created_at&sort=asc&with_merge_status_recheck=true&per_page=${count}`);
    const why = noMergeRequests(answer.status, project);
    if (why !== undefined) throw new GitLabRefused(answer.status, why);
    return { found: this.list(answer), more: (answer.headers['x-next-page'] ?? '') !== '' };
  }

  groupPath(): string {
    const answer = this.get<{ full_path: string }>(`/groups/${this.settings.group}?with_projects=false`);
    return this.like(answer, body => typeof body?.full_path === 'string').full_path;
  }

  /**
   * The root of the repository: no names when it is empty or switched off, and null when the token
   * may not read it. GitLab says that with 403 or 404, which isn't "no files".
   */
  root(project: Project): Root | null {
    if (hasNoFiles(project)) return { names: [], readme: null };
    const answer = this.get<Array<{ name: string }>>(`/projects/${project.id}/repository/tree?per_page=${NAMES_AT_MOST}`);
    if (answer.status === 404 || answer.status === 403) return null;
    const names = this.list(answer).map(f => f.name);
    return names.includes(README) || names.length >= NAMES_AT_MOST ? { names } : { names, readme: null };
  }

  /** The README's text, or null without one. */
  readme(project: Project): string | null {
    const answer = this.get<unknown>(`/projects/${project.id}/repository/files/${README}/raw?ref=HEAD`);
    if (answer.status === 404) return null;
    if (answer.status === 403) throw new GitLabRefused(403, NOT_ALLOWED);
    const text = this.checked(answer);
    // ctx.http parses an answer that happens to be JSON.
    return readmeText(typeof text === 'string' ? text : JSON.stringify(text));
  }

  /**
   * root for a page of projects, READMEs included. One that isn't in the answer has to be asked for by itself, and
   * without an answer all of them: one repository GitLab fails on can fail the whole request.
   */
  manyRoots(projects: Project[]): Map<number, Root | null> {
    const lists = new Map<number, Root | null>();
    const ids = projects.filter(p => !isDeleted(p) && !hasNoFiles(p)).map(p => `gid://gitlab/Project/${p.id}`);
    if (ids.length === 0) return lists;
    const answer = this.send<FileLists>('POST', '/api/graphql', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: FILE_LISTS, variables: { ids } }),
    });
    const { errors, data } = this.checked(answer) ?? {};
    if (errors !== undefined || !data?.projects) throw new GitLabRefused(500, "GitLab didn't give the files");
    for (const { id, repository } of data.projects.nodes) {
      const number = Number(id.slice(id.lastIndexOf('/') + 1));
      if (repository === null) lists.set(number, null);
      else if (repository.tree !== null) {
        const names = [...repository.tree.trees.nodes, ...repository.tree.blobs.nodes].map(f => f.name);
        lists.set(number, { names, readme: readmeText(repository.blobs?.nodes[0]?.rawTextBlob) });
      } else if (repository.empty) lists.set(number, { names: [], readme: null });
    }
    return lists;
  }

  private list<T>(answer: HttpResponse<T[]>): T[] {
    return this.like(answer, Array.isArray);
  }

  /** A sign-in page or a proxy's can come with 200 as well. */
  private like<T>(answer: HttpResponse<T>, fits: (body: T) => boolean): T {
    const body = this.checked(answer);
    if (!fits(body)) throw new GitLabRefused(answer.status, NOT_GITLAB);
    return body;
  }

  private get<T>(path: string): HttpResponse<T> {
    return this.send<T>('GET', `/api/v4${path}`);
  }

  private send<T>(method: 'GET' | 'POST', path: string, more: { headers?: Record<string, string>; body?: string } = {}): HttpResponse<T> {
    // A request that outlasts the run ends it as timed out, and that counts against the addon.
    const left = (this.deadline - Date.now()) / 1000;
    try {
      return ctx.http.request<T>(method, `${this.settings.url}${path}`, {
        ...more,
        secretHeaders: { 'PRIVATE-TOKEN': { secret: 'gitlab_token' } },
        timeout: Math.max(1, Math.min(10, left)),
      });
    } catch (e) {
      if (isAddonError(e) && e.code === ErrorCode.NOT_FOUND) throw new GitLabRefused(0, 'Set the gitlab_token secret first');
      throw e;
    }
  }

  private checked<T>(answer: HttpResponse<T>): T {
    const { status } = answer;
    if (status === 200) return answer.body;
    if (status === 401) throw new GitLabRefused(status, 'GitLab refused the token. Set gitlab_token to one that works');
    if (status === 403) throw new GitLabRefused(status, "The token isn't allowed to read this. It needs read_api");
    if (status === 404) throw new GitLabRefused(status, "GitLab has no such group, or the token can't see it");
    if (status === 429) throw new GitLabRefused(status, 'GitLab asked for fewer requests. The next run goes on');
    throw new GitLabRefused(status, `GitLab answered ${status}`);
  }
}
