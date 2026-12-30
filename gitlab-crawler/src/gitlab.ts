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

const hasNoFiles = (project: Project): boolean => project.empty_repo === true || project.repository_access_level === 'disabled';

export const isDeleted = (project: Project): boolean => typeof project.marked_for_deletion_on === 'string';

/** The file lists of many projects in one request, for which the REST API has one request each. */
const FILE_LISTS = 'query($ids:[ID!]){projects(ids:$ids,first:100){nodes{id repository{empty tree{trees(first:100){nodes{name}} blobs(first:100){nodes{name}}}}}}}';

interface Names { nodes: Array<{ name: string }> }
interface FileLists {
  errors?: unknown[];
  data?: { projects?: { nodes: Array<{ id: string; repository: { empty: boolean; tree: { trees: Names; blobs: Names } | null } | null }> } | null };
}

export const NOT_ALLOWED = "GitLab doesn't let the token read the files";

/** GitLab answered, and not with what was asked for. The message is for the admin. */
export class GitLabRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Settings {
  url: string;
  group: string;
}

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
    return this.ok<Project[]>(`/groups/${this.settings.group}/projects?${query}`);
  }

  /** One project, or null when it is gone or the token can't see it. */
  project(id: number): Project | null {
    const answer = this.get<Project>(`/projects/${id}`);
    return answer.status === 404 ? null : this.checked(answer);
  }

  groupPath(): string {
    return this.ok<{ full_path: string }>(`/groups/${this.settings.group}?with_projects=false`).full_path;
  }

  /**
   * The names in the root of the repository: none when it is empty or switched off, and null when
   * the token may not read it. GitLab says that with 403 or 404, which isn't "no files".
   */
  rootFiles(project: Project): string[] | null {
    if (hasNoFiles(project)) return [];
    const answer = this.get<Array<{ name: string }>>(`/projects/${project.id}/repository/tree?per_page=100`);
    if (answer.status === 404 || answer.status === 403) return null;
    return this.checked(answer).map(f => f.name);
  }

  /**
   * rootFiles for a page of projects. One that isn't in the answer has to be asked for by itself, and
   * without an answer all of them: one repository GitLab fails on can fail the whole request.
   */
  manyRootFiles(projects: Project[]): Map<number, string[] | null> {
    const lists = new Map<number, string[] | null>();
    const ids = projects.filter(p => !isDeleted(p) && !hasNoFiles(p)).map(p => `gid://gitlab/Project/${p.id}`);
    if (ids.length === 0) return lists;
    const answer = this.send<FileLists>('POST', '/api/graphql', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: FILE_LISTS, variables: { ids } }),
    });
    const { errors, data } = this.checked(answer);
    if (errors !== undefined || !data?.projects) throw new GitLabRefused(500, "GitLab didn't give the files");
    for (const { id, repository } of data.projects.nodes) {
      const number = Number(id.slice(id.lastIndexOf('/') + 1));
      if (repository === null) lists.set(number, null);
      else if (repository.tree !== null) lists.set(number, [...repository.tree.trees.nodes, ...repository.tree.blobs.nodes].map(f => f.name));
      else if (repository.empty) lists.set(number, []);
    }
    return lists;
  }

  private ok<T>(path: string): T {
    return this.checked(this.get<T>(path));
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
