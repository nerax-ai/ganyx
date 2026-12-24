import { useState } from 'react';
import { createEnvironmentSchema, updateEnvironmentSchema, type Environment } from '@ganyx/contracts';
import { useSession } from './session';
import { useLanguage } from './language';
import { result, collectPages } from './api';
import { Button, Check, Confirm, Field, Form, Input, Select, JsonField, Loading, Empty, Pager, useRemote } from './ui';
import { formatJson, parseJson } from './run-state';

export function Environments() {
  const { t, locale } = useLanguage();
  const { api } = useSession(), [cursor, setCursor] = useState<string>(), [selected, setSelected] = useState('new');
  const page = useRemote(cursor ?? '', async signal => result(await api.client.GET('/v1/environments', { signal, params: { query: { cursor } } })));
  const detail = useRemote(selected, async signal => selected === 'new' ? null : result(await api.client.GET('/v1/environments/{id}', { signal, params: { path: { id: selected } } })));
  const audit = useRemote('environment-audit', async signal => result(await api.client.GET('/v1/environment-audit', {signal})));
  return <><div className="detail-grid"><section className="card"><h2>{t('environment.mine')}</h2><p className="muted">{t('environment.access')}</p>
    <Button className="button" onClick={() => setSelected('new')}>{t('environment.add')}</Button>
    {!page.data ? <Loading error={page.error} retry={page.reload} /> : <>{page.data.items.map(item => <Button className={`select-row ${selected === item.id ? 'selected' : ''}`} key={item.id} onClick={() => setSelected(item.id)}>{item.name} · v{item.revision} {item.enabled ? '' : t('environment.disabled')}</Button>)}{!page.data.items.length && <Empty>{t('environment.empty')}</Empty>}<Pager nextCursor={page.data.nextCursor} onNext={setCursor} onReset={() => setCursor(undefined)} /></>}
  </section><section className="card">{selected !== 'new' && !detail.data ? <Loading error={detail.error} retry={detail.reload} /> : <EnvironmentEditor key={`${selected}/${detail.data?.revision ?? 0}`} initial={detail.data ?? undefined} onSaved={value => { page.reload(); audit.reload(); if (value) { setSelected(value.id); detail.reload(); } else setSelected('new'); }} />}</section></div>
    <details className="card"><summary>{t('environment.recent')}</summary><p className="hint">{t('environment.auditHint')}</p><Button className="button" onClick={audit.reload}>{t('environment.refreshAudit')}</Button>
      {!audit.data ? <Loading error={audit.error} retry={audit.reload} /> : <ul>{audit.data.items.map((item, index) => <li key={index}>{new Date(item.createdAt).toLocaleString(locale)} · {item.action} · {item.subjectId} · v{item.revision}</li>)}</ul>}
    </details></>;
}
function EnvironmentEditor({ initial, onSaved }: { initial?: Environment; onSaved(value?: Environment): void }) {
  const { t } = useLanguage();
  const { api } = useSession(), [name, setName] = useState(initial?.name ?? ''), [notes, setNotes] = useState(initial?.notes ?? ''),
    [configuration, setConfiguration] = useState(formatJson(initial?.configuration ?? {})), [connections, setConnections] = useState(formatJson(initial?.connections ?? {})), [enabled, setEnabled] = useState(initial?.enabled ?? true);
  return <><h2>{initial ? t('environment.named', { name: initial.name }) : t('environment.new')}</h2><Form label={initial ? t('environment.save') : t('environment.create')} submit={async () => {
    const value = { name, notes, configuration: parseJson(configuration, t('environment.toolConfig')), connections: parseJson(connections, t('environment.connections')) };
    const saved = initial ? result(await api.client.PATCH('/v1/environments/{id}', { params: { path: { id: initial.id } }, body: updateEnvironmentSchema.parse({ ...value, enabled }) })) : result(await api.client.POST('/v1/environments', { body: createEnvironmentSchema.parse(value) }));
    onSaved(saved);
  }}><Field label={t('environment.name')}><Input required value={name} onChange={e => setName(e.target.value)} /></Field>
    <Field label={t('environment.notes')} hint={t('environment.notesHint')}><textarea className="input" rows={5} value={notes} onChange={e => setNotes(e.target.value)} /></Field>
    <JsonField label={t('environment.configLabel')} value={configuration} onChange={setConfiguration} hint={t('environment.configHint')} />
    <JsonField label={t('environment.toolConnections')} value={connections} onChange={setConnections} hint={t('environment.connectionsHint')} />
    <EnvironmentConnections value={connections} onChange={setConnections} />
    {initial && <Check label={t('environment.enabled')} checked={enabled} onChange={setEnabled} />}
    <p className="hint">{t('environment.saveHint')}</p>
  </Form>{initial && <Confirm title={t('environment.deleteTitle', { name: initial.name })} description={t('environment.deleteHint')} onConfirm={async () => { result(await api.client.DELETE('/v1/environments/{id}', { params: { path: { id: initial.id } } })); onSaved(); }}>{t('environment.delete')}</Confirm>}</>;
}

