import { createHmac, timingSafeEqual } from 'node:crypto';
import type { HistoryGrant } from './applications';
import type { Agent, User } from '@ganyx/contracts';
import { IdentityStore } from './identity';
import { ApiError, notFound } from './errors';
import type { TokenService } from './tokens';

export interface AuthContext { user: User; token: string; method: 'cookie' | 'bearer'; grant?: HistoryGrant }
export function assertTokenAgent(auth: AuthContext, agentId: string) {
  if (auth.grant && !auth.grant.agentIds.includes(agentId)) throw notFound();
}
export function agentForAuth(auth: AuthContext, agent: Agent): Agent {
  if (!auth.grant) return agent;
  return { ...agent, allowedActions: agent.allowedActions.filter(action => action === 'view' || (action === 'use' && auth.grant!.scopes.includes('runs:write'))) };
}

export class AuthService {
  readonly #attempts = new Map<string, { count: number; expiresAt: number }>();
  #inFlight = 0;
  constructor(readonly identity: IdentityStore, readonly origin: string, readonly key: Uint8Array, readonly registrationEnabled = true, readonly tokens?: TokenService, readonly canRegister: () => boolean = () => registrationEnabled) {}

  csrf(token: string) { return createHmac('sha256', this.key).update('ganyx-csrf-v1:').update(token).digest('base64url'); }
  validateCsrf(token: string, value: string) {
    const expected = Buffer.from(this.csrf(token)), supplied = Buffer.from(value);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  async #limited<T>(ip: string, operation: () => Promise<T>): Promise<T> {
    const now = Date.now();
    for (const [id, bucket] of this.#attempts) if (bucket.expiresAt <= now) this.#attempts.delete(id);
    let bucket = this.#attempts.get(ip);
    if (!bucket) {
      if (this.#attempts.size >= 5000) throw new ApiError('rate_limited', 429, 'Too many requests; retry later');
      bucket = { count: 0, expiresAt: now + 60_000 };
      this.#attempts.set(ip, bucket);
    }
    if (++bucket.count > 20 || this.#inFlight >= 4) throw new ApiError('rate_limited', 429, 'Too many requests; retry later');
    this.#inFlight++;
    try { return await operation(); } finally { this.#inFlight--; }
  }
  register(username: string, password: string, ip: string) {
    if (!this.canRegister()) throw new ApiError('registration_disabled', 403, 'Account registration is disabled on this instance');
    return this.#limited(ip, async () => {
      try { return await this.identity.createUser(username, password, () => {
        if (!this.canRegister()) throw new ApiError('registration_disabled', 403, 'Account registration is disabled on this instance');
      }); }
      catch (error) {
        if (error instanceof Error && error.message === 'username_taken') throw new ApiError('username_taken', 409, 'Username unavailable');
        throw error;
      }
    });
  }
  login(username: string, password: string, ip: string) {
    return this.#limited(ip, async () => {
      const user = await this.identity.authenticate(username, password);
      if (!user) throw new ApiError('invalid_credentials', 401, 'Incorrect username or password');
      return { user, ...this.identity.createSession(user.id) };
    });
  }
  resolve(token: string, method: AuthContext['method']): AuthContext {
    if (method === 'bearer' && /^gax_[A-Za-z0-9_-]{43}$/.test(token)) {
      const resolved = this.tokens?.resolve(token);
      if (!resolved) throw new ApiError('unauthenticated', 401, 'Application token expired or was revoked');
      return { ...resolved, token, method };
    }
    const user = this.identity.resolveSession(token);
    if (!user) throw new ApiError('unauthenticated', 401, 'Sign in first');
    return { user, token, method };
  }
}
