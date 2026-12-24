import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Duplex } from 'node:stream';

const exec = promisify(execFile);

/** Real smart HTTP Git over TLS. Credentials and certificates are synthetic and fixture-local. */
export async function gitHttpsFixture(root: string) {
  const caFile = join(root, 'git-ca.pem'), keyFile = join(root, 'git-key.pem'), config = join(root, 'openssl.cnf');
  await writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n');
  await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyFile, '-out', caFile, '-config', config]);
  const backend = join((await exec('/usr/bin/git', ['--exec-path'])).stdout.trim(), 'git-http-backend');
  const username = 'fixture-user', token = 'synthetic-private-git-token!', authorization = `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`;
  const requests: { path: string; authorization?: string }[] = [], children = new Set<ReturnType<typeof spawn>>(), sockets = new Set<Duplex>();
  let mode: 'serve' | 'redirect' | 'wait' = 'serve';
  const server = createServer({ key: await readFile(keyFile), cert: await readFile(caFile) }, (req, res) => {
    const url = new URL(req.url!, 'https://localhost');
    requests.push({ path: url.pathname, authorization: req.headers.authorization });
    if (mode === 'wait') return;
    if (mode === 'redirect') { res.writeHead(302, { location: '/other.git/info/refs?service=git-upload-pack' }).end(); return; }
    if (req.headers.authorization !== authorization) { res.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end(); return; }
    const child = spawn(backend, [], { env: { PATH: '/usr/bin:/bin', GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method!, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_USER: username, REMOTE_ADDR: '127.0.0.1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.resume(); child.stdin.on('error', () => {});
    child.on('error', () => { if (!res.headersSent) res.writeHead(500).end(); });
    child.on('close', () => {
      children.delete(child);
      if (res.destroyed || res.writableEnded) return;
      const response = Buffer.concat(chunks), offset = response.indexOf('\r\n\r\n');
      if (offset < 0) { res.writeHead(500).end(); return; }
      for (const line of response.subarray(0, offset).toString().split('\r\n')) {
        const colon = line.indexOf(':');
        if (line.slice(0, colon).toLowerCase() === 'status') res.statusCode = Number(line.slice(colon + 1).trim().split(' ')[0]);
        else res.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
      }
      res.end(response.subarray(offset + 4));
    });
    req.pipe(child.stdin);
  }).listen(0, '127.0.0.1');
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('fixture_address');
  const origin = `https://127.0.0.1:${address.port}`, repository = `${origin}/remote.git`, credentialFile = join(root, 'git-credentials.json');
  const credentials = { repositories: [{ repository, username, token }] };
  await writeFile(credentialFile, JSON.stringify(credentials), { mode: 0o600 });
  return { origin, repository, credentialFile, caFile, credentials, authorization, token, requests, connections: () => sockets.size,
    setMode: (value: typeof mode) => { mode = value; },
    close: async () => {
      const exits = [...children].map(child => { const done = once(child, 'close'); child.kill('SIGKILL'); return done; });
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await Promise.all(exits);
    } };
}
