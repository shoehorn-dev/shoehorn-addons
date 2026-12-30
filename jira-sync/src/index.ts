/**
 * Jira Sync: a Shoehorn addon that keeps one Jira project's issues in the catalog.
 *
 * Shoehorn calls `sync` on the schedule in manifest.json and `handleRoute` for requests to
 * /api/v1/addons/jira-sync/... . `ctx` is Shoehorn's API inside the sandbox, and its calls are
 * synchronous.
 *
 * It is written to be read next to your own addon. The parts worth copying:
 * - A sync is one pass over the source, and a pass can take several runs. What the next run
 *   needs is in ctx.state (`Pass`), written so that a run can stop between any two calls.
 * - A request gets no more time than the run has left, and a page that fails is asked for again
 *   with half as many issues.
 * - A failure that is the other side's (settings missing, Jira refusing the token, Jira down) is
 *   returned as `success: false` with a message an admin can act on. Only a bug is thrown. A ctx
 *   error is the other side's only where the call was a request to it: see `jiraFailure`.
 * - Entities whose issue is gone from Jira are deleted at the end of a pass.
 * - The route answers from what the last sync saved. It never calls Jira.
 */
import { ErrorCode, LIMITS, isAddonError } from '@shoehorn-dev/addon-sdk/backend';
import type { AddonEntityInput, RouteRequest, RouteResponse, SyncResult } from '@shoehorn-dev/addon-sdk/backend';

interface JiraIssue {
  key?: unknown;
  fields?: {
    summary?: string;
    // Jira Cloud's v3 API returns this as Atlassian Document Format, not as text.
    description?: unknown;
    status?: { name?: string };
    priority?: { name?: string };
    issuetype?: { name?: string };
    assignee?: { displayName?: string };
    updated?: string;
  };
}

/** One page of Jira's search. There is no total, and `nextPageToken` is there while there is more. */
interface JiraPage {
  issues: JiraIssue[];
  nextPageToken?: string;
}

interface JiraConfig {
  baseUrl: string;
  email: string;
  project: string;
}

/** How far the pass over the project has come. Kept in ctx.state between runs. */
interface Pass {
  /**
   * `fetch`: reading Jira's pages. `clean`: every page is read, and what is gone gets deleted.
   * `done`: the pass is over, and only its `seen:<n>` keys are left to drop.
   */
  phase: 'fetch' | 'clean' | 'done';
  /** The site and the project the pass reads. With other settings its token and `seen` mean nothing. */
  source: string;
  /** Jira's token for the next page. None on the first page. */
  token?: string;
  /** How many issues the next page asks for. See `nextPage`. */
  size: number;
  /** How many `seen:<n>` keys hold the issue keys this pass has seen. */
  chunks: number;
  /** Issues written so far in this pass. */
  synced: number;
  /** The project has more issues than the pass can remember, so it can't say which are gone. */
  tooMany?: boolean;
  /** The last of this addon's entities the cleaning has looked at, once a run had to stop in it. */
  cleanAfter?: string;
  /** Entities the cleaning of this pass has removed so far. */
  removed?: number;
}

/** What the widget shows of one issue. */
interface IssueSummary {
  key: string;
  summary: string;
  issueType: string;
  priority: string;
  status: string;
  assignee: string;
  updated: string;
  jiraUrl: string;
}

interface Recent {
  syncedAt: string;
  issues: IssueSummary[];
}

const SUMMARY_FIELDS = 'summary,status,issuetype,priority,assignee,updated';
/** How many issues the widget shows. */
const RECENT_ISSUES = 50;
/** Issue keys under one `seen:<n>` state key: well inside LIMITS.stateValueBytes. */
const SEEN_PER_KEY = 2000;
/** How many such keys there is room for next to `pass` and `recent`. */
const MOST_CHUNKS = LIMITS.stateKeys - 2;
/** How many refused entities a run lists before it only counts them. */
const MOST_ERRORS = 20;
/** How long before Shoehorn ends the run its last request has to be over, to save the place and report. */
const SECONDS_TO_REPORT = 3;

