// Fills the GitLab from setup.mjs with a group of about 300 projects, and makes the read-only
// token the addon uses. Safe to run again: what is there already stays.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, must, tokens } from './gitlab.mjs';

const file = join(dirname(fileURLToPath(import.meta.url)), '.local', 'tokens.json');
const enc = encodeURIComponent;

async function group(path, parent) {
  const full = parent ? `${parent.full_path}/${path}` : path;
  const there = await api('GET', `/groups/${enc(full)}`);
  if (there.status === 200) return there.body;
  return must('POST', '/groups', { body: { name: path, path, visibility: 'private', ...(parent ? { parent_id: parent.id } : {}) } });
}

const KINDS = {
  goService: { 'go.mod': 'module corp.internal/app\n\ngo 1.27\n', 'main.go': 'package main\n\nfunc main() {}\n', Dockerfile: 'FROM scratch\n' },
  goLibrary: { 'go.mod': 'module corp.internal/lib\n\ngo 1.27\n' },
  nodeService: { 'package.json': '{"name":"app","private":true}\n', Dockerfile: 'FROM node:24\n' },
  python: { 'pyproject.toml': '[project]\nname = "job"\n' },
  docs: { 'mkdocs.yml': 'site_name: Docs\n', 'docs/index.md': '# Docs\n' },
  plain: { 'README.md': 'Notes\n' },
  empty: null,
};

async function project(parent, path, kind, more = {}, archived = false) {
  const { archivedAlready, body } = await (async () => {
    const there = await api('GET', `/projects/${enc(`${parent.full_path}/${path}`)}`);
    return { archivedAlready: there.body?.archived === true, body: there.status === 200 ? there.body : null };
  })();
  const made = body ?? (await must('POST', '/projects', { body: { name: more.name ?? path, path, namespace_id: parent.id, visibility: 'private', ...more } }));
  if (KINDS[kind] && made.empty_repo !== false && !archivedAlready) {
    const actions = Object.entries(KINDS[kind]).map(([file_path, content]) => ({ action: 'create', file_path, content }));
    await must('POST', `/projects/${made.id}/repository/commits`, { body: { branch: 'main', commit_message: 'First', actions } });
  }
  if (archived && !archivedAlready) await must('POST', `/projects/${made.id}/archive`);
  return made;
}

const root = await group('platform');
const groups = [root];
for (const name of ['backend', 'frontend', 'data', 'docs']) groups.push(await group(name, root));
groups.push(await group('payments', groups[1]));

const jobs = [];
const kinds = Object.keys(KINDS);
for (let i = 1; i <= 285; i++) {
  const parent = groups[i % groups.length];
  jobs.push(() => project(parent, `app-${String(i).padStart(3, '0')}`, kinds[i % kinds.length], { description: `Test project ${i}` }, i % 19 === 0));
}
// The odd ones.
jobs.push(
  () => project(groups[1], 'api', 'goService', { description: 'The backend one' }),
  () => project(groups[2], 'api', 'nodeService', { description: 'The frontend one' }),
  () => project(root, 'unicode', 'plain', { name: 'Räksmörgås 漢字', description: '🦊 '.repeat(600) }),
  () => project(root, 'long-text', 'plain', { description: 'word '.repeat(390) }),
  () => project(root, 'html', 'plain', { description: '<script>alert(1)</script> & "quotes"' }),
  () => project(root, 'topics', 'plain', { topics: ['payments', 'tier-1', 'x'.repeat(80), ...Array.from({ length: 15 }, (_, i) => `topic-${i}`)] }),
  () => project(root, 'no-repository', 'empty', { repository_access_level: 'disabled', merge_requests_access_level: 'disabled', builds_access_level: 'disabled' }),
  () => project(root, `long-${'n'.repeat(200)}`, 'plain'),
  () => project(root, 'dotted.name_and-dash', 'goLibrary'),
);
const failed = [];
let done = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job; (job = jobs.shift()); ) {
    try { await job(); done++; } catch (e) { failed.push(String(e.message)); }
  }
}));

const saved = tokens();
if (!saved.addon) {
  const found = await must('GET', '/users?username=crawler');
  const user = found[0] ?? (await must('POST', '/users', { body: { username: 'crawler', name: 'Crawler', email: 'crawler@corp.internal', password: `${randomBytes(18).toString('base64url')}aA1!`, skip_confirmation: true } }));
  const member = await api('POST', `/groups/${root.id}/members`, { body: { user_id: user.id, access_level: 20 } });
  if (member.status !== 201 && member.status !== 409) throw new Error(`member: ${member.status}`);
  const expires = new Date(Date.now() + 200 * 86400_000).toISOString().slice(0, 10);
  const token = await must('POST', `/users/${user.id}/personal_access_tokens`, { body: { name: 'shoehorn', scopes: ['read_api'], expires_at: expires } });
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), addon: token.token, group: root.id }));
}
console.log(`${done} projects, ${failed.length} failed. The group is ${root.id}.`);
for (const f of failed.slice(0, 10)) console.log('  ', f);
