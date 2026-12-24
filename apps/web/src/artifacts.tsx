import { useEffect, useRef, useState } from 'react';
import type { RunArtifact } from '@ganyx/contracts';
import { useSession } from './session';
import { useLanguage } from './language';
import { formatNumber } from './i18n';
import { downloadFile } from './download';
import { result } from './api';
import { Action, Confirm, Loading, useRemote } from './ui';

export function RunArtifacts({ runId, version }: { runId: string; version: string }) {
  const { t } = useLanguage();
  const { api } = useSession();
  const artifacts = useRemote(`${runId}/${version}`, async signal => result(await api.client.GET('/v1/runs/{id}/artifacts', { signal, params: { path: { id: runId } } })));
  if (!artifacts.data) return <Loading error={artifacts.error} retry={artifacts.reload} />;
  if (!artifacts.data.items.length) return null;
  return <section className="tool-events" aria-label={t('artifact.title')}>
    <h3>{t('artifact.count', { count: artifacts.data.items.length })}</h3>
    <p>{t('artifact.access')}</p>
    {artifacts.data.items.map(item => <ArtifactItem key={item.artifactId} runId={runId} item={item} reload={artifacts.reload} />)}
  </section>;
}

function ArtifactItem({ runId, item, reload }: { runId: string; item: RunArtifact; reload(): void }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(), [details, setDetails] = useState<unknown>(), [preview, setPreview] = useState<string | null>();
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const path = { id: runId, artifactId: item.artifactId };
  const text = ['text', 'markdown', 'structured', 'active'].includes(item.renderer.kind);
  return <article className="card" data-artifact-id={item.artifactId}>
    <h4>{item.name}</h4>
    <small>{item.mediaType} · {t('artifact.size', { count: formatNumber(locale, item.size) })}</small>
    <div className="actions">
      <Action onClick={async () => {
        const signal = lifetime.current.signal;
        const metadata = result(await api.client.GET('/v1/runs/{id}/artifacts/{artifactId}', { signal, params: { path } }));
        signal.throwIfAborted(); setDetails(metadata);
      }}>{t('artifact.viewInfo')}</Action>
      {text && <Action onClick={async () => {
        const signal = lifetime.current.signal;
        const value = result(await api.client.GET('/v1/runs/{id}/artifacts/{artifactId}/preview', { signal, params: { path } }));
        signal.throwIfAborted(); setPreview(value.content ?? null);
      }}>{t('artifact.viewText')}</Action>}
      <Action onClick={async () => {
        const signal = lifetime.current.signal;
        const bytes = result(await api.client.GET('/v1/runs/{id}/artifacts/{artifactId}/content', { signal, params: { path }, parseAs: 'blob' }));
        signal.throwIfAborted();
        downloadFile(bytes, item.name);
      }}>{item.mediaType === 'application/zip' ? t('artifact.downloadZip') : t('artifact.download')}</Action>
      <Confirm title={t('artifact.delete')} description={t('artifact.deleteDescription', { name: item.name })} onConfirm={async () => {
        result(await api.client.DELETE('/v1/runs/{id}/artifacts/{artifactId}', { signal: lifetime.current.signal, params: { path } })); reload();
      }}>{t('artifact.delete')}</Confirm>
    </div>
    {preview !== undefined && <details open><summary>{t('artifact.preview')}</summary><pre className="prose-pre">{preview ?? t('artifact.noPreview')}</pre></details>}
    {details !== undefined && <details open><summary>{t('artifact.info')}</summary><pre>{JSON.stringify(details, null, 2)}</pre></details>}
  </article>;
}
