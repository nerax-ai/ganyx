import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ArtifactService, emptyArtifactSnapshot, type ArtifactRepository, type ArtifactStoreSnapshot } from '@cortx/runtime';
import type { PortableActorEnvelope } from '@cortx/sdk';
import { createRunArtifactSchema, type Run } from '@ganyx/contracts';
import type { RunService } from './runs';
import { ApiError, notFound } from './errors';

const MAX_BYTES = 2 * 1024 * 1024;
const actor = (owner: string): PortableActorEnvelope => ({ schemaVersion: 1, actorId: owner, principalId: owner,
  kind: 'agent', authenticated: true, executionProfile: 'standard', capabilities: [], delegationChain: [] });
const size = (snapshot: ArtifactStoreSnapshot) => snapshot.artifacts.reduce((sum, record) => sum + record.artifact.size, 0);

/** Native artifact catalog/content, stored once per Run. RunService remains the sole ownership ledger. */
export class RunArtifactService {
  constructor(readonly db: Database.Database, readonly runs: RunService) {}
  #repository(owner: string, run: Run, assertWritable: () => void = () => {}): ArtifactRepository {
    const read = (): ArtifactStoreSnapshot => {
      this.runs.get(owner, run.id);
      const row = this.db.prepare<[string], { snapshot: string }>('SELECT snapshot FROM run_artifact_stores WHERE run_id = ?').get(run.id);
      return row ? JSON.parse(row.snapshot) : emptyArtifactSnapshot();
    };
    return {
      load: async () => read(),
      compareAndSwap: async (expected, next) => this.db.transaction(() => {
        assertWritable();
        const current = read();
        if (current.generation !== expected) return false;
        const bytes = size(next);
        if (next.artifacts.length > 16 || bytes > 8 * 1024 * 1024) throw new ApiError('artifact_limit', 429, 'Each Run allows at most 16 artifacts totaling 8 MiB');
        const used = this.db.prepare<[string], { bytes: number }>(`SELECT coalesce(sum(s.bytes), 0) AS bytes
          FROM run_artifact_stores s JOIN runs r ON r.id = s.run_id WHERE r.owner_id = ?`).get(owner)!.bytes;
        if (used - size(current) + bytes > 128 * 1024 * 1024) throw new ApiError('artifact_limit', 429, 'Personal artifacts reached 128 MiB; delete unneeded artifacts or sessions');
        this.db.prepare('INSERT INTO run_artifact_stores (run_id, snapshot, bytes) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET snapshot = excluded.snapshot, bytes = excluded.bytes').run(run.id, JSON.stringify(next), bytes);
        return true;
      }).immediate(),
    };
  }
  /** Trusted host only: scope is captured from the active Session, never from tool input. */
  async create(sessionId: string, raw: unknown, producingActionId: string, assertAllowed: () => void = () => {}) {
    const scope = this.runs.executionScope(sessionId), run = this.runs.get(scope.ownerId, scope.runId);
    const parsed = createRunArtifactSchema.safeParse(raw);
    if (!parsed.success || !producingActionId || producingActionId.length > 512) throw new ApiError('invalid_artifact', 422, 'Invalid artifact name, type or content');
    const value = parsed.data, bytes = Buffer.from(value.contentBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== value.contentBase64) throw new ApiError('invalid_artifact', 422, 'Artifact must use standard Base64 and decode to at most 2 MiB');
    const text = bytes.toString('latin1');
    if (scope.scrub(text) !== text || scope.scrub(bytes.toString('utf8')) !== bytes.toString('utf8') || scope.scrub(value.name) !== value.name) throw new ApiError('artifact_contains_secret', 422, 'Artifact contains known credentials from the current run and was not saved');
    const repository = this.#repository(scope.ownerId, run, () => { scope.assertActive(); assertAllowed(); });
    const input = { ...value, actor: actor(scope.ownerId), artifactId: randomUUID(), projectId: run.instanceId, sessionId,
      profileId: 'ganyx', now: Date.now(), source: { projectId: run.instanceId, sessionId, turnId: run.id, producingActionId } };
    const operation = (async () => {
      for (let attempt = 0; attempt < 16; attempt++) {
        try { return await new ArtifactService(repository).create(input); }
        catch (error) { if (!(error instanceof Error) || (error as { code?: string }).code !== 'revision_conflict') throw error; }
      }
      throw new ApiError('artifact_conflict', 409, 'Artifact is changing; retry');
    })();
    scope.own(operation);
    const artifact = await operation;
    scope.emit('artifact_created', artifact);
    return artifact;
  }
  async list(owner: string, runId: string) {
    const run = this.runs.get(owner, runId);
    return new ArtifactService(this.#repository(owner, run)).list(run.sessionId, actor(owner), 'ganyx');
  }
  async get(owner: string, runId: string, artifactId: string) {
    return this.#read(owner, runId, native => native.get(artifactId, actor(owner), 'ganyx'));
  }
  async preview(owner: string, runId: string, artifactId: string) {
    return this.#read(owner, runId, native => native.preview(artifactId, actor(owner), 'ganyx'));
  }
  async #read<T>(owner: string, runId: string, read: (native: ArtifactService) => Promise<T>) {
    const run = this.runs.get(owner, runId);
    try { return await read(new ArtifactService(this.#repository(owner, run))); }
    catch (error) {
      if (error instanceof Error && ['artifact_not_found', 'permission_denied'].includes((error as { code?: string }).code ?? '')) throw notFound();
      throw error;
    }
  }
  async delete(owner: string, runId: string, artifactId: string) {
    const run = this.runs.get(owner, runId), repository = this.#repository(owner, run);
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await repository.load();
      if (!snapshot.artifacts.some(record => record.artifact.artifactId === artifactId)) throw notFound();
      if (await repository.compareAndSwap(snapshot.generation, { ...snapshot, generation: snapshot.generation + 1,
        artifacts: snapshot.artifacts.filter(record => record.artifact.artifactId !== artifactId) })) return;
    }
    throw new ApiError('artifact_conflict', 409, 'Artifact changed; refresh and retry');
  }
}
