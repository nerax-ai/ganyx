import createClient from "openapi-fetch";
import { errorSchema } from "@ganyx/contracts";
import type { paths } from "./api.generated";
import { LocalizedError, translate } from "./i18n";

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly translationKey?: string,
    readonly translationValues?: Record<string, string | number>,
  ) {
    super(message);
  }
}
export function result<T>({
  data,
  error,
  response,
}: {
  data?: T;
  error?: unknown;
  response: Response;
}): T {
  if (!response.ok) {
    const parsed = errorSchema.safeParse(error);
    throw new RequestError(
      response.status,
      parsed.success ? parsed.data.error.code : "request_failed",
      parsed.success
        ? parsed.data.error.message
        : translate("en", "error.http", { status: response.status }),
      parsed.success ? undefined : "error.http",
      { status: response.status },
    );
  }
  return data as T;
}

/** One cookie session, never a persisted model key or browser bearer token. */
export function createApi(
  onUnauthorized: () => void,
  origin = window.location.origin,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
) {
  let csrf = "",
    generation = 0;
  const transport: typeof fetch = async (input, init) => {
    const session = generation;
    const source =
      typeof input === "string" || input instanceof URL
        ? new URL(input, origin)
        : new URL(input.url);
    if (source.origin !== origin) throw new LocalizedError("error.crossOrigin");
    // Request-as-init exposes body as ReadableStream and loses its buffered source.
    // Chrome then requires HTTP/2 even for a small JSON POST over local HTTP/1.1.
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(source, init);
    const headers = new Headers(request.headers);
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && csrf)
      headers.set("x-csrf-token", csrf);
    const response = await fetcher(
      new Request(request, {
        headers,
        credentials: "same-origin",
        redirect: "error",
      }),
    );
    if (
      response.status === 401 &&
      session === generation &&
      !source.pathname.endsWith("/auth/login")
    ) {
      csrf = "";
      generation++;
      onUnauthorized();
    }
    return response;
  };
  return {
    client: createClient<paths>({ fetch: transport }),
    transport,
    setCsrf(value?: string) {
      csrf = value ?? "";
      generation++;
    },
    clear() {
      csrf = "";
      generation++;
    },
  };
}
export type Api = ReturnType<typeof createApi>;

export async function collectPages<T>(
  load: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>,
): Promise<T[]> {
  const items: T[] = [],
    seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new LocalizedError("error.cursorRepeated");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}
