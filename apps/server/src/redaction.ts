import { redactSecrets } from '@synax-ai/sdk';

const knownSecrets = (values: readonly string[]) => [...new Set(values.flatMap(value => [value, ...(/^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(value)?.slice(1) ?? [])]).filter(Boolean))].sort((a, b) => b.length - a.length);
const literalPattern = (secrets: readonly string[]) => secrets.length ? new RegExp(secrets.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : undefined;

// Tool responses can introduce credentials not present in the Run bindings.
// Inspect explicit credential fields only, never identifiers inside source text.
const credentialField = /^(?:authorization|proxy-authorization|cookie|set-cookie|(?:x[-_])?api[-_]?key|(?:private|signing)[-_]?key|password|secrets?|client[-_]?secret|credentials?|(?:access|refresh|auth|id)?[-_]?token)$/i;

/** Preserve business JSON. Match actual bound values, not code or arbitrary field names. */
export function createBoundRedactor(values: readonly string[], source: 'business' | 'tool' = 'business') {
  const pattern = literalPattern(knownSecrets(values));
  const mask = (value: string) => pattern ? value.replace(pattern, '[REDACTED]') : value;
  return <T>(value: T): T => {
    if (typeof value === 'string') return mask(value) as T;
    if (value === undefined) return value;
    return JSON.parse(JSON.stringify(value, function (key, item) {
      if (source === 'tool' && (credentialField.test(key) ||
        (key === 'value' && ['env', 'inline', 'secret_source'].includes(this.source)))) return '[REDACTED]';
      return typeof item === 'string' ? mask(item) : item;
    }));
  };
}

/** Strict masking for diagnostics, decisions and external notifications, not execution data. */
export function createSecretRedactor(values: readonly string[]) {
  const bound = createBoundRedactor(values);
  return <T>(value: T): T => redactSecrets(bound(value));
}

/** Only hold possible credential prefixes, regardless of model chunk boundaries. */
export function createTextStreamRedactor(values: readonly string[]) {
  const secrets = knownSecrets(values), pattern = literalPattern(secrets);
  const scrub = (value: string) => pattern ? value.replace(pattern, '[REDACTED]') : value;
  let pending = '';
  return {
    write(chunk: string) {
      pending += chunk;
      let held = 0;
      for (const secret of secrets) for (let size = Math.min(secret.length - 1, pending.length); size > held; size--) {
        if (pending.endsWith(secret.slice(0, size))) { held = size; break; }
      }
      let end = pending.length - held;
      // Never cut through a complete match when its suffix also starts another credential.
      if (pattern) for (const match of pending.matchAll(pattern)) {
        if (match.index < end && match.index + match[0].length > end) end = match.index;
      }
      const ready = pending.slice(0, end);
      pending = pending.slice(end);
      return scrub(ready);
    },
    flush() { const remaining = pending; pending = ''; return scrub(remaining); },
  };
}