/** What a run has done so far. */
interface Run {
  written: number;
  inPass: number;
  errors: string[];
}

/** The run's time, as two moments. */
interface Clock {
  /** After this the run starts no new page: what is left is for the one under way. */
  deadline: number;
  /** A request has to be over by now. */
  lastAnswer: number;
}

/** A failure that isn't this addon's: it ends the run with `success: false` and this message. */
class Reported extends Error {}

// --- Sync ---

export function sync(): SyncResult {
  const run: Run = { written: 0, inPass: 0, errors: [] };
  const started = Date.now();
  const clock: Clock = {
    deadline: started + (LIMITS.syncSeconds * 1000 * 2) / 3,
    lastAnswer: started + (LIMITS.syncSeconds - SECONDS_TO_REPORT) * 1000,
  };
  try {
    return runPass(readConfig(), clock, run);
  } catch (e) {
    if (isAddonError(e) && e.code === ErrorCode.RATE_LIMITED) {
      // Out of calls for now. What is saved is where the next run starts.
      return paused(run, 'The pass goes on in the next run.');
    }
    const message = reportable(e);
    if (message === undefined) throw e; // a bug: let Shoehorn count it
    ctx.log.warn(message);
    // What the run did before it failed still happened: the next run goes on after it.
    return result(run, message, false);
  }
}

function runPass(config: JiraConfig, clock: Clock, run: Run): SyncResult {
  const source = config.baseUrl + ' ' + config.project;
  let pass = ctx.state.get<Pass>('pass');
  if (pass !== null && pass.phase === 'done') {
    // The run that finished this pass stopped before it had dropped all of it.
    drop(pass);
    pass = null;
  } else if (pass !== null && pass.source !== source) {
    // The settings changed in the middle of the pass.
    forget(pass);
    pass = null;
  }
  if (pass === null) {
    saveRecent(config, clock);
    pass = { phase: 'fetch', source, size: LIMITS.entityBatch, chunks: 0, synced: 0 };
  }
  run.inPass = pass.synced;

  while (pass.phase === 'fetch') {
    if (Date.now() >= clock.deadline) return paused(run, 'The pass goes on in the next run.');

    const response = nextPage(config, clock, pass);
    if (response.status === 400 && pass.token !== undefined) {
      // Page tokens expire. Without this one there is no way on, only a new pass.
      forget(pass);
      throw new Reported('Jira refused the saved page position. The next run starts the pass over.');
    }
    const found = pageOf(response);

    const written = writeIssues(config, found.issues, run.errors);
    pass = remember(pass, found.issues);
    pass.synced += written;
    run.written += written;
    run.inPass = pass.synced;
    // The page worked, so the next one may be larger again.
    pass.size = Math.min(pass.size * 2, LIMITS.entityBatch);
    if (found.nextPageToken !== undefined) {
      pass.token = found.nextPageToken;
    } else {
      // The pass is only saved as read to the end once Jira has confirmed it. Until then the next
      // run reads this page again, which writes nothing twice.
      if (Date.now() >= clock.lastAnswer) return paused(run, 'The pass goes on in the next run.');
      confirmAccess(config, clock, pass);
      pass = { ...pass, phase: 'clean', token: undefined };
    }
    ctx.state.set('pass', pass);
  }

  if (pass.tooMany) {
    forget(pass);
    throw new Reported(config.project + ' has more than ' + MOST_CHUNKS * SEEN_PER_KEY + ' issues, which is more than this addon can compare with the catalog. Synced ' + count(pass.synced, 'issue') + ' and removed nothing.');
  }
  if (pass.chunks === 0) {
    if (ctx.entities.listMine({ limit: 1 }).entities.length > 0) {
      // The account sees the project and no issue in it: the project was emptied, or the account may
      // no longer see its issues. Keeping issues that are gone does less harm than removing them all.
      forget(pass);
      throw new Reported('Jira lists no issues in ' + config.project + ', and the catalog has issues from before. Nothing was removed: check the project and what the Jira account may see. If the project really is empty, uninstall the addon to remove them.');
    }
    keepRecent([]);
  }
  const removed = removeWhatIsGone(pass, clock.deadline);
  if (removed === undefined) return paused(run, 'Removing the issues that are gone from Jira goes on in the next run.', false);
  forget(pass);

  let message = 'Synced ' + count(pass.synced, 'issue');
  message += removed === 0 ? '.' : ' and removed ' + removed + ' that ' + (removed === 1 ? 'is' : 'are') + ' no longer in Jira.';
  ctx.log.info(message);
  return result(run, message);
}

