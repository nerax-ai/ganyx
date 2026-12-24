import type Database from 'better-sqlite3';
import type { GatewayChange, GatewayView, ModelGateway } from '@synax-ai/server';
import type { Administration } from './administration';
import type { ConnectionService } from './connections';
import { ApiError, notFound } from './errors';

const groupNotGranted = () => new ApiError('model_not_granted', 403, 'This account is not authorized to use the platform model group');
export class ModelAccess {
  constructor(
    readonly db: Database.Database,
    readonly gateway: ModelGateway,
    readonly admin: Administration,
    readonly connections: ConnectionService,
    readonly mode: 'embedded' | 'remote',
    readonly onRevoked: (owner: string, connection: string) => void,
  ) {}
  async view() {
    try {
      return await this.gateway.snapshot();
    } catch {
      throw new ApiError('model_gateway_unavailable', 503, 'Cannot connect to Synax management service');
    }
  }
  async change(actor: string, input: GatewayChange) {
    this.admin.assert(actor);
    const deletedRef =
      input.action === 'deleteGroup' ? (await this.view()).groups.find((g) => g.id === input.id)?.ref : undefined;
    this.admin.assert(actor);
    let result: GatewayView;
    try {
      result = await this.gateway.change(input);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const code = error instanceof Error ? error.message : '';
      if (code === 'gateway_conflict') throw new ApiError(code, 409, 'Model configuration changed; refresh and retry');
      if (code === 'provider_in_use') throw new ApiError(code, 409, 'Model groups still reference this provider');
      if (code === 'new_key_required') throw new ApiError(code, 422, 'Adding a provider or changing its address or protocol requires a new key');
      if (code === 'duplicate_member') throw new ApiError(code, 422, 'A provider model cannot be added twice');
      if (['unknown_group', 'unknown_provider', 'invalid_gateway_request'].includes(code))
        throw new ApiError('invalid_model_config', 422, 'Invalid model group or provider configuration');
      throw new ApiError('model_gateway_unavailable', 503, 'Synax could not save this change; check network policy, configuration and service status');
    }
    this.db
      .transaction(() => {
        if (deletedRef) {
          this.db.prepare('DELETE FROM platform_model_grants WHERE group_ref=?').run(deletedRef);
          this.db.prepare("DELETE FROM platform_metadata WHERE key='default-model' AND value=?").run(deletedRef);
        }
        this.admin.audit(actor, 'models.' + input.action, input.id);
      })
      .immediate();
    if (deletedRef) {
      const rows = this.db
        .prepare<
          [string],
          { id: string; owner: string }
        >('SELECT c.id,c.owner_id AS owner FROM connections c JOIN platform_model_bindings b ON c.id=b.id WHERE b.group_ref=?')
        .all(deletedRef);
      for (const row of rows) this.onRevoked(row.owner, row.id);
    }
    return result;
  }
  grants(ref: string) {
    return this.db
      .prepare<
        [string],
        { userId: string; username: string }
      >('SELECT u.id AS userId,u.username FROM platform_model_grants g JOIN users u ON u.id=g.user_id WHERE group_ref=? ORDER BY username')
      .all(ref);
  }
  async grant(actor: string, ref: string, userId: string, enabled: boolean) {
    if (enabled && !(await this.view()).groups.some((g) => g.ref === ref)) throw notFound();
    const ids = this.db
      .transaction(() => {
        this.admin.assert(actor);
        if (!this.db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw notFound();
        if (enabled)
          this.db
            .prepare('INSERT OR IGNORE INTO platform_model_grants(group_ref,user_id) VALUES(?,?)')
            .run(ref, userId);
        else this.db.prepare('DELETE FROM platform_model_grants WHERE group_ref=? AND user_id=?').run(ref, userId);
        this.admin.audit(actor, enabled ? 'models.grant' : 'models.revoke', ref + '/' + userId);
        return enabled
          ? []
          : this.db
              .prepare<
                [string, string],
                { id: string }
              >('SELECT c.id FROM connections c JOIN platform_model_bindings b ON c.id=b.id WHERE c.owner_id=? AND b.group_ref=?')
              .all(userId, ref);
      })
      .immediate();
    for (const row of ids) this.onRevoked(userId, row.id);
    return this.grants(ref);
  }
  #allows(owner: string, ref: string) {
    return this.db
      .prepare(
        'SELECT 1 FROM platform_model_grants g JOIN users u ON g.user_id=u.id WHERE g.user_id=? AND g.group_ref=? AND u.enabled=1',
      )
      .get(owner, ref);
  }
  async choices(owner: string) {
    const allowed = new Set(
      this.db
        .prepare<[string], { ref: string }>('SELECT group_ref AS ref FROM platform_model_grants WHERE user_id=?')
        .all(owner)
        .map((g) => g.ref),
    );
    if (!allowed.size) return [];
    const def = this.admin.settings().defaultModel;
    return (await this.view()).groups
      .filter((g) => allowed.has(g.ref))
      .map((g) => ({
        id: g.id,
        ref: g.ref,
        ready: g.ready,
        preferred: g.ref === def,
      }));
  }
  async bind(owner: string, ref?: string) {
    const chosen = ref ?? this.admin.settings().defaultModel;
    if (!chosen || !this.#allows(owner, chosen)) throw groupNotGranted();
    const group = (await this.view()).groups.find((g) => g.ref === chosen);
    if (!group?.ready) throw new ApiError('model_group_unavailable', 409, 'This model group is not ready or has been removed');
    if (!this.#allows(owner, chosen)) throw groupNotGranted();
    return this.connections.bindPlatform(owner, {
      ref: chosen,
      id: group.id,
    });
  }
}
