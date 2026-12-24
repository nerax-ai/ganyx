import { randomUUID } from 'node:crypto';
import { createServer, request, ServerResponse, type IncomingMessage } from 'node:http';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WorkerCleanupError } from './worker-client';

const LABEL = 'io.ganyx.actions.scope', MAX_JSON = 2_000_000;
type Json = Record<string, unknown>;
type Kind = 'containers' | 'networks' | 'volumes' | 'images';
class Rejected extends Error { constructor(readonly status: number) { super('action_docker_request_rejected'); } }
const object = (value: unknown): Json => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Rejected(400); return value as Json; };

/** Trusted Docker transport ownership, not a sandbox or a workflow engine. One scope per invocation. */
export async function startActionDockerScope(options: { socketPath: string; executable?: string; toolPath?: string; requestTimeoutMs?: number; cleanupTimeoutMs?: number }) {
  if (!isAbsolute(options.socketPath) || options.socketPath.includes('\0')) throw new Error('invalid_action_docker_options');
  const daemonSocket = await realpath(options.socketPath), requestTimeoutMs = options.requestTimeoutMs ?? 60_000, cleanupTimeoutMs = options.cleanupTimeoutMs ?? 30_000;
  if (!(await stat(daemonSocket)).isSocket() || ![requestTimeoutMs, cleanupTimeoutMs].every(value => Number.isSafeInteger(value) && value >= 20 && value <= 300_000)) throw new Error('invalid_action_docker_options');
  const id = randomUUID(), directory = await mkdtemp(join(tmpdir(), 'gxd-')), socketPath = join(directory, 'd.sock');
  await chmod(directory, 0o700);
  const environment: Record<string, string> = { DOCKER_HOST: `unix://${socketPath}`, DOCKER_BUILDKIT: '0' };
  try {
    await writeFile(join(directory, 'scope.json'), JSON.stringify({ id, daemonSocket }), { mode: 0o600 });
    if (options.executable !== undefined) {
      if (!isAbsolute(options.executable) || options.executable.includes('\0') || !(await stat(options.executable)).isFile() ||
          typeof options.toolPath !== 'string' || options.toolPath.includes('\0')) throw new Error('invalid_action_docker_options');
      const bin = join(directory, 'bin'), config = join(directory, 'config');
      await mkdir(bin, { mode: 0o700 }); await mkdir(config, { mode: 0o700 });
      // The old engine resets env for docker build; its retained PATH still reaches this fixed launcher.
      await writeFile(join(bin, 'docker'), `#!${process.execPath}\nimport {spawn} from 'node:child_process';\nconst env={...process.env,DOCKER_HOST:${JSON.stringify(environment.DOCKER_HOST)},DOCKER_BUILDKIT:'0',DOCKER_CONFIG:${JSON.stringify(config)}};delete env.DOCKER_CONTEXT;\nconst child=spawn(${JSON.stringify(options.executable)},process.argv.slice(2),{env,stdio:'inherit'});child.once('error',()=>{process.exitCode=1});child.once('exit',(code)=>{process.exitCode=code??1});\n`, { mode: 0o700 });
      environment.PATH = `${bin}:${options.toolPath}`;
    }
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  const pending = new Set<Promise<void>>(), upstreams = new Map<ReturnType<typeof request>, boolean>(), streams = new Set<Duplex>();
  let closing: Promise<void> | undefined, admitting = true, uncertain = false, creations = 0;
  const tags = new Map<string, string>();
  const names = { containers: new Map<string, string>(), networks: new Map<string, string>() };
  const reserveCreation = () => { if (++creations > 128) throw new Rejected(429); };
  const filter = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${id}`] }));

  const api = (method: string, path: string, signal?: AbortSignal, body?: Json): Promise<{ status: number; value: unknown }> => new Promise((resolve, reject) => {
    const mutation = method === 'POST';
    const req = request({ socketPath: daemonSocket, method, path, agent: false, signal, headers: { 'content-type': 'application/json' } }, async res => {
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of res) { size += chunk.length; if (size > MAX_JSON) throw new Error(); chunks.push(chunk); }
        const raw = Buffer.concat(chunks).toString('utf8'); if (mutation && res.statusCode! >= 500) uncertain = true;
        resolve({ status: res.statusCode!, value: raw ? JSON.parse(raw) : null });
      } catch { if (mutation) uncertain = true; req.destroy(); reject(new WorkerCleanupError()); }
      finally { clearTimeout(timer); }
    });
    const timer = setTimeout(() => req.destroy(new WorkerCleanupError()), requestTimeoutMs);
    req.once('error', () => { if (mutation) uncertain = true; clearTimeout(timer); reject(new WorkerCleanupError()); }); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const scopedName = (name: unknown) => {
    if (typeof name !== 'string' || name.length > (name.startsWith(`ganyx-${id}-`) ? 255 : 160) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Rejected(400);
    return name.startsWith(`ganyx-${id}-`) ? name : `ganyx-${id}-${name}`;
  };
  const createVolume = async (name: string) => {
    reserveCreation();
    const result = await api('POST', '/volumes/create', undefined, { Name: name, Labels: { [LABEL]: id } });
    if (![200, 201].includes(result.status) || object(result.value).Name !== name || (object(result.value).Labels as Json)?.[LABEL] !== id) {
      uncertain = true; throw new WorkerCleanupError();
    }
  };
  const owned = async (kind: Kind, name: string, signal?: AbortSignal) => {
    const result = await api('GET', `/${kind}/${encodeURIComponent(name)}${kind === 'containers' || kind === 'images' ? '/json' : ''}`, signal);
    if (result.status === 404) return undefined;
    if (result.status !== 200) throw new WorkerCleanupError();
    const value = object(result.value), labels = kind === 'containers' || kind === 'images' ? object(value.Config).Labels : value.Labels;
    if (!labels || typeof labels !== 'object' || (labels as Json)[LABEL] !== id) throw new Rejected(403);
    const identifier = kind === 'volumes' ? value.Name : value.Id;
    if (typeof identifier !== 'string' || !(kind === 'volumes' ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/ : /^(?:sha256:)?[a-f0-9]{64}$/).test(identifier)) throw new WorkerCleanupError();
    return identifier;
  };
  const reference = async (kind: 'containers' | 'networks', name: unknown) => {
    if (typeof name !== 'string' || name.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Rejected(400);
    const target = names[kind].get(name) ?? name;
    if (!await owned(kind, target)) throw new Rejected(403);
    return target;
  };
  const networkReference = (name: string) => !names.networks.has(name) && ['default', 'bridge', 'none', 'host'].includes(name)
    ? Promise.resolve(name) : reference('networks', name);
  const list = async (kind: Kind, signal: AbortSignal): Promise<string[]> => {
    const result = await api('GET', `/${kind}${kind === 'containers' || kind === 'images' ? '/json' : ''}?all=1&filters=${filter}`, signal);
    if (result.status !== 200) throw new WorkerCleanupError();
    const value = kind === 'volumes' ? object(result.value) : undefined;
    if (value?.Warnings !== undefined && value.Warnings !== null && (!Array.isArray(value.Warnings) || value.Warnings.length)) throw new WorkerCleanupError();
    const values = value && Object.hasOwn(value, 'Volumes') ? value.Volumes === null ? [] : value.Volumes : result.value;
    if (!Array.isArray(values) || values.length > 128) throw new WorkerCleanupError();
    return values.map(item => {
      const value = object(item), identifier = kind === 'volumes' ? value.Name : value.Id;
      if (typeof identifier !== 'string' || !value.Labels || (value.Labels as Json)[LABEL] !== id) throw new WorkerCleanupError();
      return identifier;
    });
  };
  const readJson = async (req: IncomingMessage): Promise<Json> => {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > MAX_JSON) throw new Rejected(413); chunks.push(chunk); }
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  };
  const route = async (req: IncomingMessage) => {
    if (!admitting || uncertain) throw new Rejected(503);
    if (!req.url || req.url.length > 8192 || !req.url.startsWith('/') || /[\\#]/.test(req.url.split('?')[0]!)) throw new Rejected(403);
    const url = new URL(req.url, 'http://docker'), path = url.pathname.replace(/^\/v\d+\.\d+/, ''), method = req.method;
    if (url.origin !== 'http://docker' || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decodeURIComponent(url.pathname)) || path.endsWith('/prune')) throw new Rejected(403);
    let body: Buffer | undefined, mutation = false;
    if ((method === 'GET' || method === 'HEAD') && ['/_ping', '/version', '/info'].includes(path)) {}
    else if (method === 'GET' && /^\/images\/.+\/json$/.test(path)) {
      const alias = tags.get(decodeURIComponent(path.slice(8, -5)));
      if (alias) url.pathname = `${url.pathname.slice(0, url.pathname.length - path.length)}/images/${alias}/json`;
    }
    else if (method === 'POST' && path === '/images/create') { mutation = true; }
    else if (method === 'POST' && path === '/auth') {}
    else if (method === 'POST' && path === '/build') {
      reserveCreation();
      const labels = object(JSON.parse(url.searchParams.get('labels') ?? '{}'));
      url.searchParams.set('labels', JSON.stringify({ ...labels, [LABEL]: id }));
      url.searchParams.set('rm', '1'); url.searchParams.set('forcerm', '1'); mutation = true;
      const requested = url.searchParams.getAll('t'); url.searchParams.delete('t');
      for (const tag of requested) {
        if (!tags.has(tag)) tags.set(tag, `ganyx-${id}:build-${tags.size + 1}`);
        url.searchParams.append('t', tags.get(tag)!);
      }
    } else if (method === 'POST' && /^\/(containers|networks|volumes)\/create$/.test(path)) {
      reserveCreation();
      const value = await readJson(req);
      value.Labels = { ...(value.Labels === undefined ? {} : object(value.Labels)), [LABEL]: id };
      if (path === '/containers/create' && typeof value.Image === 'string' && tags.has(value.Image)) value.Image = tags.get(value.Image);
      if (path === '/volumes/create') {
        if (value.Driver !== undefined && value.Driver !== 'local') throw new Rejected(403);
        value.Name = scopedName(value.Name || randomUUID());
      }
      if (path === '/networks/create') {
        const original = value.Name, privateName = scopedName(original);
        names.networks.set(original as string, privateName); value.Name = privateName;
      }
      if (path === '/containers/create' && url.searchParams.get('name')) {
        const original = url.searchParams.get('name')!, privateName = scopedName(original);
        names.containers.set(original, privateName); url.searchParams.set('name', privateName);
      }
      if (path === '/containers/create' && value.HostConfig !== undefined) {
        const host = object(value.HostConfig);
        if (host.VolumeDriver !== undefined && host.VolumeDriver !== '' && host.VolumeDriver !== 'local') throw new Rejected(403);
        if (host.NetworkMode !== undefined && host.NetworkMode !== '') {
          if (typeof host.NetworkMode !== 'string') throw new Rejected(400);
          if (host.NetworkMode.startsWith('container:')) host.NetworkMode = 'container:' + await reference('containers', host.NetworkMode.slice(10));
          else host.NetworkMode = await networkReference(host.NetworkMode);
        }
        const volumes = new Set<string>();
        if (host.Binds !== undefined && host.Binds !== null) {
          if (!Array.isArray(host.Binds)) throw new Rejected(400);
          host.Binds = host.Binds.map(bind => {
            if (typeof bind !== 'string') throw new Rejected(400);
            const [source, ...target] = bind.split(':');
            if (!source || source.startsWith('/') || !target.length) return bind;
            const scoped = scopedName(source); volumes.add(scoped); return [scoped, ...target].join(':');
          });
        }
        if (host.Mounts !== undefined && host.Mounts !== null) {
          if (!Array.isArray(host.Mounts)) throw new Rejected(400);
          for (const raw of host.Mounts) {
            const mount = object(raw);
            if (mount.Type === 'volume' && mount.Source) {
              if (mount.VolumeOptions && object(mount.VolumeOptions).DriverConfig) throw new Rejected(403);
              mount.Source = scopedName(mount.Source); volumes.add(mount.Source as string);
            }
          }
        }
        if (volumes.size > 32) throw new Rejected(413);
        for (const name of volumes) { if (!admitting) throw new Rejected(503); await createVolume(name); }
      }
      if (path === '/containers/create' && value.NetworkingConfig !== undefined && value.NetworkingConfig !== null) {
        const networking = object(value.NetworkingConfig);
        if (networking.EndpointsConfig !== undefined && networking.EndpointsConfig !== null) {
          const endpoints = Object.entries(object(networking.EndpointsConfig));
          if (endpoints.length > 16) throw new Rejected(413);
          networking.EndpointsConfig = Object.fromEntries(await Promise.all(endpoints.map(async ([name, configuration]) => [
            await networkReference(name), configuration,
          ])));
        }
      }
      body = Buffer.from(JSON.stringify(value)); mutation = true;
    } else {
      const target = path.match(/^\/(containers|networks|volumes)\/([A-Za-z0-9_.-]+)(?:\/(json|start|stop|kill|restart|wait|attach|logs))?$/);
      if (!target || !['GET', 'POST', 'DELETE'].includes(method!)) throw new Rejected(403);
      const kind = target[1] as 'containers' | 'networks' | 'volumes';
      const identifier = await owned(kind, kind === 'volumes' ? scopedName(target[2]) : names[kind].get(target[2]!) ?? target[2]!);
      if (!identifier) throw new Rejected(403);
      const suffix = target[3];
      if ((method === 'POST' && (kind !== 'containers' || !['start', 'stop', 'kill', 'restart', 'wait', 'attach'].includes(suffix ?? ''))) ||
          (method === 'DELETE' && suffix) || (method === 'GET' && suffix && !['json', 'logs'].includes(suffix))) throw new Rejected(403);
      url.pathname = `${url.pathname.slice(0, url.pathname.length - path.length)}/${kind}/${identifier}${suffix ? `/${suffix}` : ''}`;
      if (method === 'DELETE' && kind === 'containers') url.searchParams.set('v', '1');
      mutation = method === 'DELETE' || (method === 'POST' && !['wait', 'attach'].includes(suffix!));
    }
    if (!admitting || uncertain) throw new Rejected(503);
    return { path: url.pathname + url.search, body, mutation, waitForExit: method === 'POST' && /^\/containers\/[^/]+\/wait$/.test(path) };
  };
  const forward = async (req: IncomingMessage, downstream: ServerResponse | Duplex, head?: Buffer) => {
    const target = await route(req);
    await new Promise<void>(resolve => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); upstreams.delete(upstream); resolve(); };
      const fail = () => {
        if (settled) return;
        if (target.mutation) uncertain = true;
        if (downstream instanceof ServerResponse) { if (!downstream.headersSent) downstream.writeHead(502, { 'content-type': 'application/json' }); downstream.end('{"error":"action_docker_unavailable"}'); }
        else downstream.destroy();
        finish();
      };
      const headers = { ...req.headers, host: 'docker' };
      if (target.body) { headers['content-length'] = String(target.body.length); delete headers['transfer-encoding']; }
      const upstream = request({ socketPath: daemonSocket, method: req.method, path: target.path, headers, agent: false }, res => {
        if (target.mutation && res.statusCode! >= 500) uncertain = true;
        if (!(downstream instanceof ServerResponse)) { res.destroy(); downstream.destroy(); finish(); return; }
        // A confirmed wait lasts until exit; invocation cancellation/close still owns its lifetime.
        if (target.waitForExit && res.statusCode === 200) clearTimeout(timer);
        downstream.writeHead(res.statusCode!, res.headers);
        // Docker waits for /wait headers before starting the container; its body arrives only after exit.
        downstream.flushHeaders();
        let size = 0;
        const resume = () => res.resume();
        downstream.on('drain', resume); downstream.once('close', resume);
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 16_000_000) { upstream.destroy(new Error('action_docker_output_limit')); return; }
          if (!downstream.destroyed && !downstream.write(chunk)) res.pause();
        });
        res.once('end', () => { downstream.end(); finish(); });
        res.once('close', () => { downstream.removeListener('drain', resume); downstream.removeListener('close', resume); });
        res.once('error', fail); res.once('aborted', fail);
      });
      const timer = setTimeout(() => upstream.destroy(new Error('action_docker_timeout')), requestTimeoutMs);
      upstreams.set(upstream, target.mutation);
      upstream.once('error', fail);
      upstream.once('upgrade', (res, socket, received) => {
        if (downstream instanceof ServerResponse) { socket.destroy(); fail(); return; }
        clearTimeout(timer); streams.add(socket); streams.add(downstream);
        downstream.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
        if (received.length) downstream.write(received); if (head?.length) socket.write(head);
        socket.pipe(downstream); downstream.pipe(socket);
        const end = () => { socket.destroy(); downstream.destroy(); streams.delete(socket); streams.delete(downstream); finish(); };
        socket.once('close', end); downstream.once('close', end); socket.once('error', end); downstream.once('error', end);
      });
      if (target.body || head !== undefined) upstream.end(target.body);
      else {
        let size = 0;
        req.on('data', chunk => { size += chunk.length; if (size > 64_000_000) { req.unpipe(upstream); upstream.destroy(new Error('action_docker_body_limit')); } });
        req.once('aborted', () => upstream.destroy(new Error('action_docker_body_incomplete')));
        req.pipe(upstream);
      }
    });
  };
  const serve = (req: IncomingMessage, downstream: ServerResponse | Duplex, head?: Buffer) => {
    if (!admitting || uncertain || pending.size >= 16) {
      if (downstream instanceof ServerResponse) downstream.writeHead(admitting && !uncertain ? 429 : 503).end(); else downstream.destroy();
      return;
    }
    const operation = forward(req, downstream, head).catch(error => {
      if (downstream instanceof ServerResponse) { if (!downstream.headersSent) downstream.writeHead(error instanceof Rejected ? error.status : 400); downstream.end(); }
      else downstream.destroy();
    });
    pending.add(operation); void operation.finally(() => pending.delete(operation));
  };
  const server = createServer((req, res) => serve(req, res));
  server.on('error', () => { uncertain = true; admitting = false; });
  server.requestTimeout = 10_000; server.headersTimeout = 5000; server.maxConnections = 32;
  server.on('upgrade', (req, socket, head) => serve(req, socket, head));
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); }); });
    await chmod(socketPath, 0o600);
  } catch (error) { server.close(); await rm(directory, { recursive: true, force: true }); throw error; }

  return { id, directory, socketPath, environment,
    close(): Promise<void> {
      return closing ??= (async () => {
        admitting = false;
        for (const [req, mutation] of upstreams) if (!mutation) req.destroy();
        for (const stream of streams) stream.destroy();
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), cleanupTimeoutMs);
        let failed = false;
        try {
          const drained = Promise.allSettled([...pending]);
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(new WorkerCleanupError());
            controller.signal.addEventListener('abort', abort, { once: true });
            void drained.then(() => { controller.signal.removeEventListener('abort', abort); resolve(); });
          });
          for (const kind of ['containers', 'networks', 'volumes', 'images'] as const) {
            try {
              for (const identifier of await list(kind, controller.signal)) {
                try {
                  const current = await owned(kind, identifier, controller.signal); if (!current) continue;
                  const result = await api('DELETE', `/${kind}/${encodeURIComponent(current)}${kind === 'containers' ? '?force=1&v=1' : ''}`, controller.signal);
                  if (result.status !== 404 && (result.status < 200 || result.status >= 300)) failed = true;
                } catch { failed = true; }
              }
              if ((await list(kind, controller.signal)).length) failed = true;
            } catch { failed = true; }
          }
          if (failed || uncertain) throw new WorkerCleanupError();
        } finally {
          clearTimeout(timer);
          for (const [req] of upstreams) req.destroy();
          for (const stream of streams) stream.destroy();
          server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        }
        await rm(directory, { recursive: true, force: true });
      })().catch(() => { throw new WorkerCleanupError(); });
    },
  };
}
