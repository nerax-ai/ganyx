import { HttpError } from './kubernetes-contracts';

export async function readBounded(response: Response, maximum: number, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, {once:true});
  try {
    while (true) {
      signal?.throwIfAborted();
      const {done,value} = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new HttpError(413, 'Response exceeds byte limit; narrow the query');
      chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function redactText(text: string): string {
  return text.replace(/\bBearer\s+[^\s"'<>]+/gi,'Bearer [REDACTED]')
    .replace(/\b(password|passwd|token|api[_-]?key|secret|credential)["']?\s*([=:])\s*["']?[^\s,"'}]+/gi,'$1$2[REDACTED]');
}
export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 24) return '[depth limited]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(v => sanitize(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = Object.create(null);
  for (const [key,item] of Object.entries(value)) {
    if (['annotations','managedFields','env','envFrom','command','args','data','binaryData','stringData'].includes(key) || /password|passwd|api[_-]?key|token|secret|credential|private.?key|client.?key/i.test(key)) {
      output[key] = '[REDACTED]';
    } else output[key] = sanitize(item, depth + 1);
  }
  return output;
}
export function boundedOutput(value: unknown): unknown {
  const clean = sanitize(value);
  const text = JSON.stringify(clean);
  return Buffer.byteLength(text) <= 32768 ? clean : {truncated:true, preview:text.slice(0,8000), hint:'Narrow resource/name/labelSelector or reduce limit'};
}
