import type { RunToolDescriptor, RunInteraction, RunEvent } from '@ganyx/contracts';

export const schemaRecord = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function parseToolInput(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof value !== 'string') return value === undefined ? { ok: false } : { ok: true, value };
  try { return { ok: true, value: JSON.parse(value) }; } catch { return { ok: false }; }
}
export function findToolDescriptor(items: readonly RunToolDescriptor[] | undefined, name: string) {
  const matches = items?.filter(item => item.name === name) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}
export function parameterFields(value: Record<string, unknown>, schema: Record<string, unknown>) {
  const properties = schemaRecord(schema.properties);
  return Object.entries(value).map(([name, value]) => {
    const field = schemaRecord(Object.hasOwn(properties, name) ? properties[name] : undefined);
    return { name, label: typeof field.title === 'string' ? field.title : name,
      description: typeof field.description === 'string' ? field.description : undefined, schema: field, value, declared: Object.hasOwn(properties, name) };
  });
}
export function parameterValueLabel(value: unknown, schema: Record<string, unknown>) {
  const candidates = Array.isArray(schema.oneOf) ? schema.oneOf.map(schemaRecord) : [];
  const matches = candidates.filter(item => Object.hasOwn(item, 'const') && item.const === value && typeof item.title === 'string');
  return matches.length === 1 ? matches[0]!.title as string : undefined;
}

export function projectInput(value: unknown) {
  const { name, files } = schemaRecord(value);
  if (typeof name !== 'string' || !name || !Array.isArray(files) || files.length < 2 || files.length > 64) return;
  const entries = files.map(schemaRecord);
  if (entries.every(file => typeof file.path === 'string' && file.path && typeof file.content === 'string'))
    return { name, files: entries };
}

// A truncated preview is only a consistency check, never the source of file contents.
export function artifactReview(events: readonly Pick<RunEvent, 'type' | 'data'>[], context: NonNullable<RunInteraction['context']>) {
  const { artifactCallId, toolName, inputPreview } = context;
  if (!artifactCallId || !inputPreview) return;
  const calls = events.filter(event => event.type === 'tool_use')
    .map(event => schemaRecord(schemaRecord(event.data).toolCall))
    .filter(call => call.toolCallId === artifactCallId);
  const call = calls[0];
  if (calls.length !== 1 || !call || call.toolName !== toolName) return;
  const parsed = parseToolInput(call.input);
  if (!parsed.ok) return;
  const input = schemaRecord(parsed.value), json = JSON.stringify(input);
  if (json.slice(0, 800) !== inputPreview || typeof input.name !== 'string' || !input.name) return;
  const truncated = json.length > inputPreview.length;
  if (toolName === 'save_project' && projectInput(input)) return { kind: 'project' as const, input, truncated };
  if (toolName === 'save_artifact' && typeof input.mediaType === 'string' && typeof input.content === 'string')
    return { kind: 'file' as const, name: input.name, mediaType: input.mediaType, content: input.content, truncated };
}
