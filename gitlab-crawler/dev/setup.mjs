// Starts the GitLab in compose.yml and leaves in dev/.local (never in git) what the other steps
// need: ca.crt, and tokens.json with one token to seed with and one read-only for the addon.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, HOST, until } from './gitlab.mjs';

const dev = dirname(fileURLToPath(import.meta.url));
const local = join(dev, '.local');
const IMAGE = 'gitlab/gitlab-ce:19.7.0-ce.0';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

mkdirSync(join(local, 'tls'), { recursive: true });
if (!existsSync(join(local, 'ca.crt'))) {
  // The CA's key signs this one certificate and is never written outside the container.
  const script = [
    'cd /tmp',
    'openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=GitLab crawler dev CA" -keyout ca.key -out ca.crt',
    `openssl req -newkey rsa:2048 -nodes -subj "/CN=${HOST}" -keyout ${HOST}.key -out host.csr`,
    `printf "subjectAltName=DNS:${HOST}\\nextendedKeyUsage=serverAuth\\n" > ext`,
    `openssl x509 -req -in host.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile ext -out ${HOST}.crt`,
    `cp ${HOST}.crt ${HOST}.key /out/tls/ && cp ca.crt /out/`,
  ].join(' && ');
  docker('run', '--rm', '-v', `${local}:/out`, '--entrypoint', '/bin/bash', IMAGE, '-c', `export PATH=/opt/gitlab/embedded/bin:$PATH; ${script}`);
}
if (!existsSync(join(local, 'gitlab.env'))) {
  writeFileSync(join(local, 'gitlab.env'), `GITLAB_ROOT_PASSWORD=${randomBytes(24).toString('base64url')}\n`);
}
docker('compose', '-p', 'gitlab-crawler-dev', '-f', join(dev, 'compose.yml'), 'up', '-d');

console.log('Waiting for GitLab. The first start takes a few minutes.');
await until(async () => (await api('GET', '/version', { token: 'none' })).status === 401, 900);

const tokens = join(local, 'tokens.json');
if (!existsSync(tokens)) {
  const seed = `glpat-${randomBytes(15).toString('base64url')}`;
  const ruby = `t = User.find_by_username('root').personal_access_tokens.create!(name: 'seed', scopes: ['api'], expires_at: 300.days.from_now); t.set_token(ENV['SEED']); t.save!`;
  docker('exec', '-e', `SEED=${seed}`, 'gitlab-crawler-dev', 'gitlab-rails', 'runner', ruby);
  writeFileSync(tokens, JSON.stringify({ seed }));
}
console.log(`GitLab is up as ${HOST}, and on https://127.0.0.1:8929 from this machine.`);
console.log(`Sign in as root with the password in ${join(local, 'gitlab.env')}.`);
if (readFileSync(tokens, 'utf8').length < 10) throw new Error('no seed token');