/** The run stops here and the pass goes on next time. */
function paused(run: Run, what: string, soFar = true): SyncResult {
  const message = 'Synced ' + count(run.inPass, 'issue') + (soFar ? ' so far. ' : '. ') + what;
  ctx.log.info(message);
  return result(run, message);
}

/** A run in which Shoehorn refused every issue didn't work, whatever Jira answered. */
function result(run: Run, message: string, success = run.written > 0 || run.errors.length === 0): SyncResult {
  const out: SyncResult = { success, itemsSynced: run.written, message };
  if (run.errors.length > 0) out.errors = run.errors;
  return out;
}

function count(n: number, noun: string): string {
  return n + ' ' + noun + (n === 1 ? '' : 's');
}

/** What an error means for the admin, when it is one this addon can't do anything about. */
function reportable(e: unknown): string | undefined {
  if (e instanceof Reported) return e.message;
  // INTERNAL means Shoehorn failed, whichever call threw it. That isn't a bug here, and it passes.
  if (isAddonError(e) && e.code === ErrorCode.INTERNAL) {
    return 'Shoehorn failed during the sync: ' + e.message + '. The next run tries again.';
  }
  return undefined;
}

/**
 * What a failed request to Jira means for the admin. Only a request is asked this: ctx.state,
 * ctx.entities and ctx.secrets throw the same codes, and from them they are a bug in this addon,
 * which no setting in Jira fixes. RATE_LIMITED and INTERNAL come back as they are: the run pauses
 * on the first, and the second is Shoehorn's whatever the call.
 */
function jiraFailure(e: unknown): unknown {
  if (!isAddonError(e)) return e;
  if (e.code === ErrorCode.UPSTREAM) return new Reported('The request to Jira failed: ' + e.message);
  if (e.code === ErrorCode.RESPONSE_TOO_LARGE) return new Reported("Jira's answer was too large to read: " + e.message);
  if (e.code === ErrorCode.PERMISSION_DENIED || e.code === ErrorCode.VALIDATION) {
    // The base URL isn't one the manifest allows, or isn't a URL at all.
    return new Reported('Shoehorn refused the request to Jira: ' + e.message);
  }
  return e;
}

// --- Settings ---

/** Whether the API token is set. The addon can't read it: the manifest ties it to Jira's hosts. */
const hasToken = (): boolean => ctx.secrets.list().includes('jira_api_token');

function readConfig(): JiraConfig {
  const config: JiraConfig = {
    baseUrl: ctx.config.get('jira_base_url').replace(/\/+$/, ''),
    email: ctx.config.get('jira_email'),
    project: ctx.config.get('jira_project').trim(),
  };
  const missing = [
    config.baseUrl === '' ? 'jira_base_url' : '',
    config.email === '' ? 'jira_email' : '',
    config.project === '' ? 'jira_project' : '',
    hasToken() ? '' : 'jira_api_token',
  ].filter(name => name !== '');
  if (missing.length > 0) {
    throw new Reported("Not set up yet. Missing in the addon's settings: " + missing.join(', ') + '.');
  }
  // The key goes into a query. Anything that isn't a key stays out of it.
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(config.project)) {
    throw new Reported(JSON.stringify(config.project) + " isn't a Jira project key. A key is letters, digits and underscores, such as PROJ.");
  }
  return config;
}

