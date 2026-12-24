import type { RunToolDescriptor, ToolDescriptor } from '@ganyx/contracts';
import { formatJson } from './run-state';
import { useLanguage } from './language';
import { parameterFields, parameterValueLabel, parseToolInput, projectInput, schemaRecord } from './tool-presentation';

function ParameterValue({ value, schema, depth = 0 }: { value: unknown; schema: Record<string, unknown>; depth?: number }) {
  const { t } = useLanguage();
  if (depth < 6 && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const fields = parameterFields(value as Record<string, unknown>, schema);
    if (!fields.length) return <code>{'{}'} ({t('tool.emptyObject')})</code>;
    return <dl className="tool-parameters">{fields.map(field => <div key={field.name}>
      <dt>{field.label} <code>{field.name}</code>{!field.declared && <small> · {t('tool.undeclaredField')}</small>}</dt>
      <dd><ParameterValue value={field.value} schema={field.schema} depth={depth + 1} />
        {field.description && <p className="hint">{field.description}</p>}</dd>
    </div>)}</dl>;
  }
  const label = parameterValueLabel(value, schema);
  return <>{label && <span>{label} · </span>}<code className="tool-parameter-value">{value === '' ? `"" (${t('tool.emptyString')})` : formatJson(value)}</code></>;
}
export function ToolSummary({ tool }: { tool: ToolDescriptor }) {
  return <div className="tool-summary">
    <h4>{tool.presentation?.title ?? tool.name}</h4>
    {tool.presentation?.description && <p>{tool.presentation.description}</p>}
    {tool.presentation?.warning && <p className="notice">{tool.presentation.warning}</p>}
  </div>;
}
export function ToolParameters({ input, tool }: { input: unknown; tool?: ToolDescriptor }) {
  const { t } = useLanguage();
  const parsed = parseToolInput(input);
  // A truncated native preview must never be repaired or guessed from schema defaults.
  if (!parsed.ok) return <><p className="hint">{t('tool.incompleteJson')}</p><pre className="prose-pre">{typeof input === 'string' ? input : t('tool.noParameters')}</pre></>;
  if (!tool) return <pre className="prose-pre">{formatJson(parsed.value)}</pre>;
  return <div><ParameterValue value={parsed.value} schema={tool.inputSchema} />
    <details><summary>{t('tool.reviewJson')}</summary><pre>{typeof input === 'string' ? input : formatJson(input)}</pre></details>
  </div>;
}
export function ToolParameterHelp({ tool }: { tool: ToolDescriptor }) {
  const { t } = useLanguage();
  const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
  const properties = schemaRecord(tool.inputSchema.properties);
  return <details><summary>{t('tool.parameterHelp', { count: Object.keys(properties).length })}</summary>
    {!Object.keys(properties).length ? <p className="hint">{t('tool.noParametersNeeded')}</p> : <dl className="tool-parameters">{Object.entries(properties).map(([name, value]) => {
      const field = schemaRecord(value);
      return <div key={name}><dt>{typeof field.title === 'string' ? field.title : name} <code>{name}</code> · {required.includes(name) ? t('tool.required') : t('tool.optional')}</dt>
        <dd>{typeof field.description === 'string' ? field.description : t('tool.noDescription')}</dd></div>;
    })}</dl>}
  </details>;
}
// Show the actual tool request alongside (not in place of) the native approval preview.
export function ProjectFiles({ input }: { input: unknown }) {
  const { t } = useLanguage();
  const parsed = parseToolInput(input);
  const project = parsed.ok && projectInput(parsed.value);
  if (!project) return <ToolParameters input={input} />;
  const { name, files: entries } = project;
  return <section aria-label={t('tool.projectFiles')}>
    <strong>{name}.zip · {t('tool.fileCount', { count: entries.length })}</strong>
    {entries.map((file, index) => <details key={index}>
      <summary>{String(file.path)}</summary><pre>{String(file.content)}</pre>
    </details>)}
  </section>;
}

export function ToolEventDetails({ event, tool, name }: { event: { sequence: number; type: string; data: unknown }; tool?: RunToolDescriptor; name: string }) {
  const { t } = useLanguage();
  const data = schemaRecord(event.data), call = schemaRecord(data.toolCall);
  const input = Object.hasOwn(call, 'input') ? call.input : data.input;
  const status = event.type === 'tool_result' ? data.isError ? t('tool.failedDenied') : t('tool.result')
    : event.type === 'tool_completed' ? data.outcome === 'error' ? t('tool.executionFailed') : data.disposition === 'executed' ? t('tool.executed') : String(data.disposition ?? t('tool.processed'))
    : event.type === 'tool_use' ? t('tool.requested') : event.type === 'tool_progress' ? t('tool.progress') : event.type;
  const project = event.type === 'tool_use' && name === 'save_project';
  return <details className="tool-event-details"><summary>{event.sequence} · {tool?.presentation?.title ?? name} · {status}</summary>
    {tool && <><ToolSummary tool={tool} /><small>{tool.pluginId} · {tool.version} · {name}</small></>}
    {input !== undefined && <><h4>{t('tool.requestParameters')}</h4>{project ? <ProjectFiles input={input} /> : <ToolParameters input={input} tool={tool} />}</>}
    {event.type === 'tool_progress' && typeof data.text === 'string' && <p>{data.text}</p>}
    {event.type === 'tool_result' && <><h4>{t('tool.toolResult')}</h4><pre>{typeof data.result === 'string' ? data.result : formatJson(data.result)}</pre></>}
    <details><summary>{t('tool.rawEvent')}</summary><pre>{formatJson(event.data)}</pre></details>
  </details>;
}
