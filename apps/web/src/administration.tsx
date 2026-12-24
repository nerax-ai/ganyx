import './administration.css';
import { useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Glyph, SignalArt } from './glyph';
import { result } from './api';
import type { paths } from './api.generated';
import { useLanguage } from './language';
import { useSession } from './session';
import {
  Action,
  Confirm,
  Button,
  Check,
  Empty,
  Field,
  Form,
  Input,
  Loading,
  Pager,
  PageTitle,
  Select,
  useRemote,
} from './ui';

type Models = paths['/v1/admin/models']['get']['responses'][200]['content']['application/json'];
type Change = paths['/v1/admin/models']['post']['requestBody']['content']['application/json'];
type Member = Models['groups'][number]['members'][number];
type Settings = paths['/v1/admin/settings']['get']['responses'][200]['content']['application/json'];
const statuses = [
  ['succeeded', 'admin.success', '#177e67'],
  ['running', 'admin.running', '#5275ce'],
  ['queued', 'admin.queued', '#c18a28'],
  ['failed', 'admin.failed', '#d25135'],
  ['cancelled', 'admin.cancelled', '#93999d'],
  ['interrupted', 'admin.interrupted', '#8656a2'],
] as const;
const auditLabels: Record<string, string> = {
  bootstrap: 'admin.auditBootstrap',
  'platform.settings': 'admin.auditSettings',
  'user.create': 'admin.auditCreateUser',
  'user.enable.admin': 'admin.auditEnableAdmin',
  'user.enable.user': 'admin.auditEnableUser',
  'user.disable.user': 'admin.auditDisableUser',
  'user.disable.admin': 'admin.auditDisableAdmin',
  'models.provider': 'admin.auditSaveProvider',
  'models.group': 'admin.auditSaveGroup',
  'models.deleteProvider': 'admin.deleteProvider',
  'models.deleteGroup': 'admin.deleteGroup',
  'models.grant': 'admin.grantAccess',
  'application.enable': 'admin.enableApplication',
  'application.disable': 'admin.disableApplication',
  'agent.disable': 'admin.unpublishAgent',
  'resource.disable': 'admin.unpublishResource',
};
const date = (value: number, locale: string) => (value ? new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium', hour12: false }).format(value) : '—');
const actionLabel = (item: { action: string; subject: string }, t: (key: string) => string) =>
  item.action === 'models.revoke'
    ? item.subject.includes('/')
      ? t('admin.revokeModel')
      : t('admin.revokeProviderKey')
    : (auditLabels[item.action] ? t(auditLabels[item.action]!) : item.action);

export default function AdministrationPage({ tab, query }: { tab: string; query: URLSearchParams }) {
  if (tab === 'models') return <ModelsPage />;
  if (tab === 'users') return <UsersPage />;
  if (tab === 'inventory')
    return <InventoryPage key={query.get('kind')} applications={query.get('kind') === 'application'} />;
  if (tab === 'settings') return <SettingsPage />;
  if (tab === 'audit') return <AuditPage />;
  return <Overview />;
}
function Overview() {
  const { t, locale } = useLanguage();
  const { api, user } = useSession();
  const summary = useRemote('summary', async (signal) =>
    result(await api.client.GET('/v1/admin/overview', { signal })),
  );
  const audit = useRemote('recent', async (signal) =>
    result(await api.client.GET('/v1/admin/audit', { signal, params: { query: { limit: 5 } } })),
  );
  const data = summary.data;
  const total = data?.runs.reduce((sum, run) => sum + run.total, 0) ?? 0;
  const count = (status: string) => data?.runs.find((run) => run.status === status)?.total ?? 0;
  return (
    <>
      <PageTitle title={t("admin.overview")}>
        <Button
          className="button"
          onClick={() => {
            summary.reload();
            audit.reload();
          }}
        >
          <Glyph name="refresh" size={15} />
          {t("admin.refreshOverview")}
        </Button>
      </PageTitle>
      {!data ? (
        <Loading error={summary.error} retry={summary.reload} />
      ) : (
        <>
          <div className="stat-band">
            <a href="#/admin/users">
              <span>
                <Glyph name="team" />
                {t("admin.activeUsers")}
              </span>
              <strong>{data.activeUsers.toLocaleString(locale)}</strong>
              <small>{t("admin.userTotal", { count: data.users.toLocaleString(locale) })}</small>
            </a>
            <a href="#/admin/inventory?kind=application">
              <span>
                <Glyph name="applications" />
                {t("admin.activeApplications")}
              </span>
              <strong>{data.applications.toLocaleString(locale)}</strong>
            </a>
            <div>
              <span>
                <Glyph name="pulse" />
                {t("admin.runCount")} <small>{t("admin.short24Hours")}</small>
              </span>
              <strong>{total.toLocaleString(locale)}</strong>
            </div>
            <div>
              <span>
                <Glyph name="check" />
                {t("admin.successRate")} <small>{t("admin.short24Hours")}</small>
              </span>
              <strong>
                {total
                  ? (count('succeeded') / total).toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 })
                  : '—'}
              </strong>
            </div>
          </div>
          <div className="overview-grid">
            <section className="distribution">
              <header>
                <h2>{t("admin.runDistribution")}</h2>
                <small>{t("admin.last24Hours")}</small>
              </header>
              <div className="distribution-body">
                <div className="run-dial" aria-hidden="true">
                  <svg viewBox="0 0 120 120" fill="none" strokeWidth="10">
                    <circle cx="60" cy="60" r="52" stroke="var(--line)" />
                    {total > 0 &&
                      statuses.map(([key, , color], i) => (
                        <circle
                          key={key}
                          cx="60"
                          cy="60"
                          r="52"
                          stroke={color}
                          pathLength={total}
                          strokeDasharray={`${count(key)} ${total}`}
                          strokeDashoffset={-statuses.slice(0, i).reduce((n, [k]) => n + count(k), 0)}
                        />
                      ))}
                    <circle
                      cx="60"
                      cy="60"
                      r="43"
                      stroke="#c9c9c4"
                      strokeWidth="2.5"
                      pathLength="60"
                      strokeDasharray=".14 .86"
                    />
                  </svg>
                  <div>
                    <b>{total.toLocaleString(locale)}</b>
                    <small>{total ? t("admin.totalRuns") : t("admin.noRuns")}</small>
                  </div>
                </div>
                <dl>
                  {statuses.map(([key, label, color]) => (
                    <div key={key}>
                      <dt>
                        <i style={{ background: color }} />
                        {t(label)}
                      </dt>
                      <dd>{count(key).toLocaleString(locale)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </section>
            <section className="gateway">
              <SignalArt />
              <header>
                <h2>{t("admin.modelGateway")}</h2>
                <Glyph name="layers" />
              </header>
              <strong>Synax</strong>
              <p>{data.mode === 'embedded' ? t("admin.embeddedMode") : t("admin.remoteMode")}</p>
              <a className="button" href="#/admin/models">
                {t("admin.manageModels")}
                <Glyph name="arrow" size={15} />
              </a>
            </section>
          </div>
        </>
      )}
      <section className="audit-feed">
        <header>
          <h2>{t("admin.recentActions")}</h2>
          <a href="#/admin/audit">
            {t("admin.allRecords")} <Glyph name="arrow" size={15} />
          </a>
        </header>
        {!audit.data ? (
          <Loading error={audit.error} retry={audit.reload} />
        ) : !audit.data.items.length ? (
          <Empty>{t("admin.noActions")}</Empty>
        ) : (
          audit.data.items.map((entry) => (
            <div key={entry.id} className="audit-event">
              <Glyph
                name={
                  entry.action.startsWith('models.')
                    ? 'layers'
                    : entry.action.startsWith('application.')
                      ? 'applications'
                      : 'review'
                }
                size={16}
              />
              <strong>{actionLabel(entry, t)}</strong>
              <span title={entry.actorId}>{entry.actorId === user.id ? user.username : entry.actorId}</span>
              <time>{date(entry.createdAt, locale)}</time>
            </div>
          ))
        )}
      </section>
    </>
  );
}
function UsersPage() {
  const { t, locale } = useLanguage();
  const { api, user } = useSession();
  const [cursor, setCursor] = useState<string>(),
    [creating, setCreating] = useState(false);
  const [username, setName] = useState(''),
    [password, setPassword] = useState('');
  const page = useRemote(cursor ?? '', async (signal) =>
    result(await api.client.GET('/v1/admin/users', { signal, params: { query: { cursor } } })),
  );
  const patch = async (id: string, body: { role?: 'admin' | 'user'; enabled?: boolean }) => {
    result(await api.client.PATCH('/v1/admin/users/{id}', { params: { path: { id } }, body }));
    page.reload();
    if (id === user.id) window.location.reload();
  };
  return (
    <>
      <PageTitle
        title={t("admin.usersTitle")}
        description={t("admin.usersDescription")}
      >
        <Button
          className="button primary"
          onClick={() => {
            setCreating((v) => !v);
            setPassword('');
          }}
        >
          {creating ? t("admin.closeForm") : t("admin.newUser")}
        </Button>
      </PageTitle>
      {creating && (
        <section className="card">
          <h2>{t("admin.newAccount")}</h2>
          <Form
            label={t("admin.createUser")}
            submit={async () => {
              try {
                result(await api.client.POST('/v1/admin/users', { body: { username, password } }));
                setCreating(false);
                setName('');
                setCursor(undefined);
                page.reload();
              } finally {
                setPassword('');
              }
            }}
          >
            <div className="form-grid">
              <Field label={t("admin.username")}>
                <Input
                  value={username}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={64}
                  autoComplete="off"
                />
              </Field>
              <Field label={t("admin.initialPassword")}>
                <Input
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={12}
                  autoComplete="new-password"
                  type="password"
                />
              </Field>
            </div>
          </Form>
        </section>
      )}
      <section className="card">
        {!page.data ? (
          <Loading error={page.error} retry={page.reload} />
        ) : (
          <>
            <div className="admin-rows">
              {page.data.items.map((item) => (
                <article className="admin-row user-row" key={item.id}>
                  <span className="avatar">{item.username[0]?.toUpperCase()}</span>
                  <div>
                    <strong>
                      {item.username}
                      {user.id === item.id ? t("admin.currentUser") : ''}
                    </strong>
                    <small>{t("admin.joined", { date: date(item.createdAt, locale) })}</small>
                  </div>
                  <span>{item.role === 'admin' ? t("admin.administrator") : t("admin.regularUser")}</span>
                  <span className="readiness" data-ready={item.enabled}>
                    {item.enabled ? t("admin.enabled") : t("admin.disabled")}
                  </span>
                  <div className="admin-actions user-actions">
                    <Confirm
                      title={t("admin.changeRole", { name: item.username })}
                      description={t("admin.roleWarning")}
                      onConfirm={() => patch(item.id, { role: item.role === 'admin' ? 'user' : 'admin' })}
                    >
                      {item.role === 'admin' ? t("admin.revokeAdmin") : t("admin.makeAdmin")}
                    </Confirm>
                    {item.enabled ? (
                      <Confirm
                        title={t("admin.disableNamed", { name: item.username })}
                        description={t("admin.disableUserWarning")}
                        onConfirm={() => patch(item.id, { enabled: false })}
                      >
                        {t("admin.disableAccount")}
                      </Confirm>
                    ) : (
                      <Action onClick={() => patch(item.id, { enabled: true })}>{t("admin.enableAccount")}</Action>
                    )}
                  </div>
                </article>
              ))}
            </div>
            {(cursor || page.data.nextCursor) && (
              <Pager nextCursor={page.data.nextCursor} onNext={setCursor} onReset={() => setCursor(undefined)} />
            )}
          </>
        )}
      </section>
    </>
  );
}
function ModelsPage() {
  const { t, locale } = useLanguage();
  const { api } = useSession();
  const view = useRemote('admin-models', async (signal) =>
    result(await api.client.GET('/v1/admin/models', { signal })),
  );
  const [editing, setEditing] = useState<{ kind: 'provider' | 'group'; id?: string }>();
  const [query, setQuery] = useState('');
  const data = view.data;
  const apply = async (change: Change) => {
    result(await api.client.POST('/v1/admin/models', { body: change }));
    setQuery('');
    view.reload();
  };
  const close = () => setEditing(undefined);
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const providers = data?.providers.filter((p) => matches(p.id + ' ' + p.protocol)) ?? [];
  const groups =
    data?.groups.filter((g) => matches([g.id, ...g.members.flatMap((m) => [m.provider, m.model])].join(' '))) ?? [];
  return (
    <>
      <PageTitle title={t("admin.modelsTitle")} description={t("admin.modelsDescription")}>
        <Button className="button" onClick={view.reload}>
          <Glyph name="refresh" size={15} />
          {t("admin.refreshStatus")}
        </Button>
      </PageTitle>
      {!data ? (
        <Loading error={view.error} retry={view.reload} />
      ) : (
        <>
          <div className="model-toolbar">
            <label>
              <Glyph name="search" size={16} />
              <Input
                type="search"
                aria-label={t("admin.searchModels")}
                placeholder={t("admin.searchModelsPlaceholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <Button className="button" onClick={() => setEditing({ kind: 'provider' })}>
              <Glyph name="plus" size={16} />
              {t("admin.newProvider")}
            </Button>
            <Button
              className="button primary"
              onClick={() => setEditing({ kind: 'group' })}
              disabled={!data.providers.length}
            >
              <Glyph name="plus" size={16} />
              {t("admin.newGroup")}
            </Button>
          </div>
          <section className="model-directory">
            <h2>
              <Glyph name="layers" />
              {t("admin.modelGroups")} <small>{groups.length.toLocaleString(locale)}</small>
            </h2>
            {groups.length ? (
              groups.map((item) => (
                <article key={item.ref}>
                  <div>
                    <strong>{item.id}</strong>
                    <small>
                      {t("admin.membersList", { count: item.members.length.toLocaleString(locale), members: item.members.map((m) => m.model).join(" → ") })}
                    </small>
                  </div>
                  <span className="readiness" data-ready={item.ready}>
                    {item.ready ? t("admin.credentialsReady") : t("admin.notReady")}
                  </span>
                  <RuntimeCounts item={item} />
                  <Button className="button" onClick={() => setEditing({ kind: 'group', id: item.id })}>
                    {t("admin.configureAccess")}
                    <Glyph name="arrow" size={14} />
                  </Button>
                </article>
              ))
            ) : (
              <Empty>
                {data.groups.length
                  ? t("admin.noMatchingGroups")
                  : data.providers.length
                    ? t("admin.addGroupHint")
                    : t("admin.addProviderFirst")}
              </Empty>
            )}
          </section>
          <section className="model-directory">
            <h2>
              <Glyph name="server" />
              {t("admin.providers")} <small>{providers.length.toLocaleString(locale)}</small>
            </h2>
            {providers.length ? (
              providers.map((item) => (
                <article key={item.id}>
                  <div>
                    <strong>{item.id}</strong>
                    <small>{item.protocol}</small>
                  </div>
                  <span className="readiness" data-ready={item.configured}>
                    {item.configured ? t("admin.keyConfigured") : t("admin.keyMissing")}
                  </span>
                  <RuntimeCounts item={item} />
                  <Button className="button" onClick={() => setEditing({ kind: 'provider', id: item.id })}>
                    {t("admin.configure")}
                    <Glyph name="arrow" size={14} />
                  </Button>
                </article>
              ))
            ) : (
              <Empty>{data.providers.length ? t("admin.noMatchingProviders") : t("admin.noProviders")}</Empty>
            )}
          </section>
          <p className="muted">{t("admin.gatewayCountsHint")}</p>
          {editing && (
            <Dialog.Root
              open
              disablePointerDismissal
              onOpenChange={(open) => {
                if (!open) close();
              }}
            >
              <Dialog.Portal>
                <Dialog.Backdrop className="editor-shade" />
                <Dialog.Popup className="model-editor">
                  <header>
                    <Glyph name={editing.kind === 'group' ? 'layers' : 'server'} />
                    <Dialog.Title>
                      {editing.id ? t('admin.configureNamed', { name: editing.id }) : editing.kind === 'provider' ? t("admin.newProvider") : t("admin.newGroup")}
                    </Dialog.Title>
                    <Dialog.Close className="icon-action" aria-label={t("admin.closeEditor")}>
                      <Glyph name="close" />
                    </Dialog.Close>
                  </header>
                  <div className="editor-body">
                    {editing.kind === 'provider' ? (
                      <ProviderEditor data={data} id={editing.id} apply={apply} close={close} />
                    ) : (
                      <GroupEditor data={data} id={editing.id} apply={apply} close={close} />
                    )}
                  </div>
                </Dialog.Popup>
              </Dialog.Portal>
            </Dialog.Root>
          )}
        </>
      )}
    </>
  );
}
function RuntimeCounts({ item }: { item: { calls: number; failures: number; tokens: number; lastAt: number } }) {
  const { t, locale } = useLanguage();
  return (
    <dl className="model-usage">
      <div>
        <dt>{t("admin.requests")}</dt>
        <dd>{item.calls.toLocaleString(locale)}</dd>
      </div>
      <div>
        <dt>{t("admin.failed")}</dt>
        <dd>{item.failures.toLocaleString(locale)}</dd>
      </div>
      <div>
        <dt>Token</dt>
        <dd>{item.tokens.toLocaleString(locale)}</dd>
      </div>
      <div>
        <dt>{t("admin.lastCall")}</dt>
        <dd>{date(item.lastAt, locale)}</dd>
      </div>
    </dl>
  );
}
function ProviderEditor({
  data,
  id,
  apply,
  close,
}: {
  data: Models;
  id?: string;
  apply(value: Change): Promise<unknown>;
  close(): void;
}) {
  const { t } = useLanguage();
  const saved = data.providers.find((p) => p.id === id);
  const [name, setName] = useState(id ?? ''),
    [url, setURL] = useState(saved?.baseURL ?? ''),
    [protocol, setProtocol] = useState<Models['providers'][number]['protocol']>(saved?.protocol ?? 'openai-chat'),
    [key, setKey] = useState('');
  return (
    <>
      <Form
        label={saved ? t("admin.auditSaveProvider") : t("admin.createProvider")}
        submit={async () => {
          try {
            if (!saved && data.providers.some((p) => p.id === name))
              throw Error(t("admin.providerExists"));
            await apply({
              action: 'provider',
              id: name,
              revision: data.revision,
              baseURL: url,
              protocol,
              ...(key ? { apiKey: key } : {}),
            });
            close();
          } finally {
            setKey('');
          }
        }}
      >
        <div className="form-grid">
          <Field label={t("admin.providerId")}>
            <Input
              disabled={!!saved}
              required
              value={name}
              pattern="[a-z][a-z0-9_\-]{0,62}"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label={t("admin.protocol")}>
            <Select value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}>
              <option value="openai-chat">OpenAI Chat Completions</option>
              <option value="openai-responses">OpenAI Responses</option>
              <option value="anthropic">Anthropic Messages</option>
            </Select>
          </Field>
          <Field label={t("admin.baseUrl")}>
            <Input
              type="url"
              required
              value={url}
              onChange={(e) => setURL(e.target.value)}
              placeholder="https://api.example.com/v1"
            />
          </Field>
          <Field
            label={saved ? t("admin.newApiKey") : t("admin.apiKey")}
            hint={t("admin.keyHint")}
          >
            <Input
              type="password"
              required={!saved?.configured || url !== saved?.baseURL || protocol !== saved?.protocol}
              value={key}
              autoComplete="new-password"
              onChange={(e) => setKey(e.target.value)}
            />
          </Field>
        </div>
      </Form>
      {saved && (
        <div className="admin-actions">
          {saved.configured && (
            <Confirm
              title={t("admin.revokeKey")}
              description={t("admin.revokeKeyWarning")}
              onConfirm={async () => {
                await apply({ action: 'revoke', id: saved.id, revision: data.revision });
                close();
              }}
            >
              {t("admin.revokeKey")}
            </Confirm>
          )}
          <Confirm
            title={t("admin.deleteProvider")}
            description={t("admin.deleteProviderWarning")}
            onConfirm={async () => {
              await apply({ action: 'deleteProvider', id: saved.id, revision: data.revision });
              close();
            }}
          >
            {t("admin.deleteProvider")}
          </Confirm>
        </div>
      )}
    </>
  );
}
const member = (provider: string): Member => ({ provider, model: '', capabilities: [] });
function GroupEditor({
  data,
  id,
  apply,
  close,
}: {
  data: Models;
  id?: string;
  apply(value: Change): Promise<unknown>;
  close(): void;
}) {
  const { t, locale } = useLanguage();
  const [access, setAccess] = useState(false);
  const saved = data.groups.find((g) => g.id === id);
  const [name, setName] = useState(id ?? ''),
    [members, setMembers] = useState(() =>
      (saved?.members ?? [member(data.providers[0]?.id ?? '')]).map((row) => ({ key: crypto.randomUUID(), row })),
    );
  const update = (target: string, delta: Partial<Member>) =>
    setMembers((rows) =>
      rows.map((entry) => (entry.key === target ? { ...entry, row: { ...entry.row, ...delta } } : entry)),
    );
  const move = (index: number, position: number) =>
    setMembers((rows) => {
      const next = [...rows];
      const [entry] = next.splice(index, 1);
      if (entry) next.splice(position, 0, entry);
      return next;
    });
  return (
    <>
      {saved && (
        <div className="tabs" role="group" aria-label={t("admin.groupSettings")}>
          <Button className="tab" aria-pressed={!access} onClick={() => setAccess(false)}>
            {t("admin.memberSettings")}
          </Button>
          <Button className="tab" aria-pressed={access} onClick={() => setAccess(true)}>
            {t("admin.accessGrants")}
          </Button>
        </div>
      )}
      <div hidden={access}>
        <p className="muted">{t("admin.memberOrderHint")}</p>
        <Form
          label={saved ? t("admin.auditSaveGroup") : t("admin.createGroup")}
          submit={async () => {
            if (!saved && data.groups.some((g) => g.id === name))
              throw Error(t("admin.groupExists"));
            await apply({ action: 'group', id: name, revision: data.revision, members: members.map((m) => m.row) });
            close();
          }}
        >
          <Field label={t("admin.groupId")}>
            <Input
              disabled={!!saved}
              required
              value={name}
              pattern="[a-z][a-z0-9_\-]{0,62}"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          {members.map(({ row: m, key }, i) => (
            <section className="admin-member" key={key}>
              <div className="page-title">
                <h3>{t("admin.memberNumber", { count: (i + 1).toLocaleString(locale) })}</h3>
                <div className="admin-actions">
                  <Button
                    className="button"
                    aria-label={t("admin.moveMember", { count: (i + 1).toLocaleString(locale) })}
                    disabled={i === 0}
                    onClick={() => move(i, i - 1)}
                  >
                    {t("admin.moveUp")}
                  </Button>
                  <Button
                    className="button"
                    disabled={members.length === 1}
                    onClick={() => setMembers((rows) => rows.filter((x) => x.key !== key))}
                  >
                    {t("admin.remove")}
                  </Button>
                </div>
              </div>
              <div className="form-grid">
                <Field label={t("admin.provider")}>
                  <Select required value={m.provider} onChange={(e) => update(key, { provider: e.target.value })}>
                    {data.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id}
                        {p.configured ? '' : t("admin.missingKey")}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t("admin.upstreamModelId")}>
                  <Input
                    required
                    value={m.model}
                    maxLength={192}
                    placeholder={t("admin.matchProviderApi")}
                    onChange={(e) => update(key, { model: e.target.value })}
                  />
                </Field>
              </div>
              <div className="admin-actions">
                {(
                  [
                    ['tools', t("admin.toolCalls")],
                    ['structured-output', t("admin.structuredOutput")],
                    ['vision', t("admin.vision")],
                  ] as const
                ).map(([cap, label]) => (
                  <Check
                    key={cap}
                    label={label}
                    checked={m.capabilities.includes(cap)}
                    onChange={(value) =>
                      update(key, {
                        capabilities: value ? [...m.capabilities, cap] : m.capabilities.filter((c) => c !== cap),
                      })
                    }
                  />
                ))}
              </div>
              <Check
                label={t("admin.declareCapacity")}
                checked={!!m.limits}
                onChange={(value) => update(key, { limits: value ? { context: 32768, output: 4096 } : undefined })}
              />
              {m.limits && (
                <div className="form-grid">
                  <Field label={t("admin.contextLimit")}>
                    <Input
                      type="number"
                      required
                      min={1}
                      value={m.limits.context}
                      onChange={(e) =>
                        update(key, { limits: { context: Number(e.target.value), output: m.limits!.output } })
                      }
                    />
                  </Field>
                  <Field label={t("admin.outputLimit")}>
                    <Input
                      type="number"
                      required
                      min={1}
                      max={m.limits.context}
                      value={m.limits.output}
                      onChange={(e) =>
                        update(key, { limits: { context: m.limits!.context, output: Number(e.target.value) } })
                      }
                    />
                  </Field>
                </div>
              )}
            </section>
          ))}
          <Button
            className="button"
            disabled={members.length >= 32}
            onClick={() =>
              setMembers((rows) => [...rows, { key: crypto.randomUUID(), row: member(data.providers[0]?.id ?? '') }])
            }
          >
            <Glyph name="plus" size={16} />
            {t("admin.addMember")}
          </Button>
        </Form>
        {saved && (
          <Confirm
            title={t("admin.deleteGroup")}
            description={t("admin.deleteGroupWarning")}
            onConfirm={async () => {
              await apply({ action: 'deleteGroup', id: saved.id, revision: data.revision });
              close();
            }}
          >
            {t("admin.deleteGroup")}
          </Confirm>
        )}
      </div>
      {saved && access && <Grants model={saved.ref} />}
    </>
  );
}
function Grants({ model }: { model: string }) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [userId, setUser] = useState(''),
    [cursor, setCursor] = useState<string>();
  const path = { ref: model };
  const grants = useRemote(model, async (signal) =>
    result(await api.client.GET('/v1/admin/models/{ref}/grants', { signal, params: { path } })),
  );
  const users = useRemote(cursor ?? '', async (signal) =>
    result(await api.client.GET('/v1/admin/users', { signal, params: { query: { cursor } } })),
  );
  const apply = async (id: string, enabled: boolean) => {
    result(await api.client.PUT('/v1/admin/models/{ref}/grants', { params: { path }, body: { userId: id, enabled } }));
    grants.reload();
    setUser('');
  };
  return (
    <section className="admin-grants">
      <h3>{t("admin.authorizedUsers")}</h3>
      <p className="muted">{t("admin.grantsHint")}</p>
      {!grants.data ? (
        <Loading error={grants.error} retry={grants.reload} />
      ) : (
        <div className="admin-rows">
          {!grants.data.length && <Empty>{t("admin.noGrants")}</Empty>}
          {grants.data.map((entry) => (
            <article className="admin-row" key={entry.userId}>
              <strong>{entry.username}</strong>
              <Confirm
                title={t("admin.revokeNamed", { name: entry.username })}
                description={t("admin.revokeGrantWarning")}
                onConfirm={() => apply(entry.userId, false)}
              >
                {t("admin.revokeGrant")}
              </Confirm>
            </article>
          ))}
        </div>
      )}
      {!users.data ? (
        <Loading error={users.error} retry={users.reload} />
      ) : (
        <>
          <Form label={t("admin.grant")} submitDisabled={!userId} submit={() => apply(userId, true)}>
            <Field label={t("admin.selectUser")}>
              <Select required value={userId} onChange={(e) => setUser(e.target.value)}>
                <option value="">{t("admin.chooseAccount")}</option>
                {users.data.items
                  .filter((u) => u.enabled && !grants.data?.some((g) => g.userId === u.id))
                  .map((u) => (
                    <option value={u.id} key={u.id}>
                      {u.username}
                    </option>
                  ))}
              </Select>
            </Field>
          </Form>
          {(cursor || users.data.nextCursor) && (
            <Pager nextCursor={users.data.nextCursor} onNext={setCursor} onReset={() => setCursor(undefined)} />
          )}
        </>
      )}
    </section>
  );
}
function InventoryPage({ applications }: { applications: boolean }) {
  const { t, locale } = useLanguage();
  const { api } = useSession();
  const [kind, setKind] = useState<'agent' | 'resource' | 'application'>(applications ? 'application' : 'agent'),
    [cursor, setCursor] = useState<string>();
  const page = useRemote(kind + ':' + cursor, async (signal) =>
    result(
      await api.client.GET('/v1/admin/inventory/{kind}', { signal, params: { path: { kind }, query: { cursor } } }),
    ),
  );
  return (
    <>
      <PageTitle
        title={t("admin.inventoryTitle")}
        description={t("admin.inventoryDescription")}
      />
      <section className="card">
        <Field label={t("admin.directory")}>
          <Select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setCursor(undefined);
            }}
          >
            <option value="agent">{t("admin.publicAgent")}</option>
            <option value="resource">{t("admin.publicResources")}</option>
            <option value="application">{t("admin.apiApplication")}</option>
          </Select>
        </Field>
        {!page.data ? (
          <Loading error={page.error} retry={page.reload} />
        ) : (
          <>
            {!page.data.items.length && <Empty>{t("admin.emptyDirectory")}</Empty>}
            <div className="admin-rows">
              {page.data.items.map((item) => (
                <article className="admin-row" key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.type} · {item.enabled ? t("admin.enabled") : t("admin.disabled")} · {date(item.createdAt, locale)}
                    </small>
                    {kind === 'application' && (
                      <small>
                        {t("admin.inventoryRuns", { runs: item.runs?.toLocaleString(locale) ?? '', failures: item.failures?.toLocaleString(locale) ?? '' })}
                      </small>
                    )}
                  </div>
                  {item.enabled ? (
                    <Confirm
                      title={t("admin.disableNamed", { name: item.name })}
                      description={
                        kind === 'application'
                          ? t("admin.disableApplicationWarning")
                          : t("admin.unpublishWarning")
                      }
                      onConfirm={async () => {
                        result(
                          await api.client.PATCH('/v1/admin/inventory/{kind}/{id}', {
                            params: { path: { id: item.id, kind } },
                            body: { enabled: false },
                          }),
                        );
                        page.reload();
                      }}
                    >
                      {kind === 'application' ? t("admin.disableApplication") : t("admin.unpublishItem")}
                    </Confirm>
                  ) : (
                    kind === 'application' && (
                      <Action
                        onClick={async () => {
                          result(
                            await api.client.PATCH('/v1/admin/inventory/{kind}/{id}', {
                              params: { path: { id: item.id, kind } },
                              body: { enabled: true },
                            }),
                          );
                          page.reload();
                        }}
                      >
                        {t("admin.enableApplication")}
                      </Action>
                    )
                  )}
                </article>
              ))}
            </div>
            {(cursor || page.data.nextCursor) && (
              <Pager nextCursor={page.data.nextCursor} onNext={setCursor} onReset={() => setCursor(undefined)} />
            )}
          </>
        )}
      </section>
    </>
  );
}
function SettingsPage() {
  const { t } = useLanguage();
  const { api } = useSession();
  const settings = useRemote('admin-settings', async (signal) =>
    result(await api.client.GET('/v1/admin/settings', { signal })),
  );
  const models = useRemote('admin-model-select', async (signal) =>
    result(await api.client.GET('/v1/admin/models', { signal })),
  );
  return (
    <>
      <PageTitle title={t("admin.settingsTitle")} description={t("admin.settingsDescription")} />
      <section className="card">
        {!settings.data ? (
          <Loading error={settings.error} retry={settings.reload} />
        ) : (
          <SettingsForm
            initial={settings.data}
            models={models.data}
            loadModels={() => models.reload()}
            failed={!!models.error}
          />
        )}
      </section>
    </>
  );
}
function SettingsForm({
  initial,
  models,
  loadModels,
  failed,
}: {
  initial: Settings;
  models?: Models;
  loadModels(): void;
  failed: boolean;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [value, set] = useState(initial),
    [saved, setSaved] = useState(false);
  return (
    <Form
      label={t("admin.saveSettings")}
      submit={async () => {
        set(
          result(
            await api.client.PATCH('/v1/admin/settings', {
              body: {
                title: value.title,
                registrationEnabled: value.registrationEnabled,
                ...(models ? { defaultModel: value.defaultModel } : {}),
              },
            }),
          ),
        );
        document.title = value.title;
        setSaved(true);
      }}
    >
      <Field label={t("admin.platformName")}>
        <Input
          required
          value={value.title}
          maxLength={80}
          onChange={(e) => {
            set({ ...value, title: e.target.value });
            setSaved(false);
          }}
        />
      </Field>
      <Check
        label={t("admin.allowRegistration")}
        checked={value.registrationEnabled}
        onChange={(registrationEnabled) => {
          set({ ...value, registrationEnabled });
          setSaved(false);
        }}
      />
      <Field label={t("admin.defaultGroup")} hint={t("admin.defaultGroupHint")}>
        <Select
          value={value.defaultModel ?? ''}
          disabled={!models}
          onChange={(e) => {
            set({ ...value, defaultModel: e.target.value || null });
            setSaved(false);
          }}
        >
          <option value="">{t("admin.noDefaultGroup")}</option>
          {value.defaultModel && !models?.groups.some((g) => g.ref === value.defaultModel) && (
            <option value={value.defaultModel}>{t("admin.currentGroupUnavailable")}</option>
          )}
          {models?.groups.map((g) => (
            <option key={g.ref} value={g.ref}>
              {g.id}
            </option>
          ))}
        </Select>
      </Field>
      {failed && (
        <Button className="button" onClick={loadModels}>
          {t("admin.retryGroups")}
        </Button>
      )}
      {saved && (
        <p className="notice" role="status">
          {t("admin.settingsSaved")}
        </p>
      )}
    </Form>
  );
}
function AuditPage() {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>();
  const page = useRemote(cursor ?? '', async (signal) =>
    result(await api.client.GET('/v1/admin/audit', { signal, params: { query: { cursor } } })),
  );
  return (
    <>
      <PageTitle title={t("admin.auditTitle")} description={t("admin.auditDescription")} />
      <section className="card">
        {!page.data ? (
          <Loading error={page.error} retry={page.reload} />
        ) : (
          <>
            <div className="admin-rows">
              {page.data.items.map((item) => (
                <article className="admin-row" key={item.id}>
                  <div>
                    <strong>{actionLabel(item, t)}</strong> <code>{item.action}</code>
                    <small>
                      {t("admin.auditDetails", { actor: item.actorId, subject: item.subject })}
                    </small>
                  </div>
                  <time>{date(item.createdAt, locale)}</time>
                </article>
              ))}
            </div>
            {(cursor || page.data.nextCursor) && (
              <Pager nextCursor={page.data.nextCursor} onNext={setCursor} onReset={() => setCursor(undefined)} />
            )}
          </>
        )}
      </section>
    </>
  );
}
