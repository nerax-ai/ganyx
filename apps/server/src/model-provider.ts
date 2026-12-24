import { fetch } from 'undici';
import type { Provider } from '@synax-ai/sdk';
import { OpenAIChatProvider } from '@synax-ai/provider-openai-chat';
import { OpenAIResponsesProvider } from '@synax-ai/provider-openai-responses';
import { AnthropicProvider } from '@synax-ai/provider-anthropic';
import { pinTarget, endpointURL, type NetworkPolicy } from './network';
import { ApiError } from './errors';

/** Implements the three public ProviderTransport methods while enforcing the platform's pinned egress policy. */
class ModelTransport {
  constructor(
    readonly target: Awaited<ReturnType<typeof pinTarget>>,
    readonly signal: AbortSignal,
  ) {}
  async *#chunks(path: string, body: unknown, headers: Readonly<Record<string, string>>, signal?: AbortSignal) {
    const response = await fetch(this.target.url(path), {
      method: 'POST',
      redirect: 'error',
      dispatcher: this.target.dispatcher,
      headers: { 'content-type': 'application/json', accept: 'text/event-stream, application/json', ...headers },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([this.signal, signal]) : this.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new ApiError('model_request_failed', 422, `Model request failed (HTTP ${response.status})`), {
        statusCode: response.status,
      });
    }
    const reader = response.body.getReader();
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 4_000_000) throw new ApiError('model_response_limit', 422, 'Model response exceeds the size limit');
        yield chunk.value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  async requestText(path: string, body: unknown, headers: Readonly<Record<string, string>>, signal?: AbortSignal) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    for await (const chunk of this.#chunks(path, body, headers, signal))
      text += decoder.decode(chunk, { stream: true });
    return text + decoder.decode();
  }
  async *streamLines(path: string, body: unknown, headers: Readonly<Record<string, string>>, signal?: AbortSignal) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    for await (const chunk of this.#chunks(path, body, headers, signal)) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        yield buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 128_000) throw new ApiError('model_response_limit', 422, 'Model event exceeds the size limit');
    }
    buffer += decoder.decode();
    if (buffer) yield buffer;
  }
  async close() {
    await this.target.close();
  }
}

type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic';
type Transport = Pick<ModelTransport, 'requestText' | 'streamLines'>;
const makeProvider = (
  id: string,
  protocol: Protocol,
  config: { apiKey: string; baseURL: string },
  transport: Transport,
): Provider => {
  switch (protocol) {
    case 'openai-chat':
      return new OpenAIChatProvider(
        id,
        config,
        transport as unknown as ConstructorParameters<typeof OpenAIChatProvider>[2],
      );
    case 'openai-responses':
      return new OpenAIResponsesProvider(
        id,
        config,
        transport as unknown as ConstructorParameters<typeof OpenAIResponsesProvider>[2],
      );
    case 'anthropic':
      return new AnthropicProvider(
        id,
        config,
        transport as unknown as ConstructorParameters<typeof AnthropicProvider>[2],
      );
  }
};

export async function openPersonalModel(
  input: { protocol: Protocol | 'synax'; baseURL: string; apiKey: string },
  network: NetworkPolicy,
  signal: AbortSignal,
) {
  if (input.protocol === 'synax') throw new ApiError('model_gateway_unavailable', 503, 'Platform models must be executed by Synax');
  const target = await pinTarget(input.baseURL, network, undefined, signal);
  const transport = new ModelTransport(target, signal);
  return {
    provider: makeProvider('bound', input.protocol, { apiKey: input.apiKey, baseURL: target.baseURL.href }, transport),
    close: () => transport.close(),
  };
}

export function managedProvider(network: NetworkPolicy) {
  return (input: { id: string; protocol: Protocol; baseURL: string }, apiKey: string) => {
    const baseURL = endpointURL(input.baseURL, network).href;
    const open = async (signal = AbortSignal.timeout(120000)) =>
      new ModelTransport(await pinTarget(baseURL, network, undefined, signal), signal);
    return makeProvider(
      input.id,
      input.protocol,
      { apiKey, baseURL },
      {
        async requestText(path, body, headers, signal) {
          const transport = await open(signal);
          try {
            return await transport.requestText(path, body, headers, signal);
          } finally {
            await transport.close();
          }
        },
        async *streamLines(path, body, headers, signal) {
          const transport = await open(signal);
          try {
            yield* transport.streamLines(path, body, headers, signal);
          } finally {
            await transport.close();
          }
        },
      },
    );
  };
}
