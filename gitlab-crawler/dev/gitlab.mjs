// GitLab's API from this machine: the container answers on 127.0.0.1:8929 under its own name.
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOST = 'gitlab.corp.internal';
const local = join(dirname(fileURLToPath(import.meta.url)), '.local');
export const tokens = () => JSON.parse(readFileSync(join(local, 'tokens.json'), 'utf8'));

export function api(method, path, { token = tokens().seed, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1', port: 8929, servername: HOST, ca: readFileSync(join(local, 'ca.crt')), method, path: `/api/v4${path}`,
        headers: { host: HOST, 'private-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
        timeout: 60_000,
      },
      res => {
        let text = '';
        res.setEncoding('utf8').on('data', d => (text += d)).on('end', () => {
          let parsed = text;
          try { parsed = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      },
    );
    req.on('error', reject).on('timeout', () => req.destroy(new Error('timed out')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

/** The answer's body, or an error that says what GitLab said. */
export async function must(method, path, options) {
  const { status, body } = await api(method, path, options);
  if (status >= 300) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

export async function until(check, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try { if (await check()) return; } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error(`gave up after ${seconds} seconds`);
    await new Promise(r => setTimeout(r, 5000));
  }
}
