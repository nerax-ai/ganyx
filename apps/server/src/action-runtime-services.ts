import { randomBytes, randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, lstatSync, chmodSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import Database from 'better-sqlite3';
import { createRunArtifactSchema } from '@ganyx/contracts';
import type { WorkerHandlerContext } from './worker-client';

const MAX_BYTES = 2 * 1024 * 1024, MAX_MEMORY = 8 * 1024 * 1024;
const cacheSchema = readFileSync(new URL('../../../migration/platform/before/002_worker_cache_schema.sql', import.meta.url), 'utf8');
class ProtocolError extends Error { constructor(readonly status: 401 | 403 | 404 | 409 | 413 | 422 | 429) { super('action_runtime_request_rejected'); } }
function equal(left: string, right: string) { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }
function text(value: unknown, max = 512): string { if (typeof value !== 'string' || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new ProtocolError(422); return value; }
const unwrap = (value: unknown) => value && typeof value === 'object' && 'value' in value ? value.value : value;
type CacheRow = { key: string; version: string; content: Buffer; created_at: number };
type CacheUpload = { key: string; version: string; parts: Map<number, Buffer> };
type Artifact = { name: string; createdAt: string; content?: Buffer; blocks: Map<string, Buffer>; saved?: Promise<string>; artifactId?: string; digest?: string };

/** Per-invocation compatibility transport for the existing Actions engine, not a workflow executor or sandbox. */
export async function startActionRuntimeServices(options: { cacheDirectory: string; namespace: string; context: WorkerHandlerContext; hostname?: string }) {
  const { cacheDirectory, context } = options, namespace = text(options.namespace, 128);
  const hostname = options.hostname ?? '127.0.0.1';
  if (isIP(hostname) !== 4 || ['0.0.0.0', '255.255.255.255'].includes(hostname)) throw new Error('invalid_action_runtime_host');
  context.signal.throwIfAborted();
  const directory = lstatSync(cacheDirectory);
  if (!isAbsolute(cacheDirectory) || !directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077)) throw new Error('action_cache_requires_private_directory');
  const file = join(cacheDirectory, 'actions.sqlite');
  try { const info = lstatSync(file); if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw new Error('action_cache_requires_private_file'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const db = new Database(file); chmodSync(file, 0o600);
  try {
    const version = db.pragma('user_version', { simple: true }), application = db.pragma('application_id', { simple: true });
    if (version === 0 && application === 0 && !(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").get())) db.transaction(() => db.exec(cacheSchema)).immediate();
    else if (version !== 1 || application !== 1195459400) throw new Error('unsupported_action_cache_database');
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.prepare('SELECT namespace, owner_id, key, version, content, created_at FROM action_cache_entries LIMIT 0').all();
  } catch (error) { db.close(); throw error; }
  const controller = new AbortController(), signal = AbortSignal.any([context.signal, controller.signal]);
  const secret = randomBytes(32), uploads = new Map<string, CacheUpload>(), artifacts = new Map<string, Artifact>(), operations = new Set<Promise<unknown>>();
  const ids = { workflow_run_backend_id: context.scope.runId, workflow_job_run_backend_id: context.scope.sessionId };
  // Standard artifact clients decode the Results scope; authentication is still an unpredictable per-call bearer value.
  const token = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ scp: `Actions.Results:${ids.workflow_run_backend_id}:${ids.workflow_job_run_backend_id}`, jti: randomUUID() })).toString('base64url')}.${secret.toString('base64url')}`;
  const rejectCredential = (value: Buffer | string) => { if (value.includes(token)) throw new ProtocolError(422); };
  let origin = '', closing: Promise<void> | undefined, active = 0, sequence = 0;
  const owned = <T>(operation: Promise<T>): Promise<T> => { operations.add(operation); void operation.then(() => operations.delete(operation), () => operations.delete(operation)); return operation; };
  const assertActive = () => signal.throwIfAborted();
  const memory = () => [...uploads.values()].reduce((sum, upload) => sum + [...upload.parts.values()].reduce((n, part) => n + part.length, 0), 0) +
    [...artifacts.values()].reduce((sum, artifact) => sum + (artifact.content?.length ?? 0) + [...artifact.blocks.values()].reduce((n, part) => n + part.length, 0), 0);
  const reserveMemory = (additional: number) => { if (additional > MAX_BYTES || memory() + additional > MAX_MEMORY) throw new ProtocolError(413); };
  const body = async (request: Request, limit = MAX_BYTES): Promise<Buffer> => {
    if (Number(request.headers.get('content-length')) > limit) throw new ProtocolError(413);
    const reader = request.body?.getReader(); if (!reader) return Buffer.alloc(0);
    const bytes = Buffer.allocUnsafe(limit); let size = 0;
    try {
      while (true) {
        assertActive(); const next = await reader.read(); if (next.done) break;
        if (size + next.value.byteLength > limit) throw new ProtocolError(413);
        bytes.set(next.value, size); size += next.value.byteLength;
      }
      return Buffer.from(bytes.subarray(0, size));
    }
    finally { await reader.cancel().catch(() => {}); }
  };
  const jsonBody = async (request: Request): Promise<Record<string, unknown>> => {
    const value: unknown = JSON.parse((await body(request, 16_384)).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError(422);
    return value as Record<string, unknown>;
  };
  const sign = (method: string, id: string) => createHmac('sha256', secret).update(`${method}:${id}`).digest('base64url');
  const cacheSignature = (key: string, version: string) => sign('CACHE', JSON.stringify([key, version]));
  const blobURL = (method: string, id: string) => `${origin}_apis/results/artifacts/${id}/blob?sig=${sign(method, id)}`;
  const assertScope = (value: Record<string, unknown>) => {
    for (const [key, expected] of Object.entries(ids)) if (value[key] !== expected) throw new ProtocolError(403);
  };
  const app = new Hono();
  app.all('*', async c => {
    if (active >= 8) return c.json({ error: 'action_runtime_busy' }, 429);
    active++;
    try {
      return await owned((async () => {
        assertActive();
        const request = c.req.raw, url = new URL(request.url), path = url.pathname;
        const blob = path.match(/^\/_apis\/results\/artifacts\/([1-9][0-9]*)\/blob$/);
        const authenticated = equal(request.headers.get('authorization') ?? '', `Bearer ${token}`);
        if (blob) {
          if (!['GET', 'PUT'].includes(request.method) || !equal(url.searchParams.get('sig') ?? '', sign(request.method, blob[1]!))) throw new ProtocolError(401);
          const artifact = artifacts.get(blob[1]!); if (!artifact) throw new ProtocolError(404);
          if (request.method === 'GET') { if (!artifact.artifactId || !artifact.content) throw new ProtocolError(404); return new Response(Uint8Array.from(artifact.content), { headers: { 'content-type': 'application/zip' } }); }
          if (artifact.saved) throw new ProtocolError(409);
          const chunk = await body(request); assertActive();
          if (artifact.saved) throw new ProtocolError(409);
          rejectCredential(chunk);
          const comp = url.searchParams.get('comp');
          if (comp === 'block') {
            const id = text(url.searchParams.get('blockid'), 128);
            if (!/^[A-Za-z0-9+/=]+$/.test(id) || artifact.blocks.has(id) || artifact.blocks.size >= 128) throw new ProtocolError(409);
            if ([...artifact.blocks.values()].reduce((sum, part) => sum + part.length, 0) + chunk.length > MAX_BYTES) throw new ProtocolError(413);
            reserveMemory(chunk.length); artifact.blocks.set(id, chunk);
          } else if (comp === 'blocklist') {
            const xml = chunk.toString('utf8').replace(/^<\?xml[^?]*\?>\s*/, '');
            if (!/^<BlockList>\s*(?:<Latest>[A-Za-z0-9+/=]+<\/Latest>\s*)+<\/BlockList>$/.test(xml)) throw new ProtocolError(422);
            const keys = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/g)].map(match => match[1]!);
            if (new Set(keys).size !== keys.length || keys.some(key => !artifact.blocks.has(key))) throw new ProtocolError(422);
            const parts = keys.map(key => artifact.blocks.get(key)!); if (parts.reduce((n, part) => n + part.length, 0) > MAX_BYTES) throw new ProtocolError(413);
            const content = Buffer.concat(parts); rejectCredential(content);
            artifact.content = content; artifact.blocks.clear();
          } else if (comp === null) { reserveMemory(chunk.length); artifact.content = chunk; }
          else throw new ProtocolError(422);
          return new Response(null, { status: 201 });
        }
        if (path === '/_apis/artifactcache/archive' && request.method === 'GET') {
          const key = text(url.searchParams.get('key')), version = text(url.searchParams.get('version'));
          if (!equal(url.searchParams.get('sig') ?? '', cacheSignature(key, version))) throw new ProtocolError(401);
          const row = db.prepare<[string, string, string, string, number], CacheRow>('SELECT content FROM action_cache_entries WHERE namespace = ? AND owner_id = ? AND key = ? AND version = ? AND created_at >= ?').get(namespace, context.scope.ownerId, key, version, Date.now() - 7 * 86400_000);
          if (!row) throw new ProtocolError(404);
          return new Response(Uint8Array.from(row.content), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(row.content.length) } });
        }
        if (!authenticated) throw new ProtocolError(401);
        if (path === '/_apis/artifactcache/cache' && request.method === 'GET') {
          const keys = text(url.searchParams.get('keys'), 4096).split(','), version = text(url.searchParams.get('version'));
          if (keys.length > 32) throw new ProtocolError(422);
          for (const key of keys) {
            const row = db.prepare<[string, string, string, number, string, string, string, string], Pick<CacheRow, 'key' | 'created_at'>>(`SELECT key, created_at FROM action_cache_entries
              WHERE namespace = ? AND owner_id = ? AND version = ? AND created_at >= ? AND (key = ? OR substr(key, 1, length(?)) = ?)
              ORDER BY (key = ?) DESC, created_at DESC, key DESC LIMIT 1`).get(namespace, context.scope.ownerId, version, Date.now() - 7 * 86400_000, key, key, key, key);
            if (row) return Response.json({ cacheKey: row.key, cacheVersion: version, creationTime: new Date(row.created_at).toISOString(), archiveLocation: `${origin}_apis/artifactcache/archive?key=${encodeURIComponent(row.key)}&version=${encodeURIComponent(version)}&sig=${cacheSignature(row.key, version)}` });
          }
          return new Response(null, { status: 204 });
        }
        if (path === '/_apis/artifactcache/caches' && request.method === 'POST') {
          const value = await jsonBody(request), key = text(value.key), version = text(value.version);
          rejectCredential(key); rejectCredential(version);
          if (value.cacheSize !== undefined && (!Number.isSafeInteger(value.cacheSize) || (value.cacheSize as number) < 0)) throw new ProtocolError(422);
          if ((value.cacheSize as number) > MAX_BYTES) throw new ProtocolError(413);
          if (uploads.size >= 16) throw new ProtocolError(429);
          if ([...uploads.values()].some(item => item.key === key && item.version === version) || db.prepare('SELECT 1 FROM action_cache_entries WHERE namespace = ? AND owner_id = ? AND key = ? AND version = ?').get(namespace, context.scope.ownerId, key, version)) throw new ProtocolError(409);
          const id = ++sequence; uploads.set(String(id), { key, version, parts: new Map() });
          return Response.json({ cacheId: id });
        }
        const cache = path.match(/^\/_apis\/artifactcache\/caches\/([1-9][0-9]*)$/);
        if (cache) {
          const upload = uploads.get(cache[1]!); if (!upload) throw new ProtocolError(404);
          if (request.method === 'PATCH') {
            const range = request.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(?:\*|\d+)$/), start = Number(range?.[1]), end = Number(range?.[2]);
            if (!range || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= MAX_BYTES) throw new ProtocolError(422);
            const chunk = await body(request, end - start + 1); if (chunk.length !== end - start + 1) throw new ProtocolError(422);
            assertActive(); rejectCredential(chunk);
            if (uploads.get(cache[1]!) !== upload) throw new ProtocolError(409);
            if (upload.parts.size >= 128) throw new ProtocolError(429);
            if ([...upload.parts].some(([offset, part]) => start < offset + part.length && end >= offset)) throw new ProtocolError(409);
            reserveMemory(chunk.length); upload.parts.set(start, chunk); return new Response(null, { status: 204 });
          }
          if (request.method === 'POST') {
            const value = await jsonBody(request), parts = [...upload.parts].sort(([a], [b]) => a - b); let size = 0;
            for (const [offset, part] of parts) { if (offset !== size) throw new ProtocolError(422); size += part.length; }
            if (!size || value.size !== size) throw new ProtocolError(422);
            assertActive();
            const content = Buffer.concat(parts.map(([, part]) => part)); rejectCredential(content);
            db.transaction(() => {
              db.prepare('DELETE FROM action_cache_entries WHERE created_at < ?').run(Date.now() - 7 * 86400_000);
              const count = db.prepare<[string, string], { own: number; ownBytes: number; total: number; bytes: number }>('SELECT coalesce(sum(owner_id = ?), 0) AS own, coalesce(sum(CASE WHEN owner_id = ? THEN length(content) ELSE 0 END), 0) AS ownBytes, count(*) AS total, coalesce(sum(length(content)), 0) AS bytes FROM action_cache_entries').get(context.scope.ownerId, context.scope.ownerId);
              if (!count || count.own >= 128 || count.ownBytes + size > 32 * 1024 * 1024 || count.total >= 4096 || count.bytes + size > 256 * 1024 * 1024) throw new ProtocolError(429);
              if (db.prepare('SELECT 1 FROM action_cache_entries WHERE namespace = ? AND owner_id = ? AND key = ? AND version = ?').get(namespace, context.scope.ownerId, upload.key, upload.version)) throw new ProtocolError(409);
              db.prepare('INSERT INTO action_cache_entries VALUES (?, ?, ?, ?, ?, ?)').run(namespace, context.scope.ownerId, upload.key, upload.version, content, Date.now());
            }).immediate();
            uploads.delete(cache[1]!); return new Response(null, { status: 204 });
          }
        }
        const twirp = path.match(/^\/twirp\/github\.actions\.results\.api\.v1\.ArtifactService\/([A-Za-z]+)$/);
        if (twirp && request.method === 'POST') {
          const value = await jsonBody(request); assertScope(value);
          if (twirp[1] === 'CreateArtifact') {
            const name = text(value.name, 180);
            if (!createRunArtifactSchema.shape.name.safeParse(`${name}.zip`).success) throw new ProtocolError(422);
            if (artifacts.size >= 16 || [...artifacts.values()].some(item => item.name === name)) throw new ProtocolError(409);
            const id = String(++sequence); artifacts.set(id, { name, createdAt: new Date().toISOString(), blocks: new Map() });
            return Response.json({ ok: true, signed_upload_url: blobURL('PUT', id) });
          }
          if (twirp[1] === 'ListArtifacts') return Response.json({ artifacts: [...artifacts].filter(([, artifact]) => artifact.artifactId &&
            (!value.name_filter || unwrap(value.name_filter) === artifact.name)).filter(([id]) => !value.id_filter || unwrap(value.id_filter) === id)
            .map(([id, artifact]) => ({ ...ids, database_id: id, name: artifact.name, size: String(artifact.content!.length), created_at: artifact.createdAt, ...(artifact.digest ? { digest: artifact.digest } : {}) })) });
          const entry = [...artifacts].find(([, artifact]) => artifact.name === value.name); if (!entry) throw new ProtocolError(404);
          const [id, artifact] = entry;
          if (twirp[1] === 'FinalizeArtifact') {
            if (!artifact.content?.length || String(artifact.content.length) !== String(value.size)) throw new ProtocolError(422);
            if (value.hash !== undefined) {
              const digest = text(unwrap(value.hash));
              if (digest !== `sha256:${createHash('sha256').update(artifact.content).digest('hex')}`) throw new ProtocolError(422);
              artifact.digest = digest;
            }
            artifact.saved ??= (async () => { assertActive(); const saved = await context.saveArtifact({ name: `${artifact.name}.zip`, mediaType: 'application/zip', contentBase64: artifact.content!.toString('base64') }); assertActive(); artifact.artifactId = saved.artifactId; return saved.artifactId; })();
            await artifact.saved;
            return Response.json({ ok: true, artifact_id: id });
          }
          if (twirp[1] === 'GetSignedArtifactURL') { if (!artifact.artifactId) throw new ProtocolError(404); return Response.json({ signed_url: blobURL('GET', id) }); }
          throw new ProtocolError(422);
        }
        throw new ProtocolError(404);
      })());
    } catch (error) { return c.json({ error: 'action_runtime_request_rejected' }, error instanceof ProtocolError ? error.status : 422); }
    finally { active--; }
  });
  const server = serve({ fetch: app.fetch, hostname, port: 0 });
  if ('requestTimeout' in server) server.requestTimeout = 5000;
  if ('headersTimeout' in server) server.headersTimeout = 5000;
  server.maxConnections = 16;
  try { if (!server.listening) await once(server, 'listening'); }
  catch (error) { db.close(); throw error; }
  const address = server.address(); if (!address || typeof address === 'string') { server.close(); db.close(); throw new Error('action_runtime_listen_failed'); }
  origin = `http://${hostname}:${address.port}/`;
  return { environment: { ACTIONS_RUNTIME_URL: origin, ACTIONS_CACHE_URL: origin, ACTIONS_RESULTS_URL: origin, ACTIONS_RUNTIME_TOKEN: token, ACTIONS_CACHE_SERVICE_V2: '' },
    close() { return closing ??= (async () => { controller.abort(); if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); while (operations.size) await Promise.allSettled([...operations]); uploads.clear(); artifacts.clear(); db.close(); })(); } };
}