function EnvironmentConnections({ value, onChange }: { value: string; onChange(value: string): void }) {
  const { t } = useLanguage();
  const { api } = useSession(), [resourceId, setResourceId] = useState(''), [connectionId, setConnectionId] = useState('');
  const choices = useRemote('environment-binding-choices', async signal => {
    const [mine, shared, connections, catalog] = await Promise.all([
      collectPages(async cursor => result(await api.client.GET('/v1/resources', { signal, params: { query: { cursor, scope: 'mine' } } }))),
      collectPages(async cursor => result(await api.client.GET('/v1/resources', { signal, params: { query: { cursor, scope: 'discover' } } }))),
      collectPages(async cursor => result(await api.client.GET('/v1/tool-connections', { signal, params: { query: { cursor } } }))),
      api.client.GET('/v1/extensions', { signal }).then(result),
    ]);
    const resources = [...new Map([...mine, ...shared].map(item => [item.id, item])).values()].filter(item => item.enabled && item.publishedRevision && item.spec.kind !== 'plugin').map(item => ({ ...item,
      kind: item.spec.kind === 'extension' ? catalog.items.find(extension => item.spec.kind === 'extension' && extension.pluginId === item.spec.pluginId && extension.version === item.spec.version)?.connectionRequirement?.kind : 'http',
    })).filter(item => item.kind);
    return { resources, connections };
  });
  if (!choices.data) return <Loading error={choices.error} retry={choices.reload} />;
  const selected = choices.data.resources.find(item => item.id === resourceId);
  let current: Record<string, unknown> | undefined;
  try { const parsed = parseJson(value, t('environment.toolConnections')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>; } catch { /* The form reports invalid JSON on save. */ }
  const connections = choices.data.connections.filter(item => item.enabled && (item.kind ?? 'http') === selected?.kind && (selected?.spec.kind === 'extension' || selected?.spec.kind === 'plugin' || !selected || item.origin === new URL(selected.spec.baseURL).origin));
  return <fieldset className="section-fieldset"><legend>{t('environment.selectByName')}</legend>
    <Field label={t('environment.toolResource')}><Select value={resourceId} onChange={event => { setResourceId(event.target.value); setConnectionId(''); }}><option value="">{t('environment.selectPublished')}</option>{choices.data.resources.map(item => <option key={item.id} value={item.id}>{item.name} · {item.kind}</option>)}</Select></Field>
    <Field label={t('environment.personalConnection')}><Select value={connectionId} onChange={event => setConnectionId(event.target.value)}><option value="">{t('environment.selectMatching')}</option>{connections.map(item => <option key={item.id} value={item.id}>{item.name} · {item.origin}</option>)}</Select></Field>
    <Button className="button" type="button" disabled={!resourceId || !connectionId || !current} onClick={() => onChange(formatJson({ ...current, [resourceId]: connectionId }))}>{t('environment.addBinding')}</Button>
    {!current && <p className="hint">{t('environment.invalidConnections')}</p>}
    <p className="hint">{t('environment.bindingHint')}</p>
  </fieldset>;
}