// --- Jira ---

function search(config: JiraConfig, clock: Clock, order: string, maxResults: number, fields: string, token?: string) {
  const jql = 'project=' + config.project + ' ' + order;
  let path = '/rest/api/3/search/jql?jql=' + encodeURIComponent(jql) + '&maxResults=' + maxResults + '&fields=' + fields;
  if (token !== undefined) path += '&nextPageToken=' + encodeURIComponent(token);
  // What the request is for, not its path: a path carries the query, and for another API that
  // is where the key would be. This is the line authors copy.
  ctx.log.debug('Jira search', { order, maxResults, firstPage: token === undefined });
  return get(config, clock, path);
}

function get(config: JiraConfig, clock: Clock, path: string) {
  return ctx.http.request<unknown>('GET', config.baseUrl + path, {
    headers: { Accept: 'application/json' },
    // Shoehorn puts the token in, and only for the hosts the manifest names.
    secretHeaders: { Authorization: { secret: 'jira_api_token', username: config.email } },
    // No more time than the run has. A request that Shoehorn cuts off with the run ends it as
    // timed out, which counts toward switching the addon off. One that times out here throws
    // UPSTREAM, and the run reports it as a failure on Jira's side.
    timeout: Math.max(1, Math.floor((clock.lastAnswer - Date.now()) / 1000)),
  });
}

/**
 * Asks Jira for the pass's next page. A page over LIMITS.httpResponseBytes throws
 * RESPONSE_TOO_LARGE, and it throws again every time it is asked for, so the pass would never get
 * past it: it is asked again for half as many issues. The size is kept in the pass and grows back
 * with every page that works. A request that fails on the way throws UPSTREAM, which says nothing
 * about the page: it ends the run, and the next run asks for the same page again. What ends the
 * run here is a failed request to Jira, and leaves as that (`jiraFailure`).
 */
function nextPage(config: JiraConfig, clock: Clock, pass: Pass) {
  for (;;) {
    let failure: unknown;
    try {
      return search(config, clock, 'ORDER BY key ASC', pass.size, SUMMARY_FIELDS + ',description', pass.token);
    } catch (e) {
      failure = e;
    }
    if (!(isAddonError(failure) && failure.code === ErrorCode.RESPONSE_TOO_LARGE) || pass.size === 1) throw jiraFailure(failure);
    pass.size = Math.ceil(pass.size / 2);
    ctx.state.set('pass', pass);
    if (Date.now() >= clock.deadline) throw jiraFailure(failure);
  }
}

/**
 * Throws unless Jira accepts the token and shows the account the project. It answers a search with
 * 200 and an empty last page when it doesn't, on a later page as well. A pass that lost access
 * halfway looks complete, and cleaning up after it would delete the issues it never got to. What
 * such a pass saw is no good, so it is dropped.
 */
function confirmAccess(config: JiraConfig, clock: Clock, pass: Pass): void {
  const allowed = (path: string): boolean => {
    let status: number;
    try {
      status = get(config, clock, path).status;
    } catch (e) {
      throw jiraFailure(e);
    }
    if (status === 200) return true;
    if (status === 401 || status === 403 || status === 404) return false;
    // Too many requests, or a failure of Jira's own. It says nothing about the settings.
    throw new Reported('Jira answered ' + status + '.');
  };
  const refuse = (message: string): never => {
    forget(pass);
    throw new Reported(message);
  };

  ctx.log.debug('Jira access');
  // The project alone doesn't tell. Jira treats a wrong token as a visitor without an account, and
  // a visitor can see a public project.
  if (!allowed('/rest/api/3/myself')) {
    refuse("Jira doesn't accept the email and the API token, so nothing was removed. Check both in the addon's settings.");
  }
  if (!allowed('/rest/api/3/project/' + config.project)) {
    refuse('Jira has no project ' + config.project + ' that this account can see, so nothing was removed. Check the project key and what the account may see.');
  }
}

