/**
 * What the crawl keeps between runs.
 *
 * A run can stop between any two calls, so the order of the writes matters: a project is in
 * `known` before its entity is written, and the place in the crawl moves only after that.
 */

export interface Skipped {
  project: number;
  path: string;
  reason: string;
}

export interface Crawl {
  /** The GitLab and group this crawl is of. Another one starts over. */
  source: string;
  startedAt: string;
  /** The last project done: the crawl goes on with the next higher id. */
  after: number;
  seen: number;
  skipped: Skipped[];
  /** All projects are read, and what is gone is being removed. */
  removing: boolean;
  /** How many are removed so far. */
  removed: number;
  /** The project whose files stopped the last run. The next one tries it once more and goes on without it. */
  stuckOn?: number;
  /** Up to this project the files are read one by one: the request for all of that page failed. */
  oneByOneTo?: number;
}

export interface Finished {
  source: string;
  startedAt: string;
  finishedAt: string;
  projects: number;
  removed: number;
  skipped: Skipped[];
}

export const MOST_SKIPPED_KEPT = 100;
/** One value holds 64 KB, and a read's answer holds two such lists. */
export const SKIPPED_BYTES = 30_000;

// 64 KB of JSON holds about 6,000 ids. 5,000 leaves room.
const IDS_PER_KEY = 5000;
const MOST_KEYS = 20;

/** A list of project ids that can be longer than one value. */
export class IdList {
  constructor(private readonly name: string) {}

  read(): Set<number> {
    const parts = ctx.state.get<number>(`${this.name}:parts`) ?? 0;
    const ids = new Set<number>();
    for (let i = 0; i < parts; i++) for (const id of ctx.state.get<number[]>(`${this.name}:${i}`) ?? []) ids.add(id);
    return ids;
  }

  write(ids: Set<number>): void {
    const all = [...ids].sort((a, b) => a - b);
    const parts = Math.ceil(all.length / IDS_PER_KEY);
    if (parts > MOST_KEYS) throw new Error(`This group has more than ${IDS_PER_KEY * MOST_KEYS} projects`);
    const before = ctx.state.get<number>(`${this.name}:parts`) ?? 0;
    for (let i = 0; i < parts; i++) ctx.state.set(`${this.name}:${i}`, all.slice(i * IDS_PER_KEY, (i + 1) * IDS_PER_KEY));
    // The count last: until then a reader sees the old length, and an id too many does no harm.
    ctx.state.set(`${this.name}:parts`, parts);
    for (let i = parts; i < before; i++) ctx.state.delete(`${this.name}:${i}`);
  }
}

/** Projects with an entity in the catalog, or about to get one. */
export const known = new IdList('known');
/** Projects this crawl met. */
export const seen = new IdList('seen');
/** Projects this crawl met whose README's copy stays: it was written, or GitLab didn't let us look. */
export const withReadme = new IdList('readme');

/** The crawl under way. One that a version before 0.2.0 started has no `removed`. */
export function readCrawl(): Crawl | null {
  const crawl = ctx.state.get<Crawl>('crawl');
  return crawl === null ? null : { ...crawl, removed: crawl.removed ?? 0 };
}
export const saveCrawl = (crawl: Crawl): void => ctx.state.set('crawl', crawl);
export const readFinished = (): Finished | null => ctx.state.get<Finished>('finished');
