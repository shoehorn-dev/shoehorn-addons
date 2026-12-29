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
  visibility?: string;
  topics?: string[];
  default_branch?: string | null;
  namespace: { full_path: string };
}

export const isDeleted = (project: Project): boolean => typeof project.marked_for_deletion_on === 'string';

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

  /** The names in the root of the repository. None for an empty or switched off repository. */
  rootFiles(id: number): string[] {
    const answer = this.get<Array<{ name: string }>>(`/projects/${id}/repository/tree?per_page=100`);
    if (answer.status === 404 || answer.status === 403) return [];
    return this.checked(answer).map(f => f.name);
  }

  private ok<T>(path: string): T {
    return this.checked(this.get<T>(path));
  }

  private get<T>(path: string): HttpResponse<T> {
    // A request that outlasts the run ends it as timed out, and that counts against the addon.
    const left = (this.deadline - Date.now()) / 1000;
    try {
      return ctx.http.request<T>('GET', `${this.settings.url}/api/v4${path}`, {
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