/** The issues of a search answer. An answer that isn't one is the admin's to hear about. */
function pageOf(response: { status: number; body: unknown }): JiraPage {
  if (response.status === 401 || response.status === 403) {
    throw new Reported('Jira answered ' + response.status + '. Check the email and the API token.');
  }
  if (response.status === 400) {
    const said = (response.body as { errorMessages?: unknown[] } | null)?.errorMessages;
    const words = Array.isArray(said) && typeof said[0] === 'string' ? ': ' + said[0] : '.';
    throw new Reported('Jira answered 400' + words + ' Check the project key.');
  }
  if (response.status !== 200) {
    throw new Reported('Jira answered ' + response.status + '.');
  }
  const body = response.body as { issues?: unknown; nextPageToken?: unknown; isLast?: unknown } | null;
  if (body === null || typeof body !== 'object' || !Array.isArray(body.issues)) {
    throw new Reported("Jira's answer wasn't a list of issues.");
  }
  const more = body.isLast !== true && typeof body.nextPageToken === 'string' && body.nextPageToken !== '';
  return { issues: body.issues as JiraIssue[], nextPageToken: more ? (body.nextPageToken as string) : undefined };
}

// --- Entities ---

/**
 * The part of an entity's id that comes from the issue key. An id holds lowercase letters, digits,
 * hyphens and colons, and a project key can hold an underscore, which becomes a hyphen here. Two
 * keys never share an id for it: a project key has no hyphen of its own.
 */
const idPart = (key: string): string => key.toLowerCase().replace(/_/g, '-');

const entityId = (key: string): string => ctx.addon.id + ':' + idPart(key);

/** Writes a page of issues in one call and returns how many are in the catalog now. */
function writeIssues(config: JiraConfig, issues: JiraIssue[], errors: string[]): number {
  const entities: AddonEntityInput[] = [];
  for (const issue of issues) {
    if (typeof issue.key !== 'string' || issue.key === '') {
      note(errors, 'An issue without a key was left out.');
      continue;
    }
    const fields = issue.fields ?? {};
    entities.push({
      serviceId: entityId(issue.key),
      name: truncateUtf8Bytes(issue.key + ': ' + (fields.summary || 'Untitled'), LIMITS.entityNameBytes),
      type: 'component',
      description: truncateUtf8Bytes(asText(fields.description), LIMITS.entityDescriptionBytes),
      tags: buildTags(config.project, fields),
      links: [{ name: 'Jira', url: config.baseUrl + '/browse/' + issue.key, icon: 'Jira' }],
    });
  }
  if (entities.length === 0) return 0;

  // One call for the page. An entity Shoehorn refuses comes back in `failed`, and the others are
  // written: that is noted for the admin, and isn't a reason to stop.
  const outcome = ctx.entities.upsertMany(entities);
  for (const refused of outcome.failed) {
    note(errors, refused.serviceId + ': ' + refused.error);
  }
  return outcome.created + outcome.updated + outcome.unchanged;
}

function note(errors: string[], text: string): void {
  if (errors.length < MOST_ERRORS) errors.push(text);
}

// --- What this pass has seen, and what is gone ---

/** Adds a page's issue keys to the pass. They are what the cleaning compares the catalog with. */
function remember(pass: Pass, issues: JiraIssue[]): Pass {
  const keys = issues.filter(i => typeof i.key === 'string').map(i => idPart(i.key as string));
  if (keys.length === 0) return pass;

  let index = Math.max(pass.chunks - 1, 0);
  let chunk = pass.chunks === 0 ? [] : seenChunk(pass, index);
  if (chunk.length + keys.length > SEEN_PER_KEY) {
    index += 1;
    chunk = [];
  }
  if (index >= MOST_CHUNKS) return { ...pass, tooMany: true };
  ctx.state.set('seen:' + index, chunk.concat(keys));
  return { ...pass, chunks: index + 1 };
}

