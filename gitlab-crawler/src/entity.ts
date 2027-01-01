/** What a GitLab project looks like in the catalog. */
import { LIMITS, type AddonEntityInput, type WritableEntityType } from '@shoehorn-dev/addon-sdk/backend';
import type { Project } from './gitlab.js';

// The project's number, so a rename or a move changes the entity in place.
export const entityId = (project: number): string => `gitlab-crawler:${project}`;

const LANGUAGES: Array<[file: string, language: string]> = [
  ['go.mod', 'go'],
  ['package.json', 'javascript'],
  ['pyproject.toml', 'python'],
  ['requirements.txt', 'python'],
  ['pom.xml', 'java'],
  ['Cargo.toml', 'rust'],
];
const SITES = ['mkdocs.yml', 'hugo.toml', 'docusaurus.config.js', 'astro.config.mjs'];

export function kindOf(files: string[]): { type: WritableEntityType; language?: string } {
  const language = LANGUAGES.find(([file]) => files.includes(file))?.[1];
  const type = SITES.some(f => files.includes(f)) ? 'website'
    : files.includes('Dockerfile') ? 'service'
    : language !== undefined ? 'library'
    : 'component';
  return language === undefined ? { type } : { type, language };
}

/** How many bytes of UTF-8 one character takes. */
function bytesOf(character: string): number {
  const code = character.codePointAt(0)!;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/** The first of a list that fit in so many bytes of JSON together. */
export function fitting<T>(list: T[], bytes: number): T[] {
  let left = bytes;
  return list.filter(item => {
    for (const character of JSON.stringify(item)) left -= bytesOf(character);
    left -= 1; // the comma
    return left >= 0;
  });
}

/** The start of a text that fits in so many bytes of UTF-8, cut between characters. */
export function cut(text: string, bytes: number): string {
  let used = 0;
  let end = 0;
  for (const character of text) {
    used += bytesOf(character);
    if (used > bytes) return text.slice(0, end);
    end += character.length;
  }
  return text;
}

export function toEntity(project: Project, files: string[]): AddonEntityInput {
  const { type, language } = kindOf(files);
  const tags = ['gitlab', language, project.visibility, ...(project.topics ?? [])]
    .filter((t): t is string => typeof t === 'string' && t !== '' && t.length <= LIMITS.entityLabelLength);
  return {
    serviceId: entityId(project.id),
    // Two groups can each have a project called api: the path tells them apart.
    name: cut(project.path_with_namespace, LIMITS.entityNameBytes),
    type,
    lifecycle: project.archived ? 'deprecated' : 'production',
    description: cut(project.description ?? '', LIMITS.entityDescriptionBytes),
    owner: cut(project.namespace.full_path, LIMITS.entityOwnerLength),
    tags: [...new Set(tags)].slice(0, LIMITS.entityTags),
    links: [
      { name: 'Repository', url: project.web_url },
      { name: 'Pipelines', url: `${project.web_url}/-/pipelines` },
    ],
  };
}
