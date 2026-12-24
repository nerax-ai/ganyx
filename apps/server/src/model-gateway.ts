import { hkdfSync } from 'node:crypto';
import { fetch } from 'undici';
import { ManagedGateway, remoteGateway, type ModelGateway, type GatewayTokens } from '@synax-ai/server';
import { endpointURL, pinTarget, type NetworkPolicy } from './network';
import { managedProvider } from './model-provider';

export type ModelGatewayOptions =
  | { mode: 'embedded'; file: string }
  | { mode: 'remote'; url: string; tokens: GatewayTokens };
export function openGateway(config: ModelGatewayOptions | undefined, key: Uint8Array, network: NetworkPolicy) {
  if (config?.mode === 'remote') {
    const base = endpointURL(config.url, network);
    const models = remoteGateway(config.tokens, async (path, init) => {
      const target = await pinTarget(base.href, network, undefined, init.signal ?? undefined);
      try {
        const response = await fetch(target.url(path), {
          method: init.method,
          headers: init.headers as Record<string, string>,
          body: init.body as string | undefined,
          signal: init.signal,
          redirect: 'error',
          dispatcher: target.dispatcher,
        });
        const headers = Object.fromEntries(response.headers.entries());
        if (!response.body) {
          await target.close();
          return new Response(null, { status: response.status, headers });
        }
        const reader = response.body.getReader();
        let stopped = false;
        const stop = async () => {
          if (stopped) return;
          stopped = true;
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          await target.close();
        };
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            try {
              const result = await reader.read();
              if (stopped) return;
              if (result.done) {
                c.close();
                await stop();
              } else c.enqueue(result.value);
            } catch (error) {
              if (stopped) return;
              c.error(error);
              await stop();
            }
          },
          cancel: stop,
        });
        return new Response(body, { status: response.status, headers });
      } catch (error) {
        await target.close();
        throw error;
      }
    });
    return { models, close: async () => {} };
  }
  const models = new ManagedGateway({
    file: config?.file,
    key: new Uint8Array(hkdfSync('sha256', key, 'ganyx', 'synax-managed-v1', 32)),
    provider: managedProvider(network),
  });
  return { models: models as ModelGateway, close: () => models.close() };
}