/**
 * The issue keys under one `seen:<n>`. A key that is missing means the pass no longer knows what
 * it saw, and cleaning up on its word would delete entities whose issue is still in Jira. The pass
 * is dropped instead, and the next run starts it over.
 */
function seenChunk(pass: Pass, index: number): string[] {
  const chunk = ctx.state.get<string[]>('seen:' + index);
  if (chunk !== null) return chunk;
  forget(pass);
  throw new Reported('Part of what this pass had seen is missing, so nothing was removed. The next run starts the pass over.');
}

/**
 * Deletes this addon's entities whose issue the pass didn't see, and returns how many the pass
 * has removed in all.
 *
 * It keeps its place: there can be more entities than one run gets through. When the time or the
 * calls of a run are used up, the last entity it looked at is saved in the pass and the next run
 * goes on after it. It returns undefined then. The place is saved as well when a call fails, so
 * that a later run doesn't count a removal again.
 */
function removeWhatIsGone(pass: Pass, deadline: number): number | undefined {
  const seen = new Set<string>();
  for (let i = 0; i < pass.chunks; i++) {
    for (const key of seenChunk(pass, i)) seen.add(key);
  }

  const prefix = ctx.addon.id + ':';
  let after = pass.cleanAfter;
  let removed = pass.removed ?? 0;
  const keepPlace = (): void => ctx.state.set('pass', { ...pass, cleanAfter: after, removed });
  const pause = (): undefined => {
    keepPlace();
    return undefined;
  };
  try {
    for (;;) {
      if (Date.now() >= deadline) return pause();
      const page = ctx.entities.listMine({ after, limit: LIMITS.entityListMax });
      for (const entity of page.entities) {
        if (!seen.has(entity.serviceId.slice(prefix.length))) {
          if (Date.now() >= deadline) return pause();
          remove(entity.serviceId);
          removed += 1;
        }
        after = entity.serviceId;
      }
      if (page.next === null) return removed;
    }
  } catch (e) {
    // Out of calls for this run. The place is kept, as when the time runs out.
    if (isAddonError(e) && e.code === ErrorCode.RATE_LIMITED) return pause();
    // Whatever else stopped it, what was removed so far is counted once: the place is kept when
    // it can be. When that fails as well, the failure that stopped the cleaning is the one to report.
    try {
      keepPlace();
    } catch {
      // Nothing to add.
    }
    throw e;
  }
}

function remove(serviceId: string): void {
  try {
    ctx.entities.delete(serviceId);
  } catch (e) {
    // Already gone is what was wanted.
    if (!(isAddonError(e) && e.code === ErrorCode.NOT_FOUND)) throw e;
  }
}

/**
 * Ends the pass. It is marked done before anything is deleted: a run can stop between two state
 * calls, and a pass left in `clean` with part of `seen` gone would delete entities whose issue is
 * still in Jira.
 */
function forget(pass: Pass): void {
  const done: Pass = { ...pass, phase: 'done' };
  ctx.state.set('pass', done);
  drop(done);
}

/**
 * Deletes a pass that is done: what it saw, then the pass. It goes one key past `chunks`, for a
 * page whose keys were saved when the run stopped before the pass was.
 */
function drop(pass: Pass): void {
  for (let i = 0; i <= pass.chunks; i++) ctx.state.delete('seen:' + i);
  ctx.state.delete('pass');
}

// --- The issues the widget shows ---

/** One request at the start of a pass: the most recently updated issues, kept for `/issues`. */
function saveRecent(config: JiraConfig, clock: Clock): void {
  let response;
  try {
    response = search(config, clock, 'ORDER BY updated DESC', RECENT_ISSUES, SUMMARY_FIELDS);
  } catch (e) {
    throw jiraFailure(e);
  }
  const found = pageOf(response);
  const issues: IssueSummary[] = [];
  for (const issue of found.issues) {
    if (typeof issue.key !== 'string') continue;
    const fields = issue.fields ?? {};
    issues.push({
      key: issue.key,
      summary: fields.summary || 'Untitled',
      issueType: (fields.issuetype?.name || '').toLowerCase(),
      priority: (fields.priority?.name || '').toLowerCase(),
      status: (fields.status?.name || '').toLowerCase(),
      assignee: fields.assignee?.displayName || '',
      updated: fields.updated || '',
      jiraUrl: config.baseUrl + '/browse/' + issue.key,
    });
  }
  // No issues may also mean no access. What the widget shows stays until the pass has made sure.
  if (issues.length > 0) keepRecent(issues);
}

