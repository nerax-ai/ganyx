import {
  pluginFilesSchema,
  resourceSpecSchema,
  type ResourceSpec,
} from "@ganyx/contracts";
import { formatJson } from "./run-state";
import { translate, type Locale } from "./i18n";

export function parseResourceJson(value: string, label: string, locale: Locale = "en"): unknown {
  try { return JSON.parse(value); }
  catch { throw new Error(translate(locale, "resources.jsonError", { label })); }
}

export interface ResourceDraft {
  kind: ResourceSpec["kind"];
  base: Record<string, unknown>;
  toolName: string;
  baseURL: string;
  path: string;
  method: string;
  input: string;
  output: string;
  document: string;
  operations: string;
  tools: string;
  transport: string;
  credentialRequired: boolean;
  files: string;
  selection: string;
  role: string;
  mcp: string;
  pluginId: string;
  version: string;
  configuration: string;
  contributions: string;
}
export function createDraft(
  kind: ResourceSpec["kind"],
  spec?: ResourceSpec,
): ResourceDraft {
  const base = spec ? { ...spec } : { kind };
  const get = (name: string, fallback = "") =>
    typeof base[name as keyof typeof base] === "string"
      ? String(base[name as keyof typeof base])
      : fallback;
  const json = (name: string, fallback: unknown) =>
    formatJson((base as Record<string, unknown>)[name] ?? fallback);
  return {
    kind,
    base,
    toolName: get("name", "status"),
    baseURL: get("baseURL"),
    path: get("path", "status"),
    method: get("method", "GET"),
    input: json("inputSchema", {
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    output: json("outputSchema", undefined),
    document: json("document", {}),
    operations: json("operations", [{ operationId: "getStatus" }]),
    tools: json("tools", [{ wireName: "status" }]),
    transport: get("transport", "http"),
    credentialRequired: Boolean(
      (base as Record<string, unknown>).credentialRequired,
    ),
    files: json("files", {}),
    selection: json("selection", []),
    role: get("role"),
    mcp: json("mcp", undefined),
    pluginId: get("pluginId"),
    version: get("version"),
    configuration: json("configuration", {}),
    contributions: json("contributions", []),
  };
}
export function draftSpec(draft: ResourceDraft, locale: Locale = "en"): Record<string, unknown> {
  const d = draft,
    base = { ...d.base, kind: d.kind };
  if (d.kind === "extension")
    return {
      ...base,
      pluginId: d.pluginId,
      version: d.version,
      configuration: parseResourceJson(d.configuration, translate(locale, "resources.extensionConfig"), locale),
      contributions: parseResourceJson(d.contributions, translate(locale, "resources.contributionSelection"), locale),
    };
  if (d.kind === "plugin")
    return {
      ...base,
      name: d.toolName,
      files: parseResourceJson(d.files, translate(locale, "resources.pluginFiles"), locale),
      selection: parseResourceJson(d.selection, translate(locale, "resources.selection"), locale),
      role: d.role.trim() || undefined,
      mcp: d.mcp.trim() ? parseResourceJson(d.mcp, translate(locale, "resources.mcpConfig"), locale) : undefined,
    };
  const network = {
    ...base,
    name: d.toolName,
    baseURL: d.baseURL,
    credentialRequired: d.credentialRequired,
  };
  if (d.kind === "mcp")
    return {
      ...network,
      transport: d.transport,
      tools: parseResourceJson(d.tools, translate(locale, "resources.mcpTools"), locale),
    };
  if (d.kind === "openapi")
    return {
      ...network,
      document: parseResourceJson(d.document, translate(locale, "resources.document"), locale),
      operations: parseResourceJson(d.operations, translate(locale, "resources.operationSelection"), locale),
    };
  return {
    ...network,
    path: d.path,
    method: d.method,
    inputSchema: parseResourceJson(d.input, translate(locale, "resources.inputSchema"), locale),
    outputSchema: d.output.trim()
      ? parseResourceJson(d.output, translate(locale, "resources.outputSchema"), locale)
      : undefined,
  };
}
export function buildSpec(draft: ResourceDraft, locale: Locale = "en"): ResourceSpec {
  return resourceSpecSchema.parse(draftSpec(draft, locale));
}
interface UploadedFile {
  name: string;
  webkitRelativePath: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export async function importPluginFiles(
  files: Iterable<UploadedFile>,
  locale: Locale = "en",
): Promise<Record<string, string>> {
  const entries = [...files];
  if (!entries.length || entries.length > 256)
    throw new Error(translate(locale, "resources.fileCountError"));
  if (
    entries.reduce((sum, file) => sum + file.size, 0) > 512_000 ||
    entries.some((file) => file.size > 512_000)
  )
    throw new Error(translate(locale, "resources.fileSizeError"));
  const result: Record<string, string> = Object.create(null);
  for (const file of entries) {
    const relative = file.webkitRelativePath;
    const path = relative
      ? relative.slice(relative.indexOf("/") + 1)
      : file.name;
    if (Object.hasOwn(result, path)) throw new Error(translate(locale, "resources.duplicatePathError"));
    // Validate even empty placeholders before opening any selected file.
    pluginFilesSchema.parse({ [path]: "" });
    result[path] = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
  }
  return pluginFilesSchema.parse(result);
}
