import { fetch } from 'undici';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpToolsSpec } from '@ganyx/contracts';
import { pinTarget, type NetworkPolicy } from './network';

/** SDK owns MCP framing and sessions; this seam owns only bounded, pinned HTTP I/O. */
export function createMcpTransport(spec: McpToolsSpec, headers: Record<string, string>, network: NetworkPolicy,
  ownerSignal: AbortSignal, authorize: () => void) {
  const endpoint = new URL(spec.baseURL), closed = new AbortController();
  let target: ReturnType<typeof pinTarget> | undefined;
  let closePromise: Promise<void> | undefined;
  let failConnection = () => {};
  const guardedFetch: FetchLike = async (value, init) => {
    const request = new Request(value, init), url = new URL(request.url), method = request.method.toUpperCase();
    const cleanup = ownerSignal.aborted && method === 'DELETE' && url.href === endpoint.href;
    if (closed.signal.aborted || url.origin !== endpoint.origin || url.username || url.password || url.hash ||
      !['GET', 'POST', 'DELETE'].includes(method)) throw new Error('MCP destination denied');
    authorize();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), cleanup ? 1_000 : spec.timeoutMs);
    const signal = AbortSignal.any(cleanup ? [deadline.signal, closed.signal] : [deadline.signal, closed.signal, ownerSignal, request.signal]);
    let release = () => clearTimeout(timer);
    try {
      signal.throwIfAborted();
      target ??= pinTarget(endpoint.origin, network, undefined, signal);
      const pinned = await target;
      const body = method === 'POST' ? await request.text() : undefined;
      if (body && Buffer.byteLength(body) > 128_000) throw new Error('MCP request limit exceeded');
      const outgoing = new Headers(request.headers);
      for (const [key, secret] of Object.entries(headers)) outgoing.set(key, secret);
      authorize(); signal.throwIfAborted();
      const response = await fetch(url, { method, headers: Object.fromEntries(outgoing.entries()), ...(body === undefined ? {} : { body }),
        dispatcher: pinned.dispatcher, redirect: 'error', signal });
      authorize(); signal.throwIfAborted();
      // Connection startup is bounded by native MCP activation; established GET belongs to its scope.
      if (method === 'GET') clearTimeout(timer);
      const reader = response.body?.getReader();
      if (!reader) { release(); return new Response(null, { status: response.status, headers: Object.fromEntries(response.headers.entries()) }); }
      let bytes = 0, released = false, cancelled = false;
      const abort = () => { void reader.cancel().catch(() => {}); release(); };
      release = () => {
        if (released) return;
        released = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const bounded = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            signal.throwIfAborted(); authorize();
            const part = await reader.read();
            if (cancelled) return;
            signal.throwIfAborted(); authorize();
            if (part.done) {
              release(); controller.close();
              // EventSource otherwise reconnects with a stale session and tool snapshot.
              if (spec.transport === 'sse' && method === 'GET') failConnection();
              return;
            }
            bytes += part.value.byteLength;
            if (bytes > spec.maxResponseBytes) throw new Error('MCP response limit exceeded');
            controller.enqueue(part.value);
          } catch {
            release(); await reader.cancel().catch(() => {});
            if (cancelled) return;
            controller.error(new Error('MCP response failed'));
            if (!ownerSignal.aborted && !closed.signal.aborted) failConnection();
          }
        },
        async cancel(reason) { cancelled = true; release(); await reader.cancel(reason); },
      });
      return new Response(bounded, { status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers.entries()) });
    } catch {
      release();
      if (!ownerSignal.aborted && !closed.signal.aborted) failConnection();
      throw new Error('MCP request failed');
    }
  };
  const transport = spec.transport === 'sse'
    ? new SSEClientTransport(endpoint, { fetch: guardedFetch, eventSourceInit: { fetch: guardedFetch } })
    : new StreamableHTTPClientTransport(endpoint, { fetch: guardedFetch,
      reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 } });
  const originalClose = transport.close.bind(transport);
  transport.close = () => closePromise ??= (async () => {
    closed.abort();
    try { await originalClose(); }
    finally { await target?.then(value => value.close(), () => {}); }
  })();
  // A broken HTTP response must reject pending RPCs now, not leave the SDK waiting for its longer default deadline.
  failConnection = () => { void transport.close().catch(() => {}); };
  return transport;
}