function keepRecent(issues: IssueSummary[]): void {
  const recent: Recent = { syncedAt: new Date().toISOString(), issues };
  ctx.state.set('recent', recent);
}

// --- Routes ---

export function handleRoute(request: RouteRequest): RouteResponse {
  if (request.method === 'GET' && request.path === '/ping') {
    return { status: 200, body: { message: 'pong', addon: ctx.addon.id } };
  }
  if (request.method === 'GET' && request.path === '/issues') {
    // From the last sync. A call to Jira for every view of a widget would spend the addon's
    // request budget on people looking at a dashboard.
    const recent = ctx.state.get<Recent>('recent');
    const issues = recent?.issues ?? [];
    return { status: 200, body: { issues, total: issues.length, syncedAt: recent?.syncedAt ?? null } };
  }
  if (request.method === 'GET' && request.path === '/config') {
    return {
      status: 200,
      body: {
        configured: ctx.config.get('jira_base_url') !== '',
        project: ctx.config.get('jira_project'),
        hasCredentials: ctx.config.get('jira_email') !== '' && hasToken(),
      },
    };
  }
  return { status: 404, body: { error: 'not found', path: request.path } };
}

// --- Helpers ---

// A Jira text field is text (Jira Server) or Atlassian Document Format (Jira Cloud's v3 API).
// Anything else, or nothing, becomes ''.
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return adfToText(value as AdfNode).trim();
  return '';
}

// Just enough of Atlassian Document Format to pull the text out of it.
interface AdfNode {
  text?: string;
  content?: AdfNode[];
}

// A loop with its own stack, not a function that calls itself: the sandbox's call stack is a few
// hundred calls deep, and a document's depth is the author's to choose.
function adfToText(root: AdfNode): string {
  let out = '';
  const todo: AdfNode[] = [root];
  while (todo.length > 0) {
    const node = todo.pop() as AdfNode;
    if (typeof node.text === 'string') out += node.text + ' ';
    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        const child = node.content[i];
        if (child && typeof child === 'object') todo.push(child);
      }
    }
  }
  return out;
}

// Shoehorn's limits on a name and a description are in bytes of UTF-8, and the sandbox has no
// TextEncoder to count them with.
function truncateUtf8Bytes(s: string, maxBytes: number): string {
  if (typeof s !== 'string' || !s) return '';
  let bytes = 0;
  let i = 0;
  for (; i < s.length; i++) {
    const code = s.codePointAt(i) ?? 0;
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    if (code > 0xffff) i++; // a surrogate pair is two units of the string
  }
  return s.substring(0, i);
}

// A tag can't hold a comma: Shoehorn keeps tags comma-joined.
function sanitizeTags(tags: string[]): string[] {
  return tags.map(t => t.replace(/\s*,\s*/g, ' ').trim());
}

function buildTags(project: string, fields: NonNullable<JiraIssue['fields']>): string[] {
  const tags = ['jira', project.toLowerCase()];
  if (fields.issuetype?.name) tags.push('type:' + fields.issuetype.name.toLowerCase());
  if (fields.priority?.name) tags.push('priority:' + fields.priority.name.toLowerCase());
  if (fields.status?.name) tags.push('status:' + fields.status.name.toLowerCase());
  if (fields.assignee?.displayName) tags.push('assignee:' + fields.assignee.displayName);
  if (fields.updated) tags.push('updated:' + fields.updated);
  return sanitizeTags(tags);
}
