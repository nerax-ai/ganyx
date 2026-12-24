import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { fetch } from 'undici';
import { z } from 'zod';
import { bindGiteaSchema, jsonValueSchema } from '@ganyx/contracts';
import type { ChannelService } from './channels';
import type { ToolConnectionService } from './tool-connections';
import type { InstanceService } from './instances';
import { pinTarget, type NetworkPolicy } from './network';
import { ApiError } from './errors';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const account = z.object({ id: z.number().int().positive(), login: z.string().min(1).max(256) });
export const giteaEventSchema = z.object({
  repository: z.object({ id: z.number().int().positive(), full_name: z.string().min(1).max(201) }).passthrough(),
  sender: account.passthrough(), action: z.string().max(128).optional(),
}).passthrough().refine(value => jsonValueSchema.safeParse(value).success, 'Gitea event must be bounded JSON');
export const giteaReceiptSchema = z.union([
  z.object({ disposition: z.literal('ignored') }).strict(),
  z.object({ disposition: z.literal('accepted'), runId: z.string(), sessionId: z.string() }).strict(),
]);

export class GiteaService {
  readonly #shutdown = new AbortController();
  readonly #binding = new Set<Promise<unknown>>();
  constructor(readonly channels: ChannelService, readonly connections: ToolConnectionService, readonly instances: InstanceService, readonly network: NetworkPolicy = {}) {}
  async receive(channelId: string, body: Uint8Array, headers: Headers) {
    if (this.#shutdown.signal.aborted) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    const context = this.channels.adapterContext(channelId, 'gitea');
    if (body.byteLength > 65_536) throw new ApiError('request_too_large', 413, 'Gitea request exceeds the size limit');
    const signature = headers.get('x-gitea-signature') ?? '';
    const expected = createHmac('sha256', context.signingSecret).update(body).digest('hex');
    if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
      throw new ApiError('invalid_webhook_signature', 401, 'Invalid Gitea signature');
    const kind = headers.get('x-gitea-event') ?? '';
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(kind)) throw new ApiError('invalid_request', 400, 'Missing valid Gitea event type');
    let payload: z.output<typeof giteaEventSchema>;
    try { payload = giteaEventSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body))); }
    catch { throw new ApiError('invalid_request', 400, 'Gitea must be valid UTF-8 repository event JSON'); }
    if (payload.repository.id !== context.gitea.repositoryId || payload.repository.full_name !== context.gitea.repository)
      throw new ApiError('gitea_repository_denied', 403, 'Gitea repository mismatch');
    if (!context.gitea.events.includes(kind) || (context.gitea.actions && !context.gitea.actions.includes(payload.action ?? '')))
      return { disposition: 'ignored' as const };
    // Gitea signs neither event type nor delivery ID. Content identity prevents a changed delivery header replaying the same body.
    const receipt = await this.channels.receiveVerifiedAdapter(channelId, {
      id: `gitea:${hash(body)}`, type: 'message', actor: String(payload.sender.id), conversation: `repository:${context.gitea.repositoryId}`,
      input: { event: kind, payload },
    }, createHash('sha256').update(`${kind}\0`).update(body).digest('hex'), context.generation);
    return giteaReceiptSchema.parse(receipt);
  }
  bind(owner: string, channelId: string, raw: unknown, signal?: AbortSignal) {
    if (this.#shutdown.signal.aborted) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    if (this.#binding.size >= 128) throw new ApiError('webhook_limit', 429, 'Too many concurrent Gitea identity verifications');
    const done = this.#bind(owner, channelId, raw, signal).finally(() => this.#binding.delete(done));
    this.#binding.add(done);
    return done;
  }
  async #bind(owner: string, channelId: string, raw: unknown, requestSignal?: AbortSignal) {
    const input = bindGiteaSchema.parse(raw), context = this.channels.adapterContext(channelId, 'gitea');
    this.instances.resolve(owner, input.instanceId);
    const credential = this.connections.resolve(owner, input.connectionId, context.gitea.origin);
    const signal = AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(5000), ...(requestSignal ? [requestSignal] : [])]);
    const target = await pinTarget(context.gitea.origin, this.network, undefined, signal);
    let identity: z.output<typeof account>;
    try {
      this.connections.resolve(owner, input.connectionId, context.gitea.origin, credential.revision);
      const response = await fetch(target.url('api/v1/user'), { method: 'GET', redirect: 'error', dispatcher: target.dispatcher,
        signal, headers: { ...credential.headers, accept: 'application/json' } });
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('identity_rejected'); }
      const reader = response.body.getReader();
      let size = 0, text = '';
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const part = await reader.read(); if (part.done) break;
          size += part.value.byteLength; if (size > 65_536) throw new Error('identity_too_large');
          text += decoder.decode(part.value, { stream: true });
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); }
      identity = account.parse(JSON.parse(text));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('gitea_identity_failed', 422, 'Cannot verify Gitea personal identity; check connection and permissions');
    } finally { await target.close(); }
    signal.throwIfAborted();
    this.connections.resolve(owner, input.connectionId, context.gitea.origin, credential.revision);
    if (this.channels.adapterContext(channelId, 'gitea').generation !== context.generation)
      throw new ApiError('channel_changed', 409, 'Channel configuration changed');
    return this.channels.bindVerifiedAdapter(owner, channelId, input.instanceId, String(identity.id), `repository:${context.gitea.repositoryId}`, context.generation);
  }
  async close() {
    this.#shutdown.abort();
    await Promise.allSettled([...this.#binding]);
  }
}
