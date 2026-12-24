import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

type SecretBinding = { ownerId: string; connectionId: string };
const aad = ({ ownerId, connectionId }: SecretBinding) => {
  if (!ownerId || !connectionId) throw new Error('invalid_secret_binding');
  return Buffer.from(JSON.stringify(['ganyx', 'v1', ownerId, connectionId]));
};

/** Encryption only. Resource authorization must happen before invoking this server-internal API. */
export class SecretBox {
  readonly #key: Buffer;
  constructor(key: Uint8Array) {
    if (key.byteLength !== 32) throw new Error('invalid_master_key');
    this.#key = Buffer.from(key);
  }

  seal(value: string, binding: SecretBinding): string {
    if (!value || Buffer.byteLength(value) > 16_384) throw new Error('invalid_secret');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(aad(binding));
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`;
  }

  open(envelope: string, binding: SecretBinding): string {
    try {
      if (!/^v1\.[A-Za-z0-9_-]+$/.test(envelope) || envelope.length > 22_000) throw new Error();
      const bytes = Buffer.from(envelope.slice(3), 'base64url');
      if (bytes.length <= 28 || bytes.toString('base64url') !== envelope.slice(3)) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(0, 12));
      decipher.setAAD(aad(binding));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('invalid_secret');
    }
  }
}
