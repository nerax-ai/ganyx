import { useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  createConnectionSchema,
  updateConnectionSchema,
  createToolConnectionSchema,
  updateToolConnectionSchema,
  createApiTokenSchema,
  type Connection,
  type ToolConnection,
} from "@ganyx/contracts";
import { result, collectPages } from "./api";
import { useSession } from "./session";
import {
  Button,
  Field,
  Input,
  Select,
  Form,
  Check,
  JsonField,
  Action,
  Confirm,
  Loading,
  Empty,
  PageTitle,
  Pager,
  useRemote,
} from "./ui";
import { formatJson } from "./run-state";
import { useLanguage } from "./language";
import { translate } from "./i18n";
import { ChannelsAccess } from "./channels";
import { Environments } from "./environments";

function parseHeaders(value: string, message: string): unknown {
  try { return JSON.parse(value); }
  catch { throw new Error(message); }
}

export function ConnectionsPage() {
  const { t } = useLanguage();
  return (
    <>
      <PageTitle
        title={t("connections.title")}
        description={t("connections.description")}
      />
      <Tabs.Root defaultValue="models">
        <Tabs.List className="tabs" aria-label={t("connections.types")}>
          <Tabs.Tab className="tab" value="models">
            {t("connections.models")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="tools">
            {t("connections.toolCredentials")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="environments">{t("connections.environments")}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="models" className="tab-panel">
          <ModelConnections />
        </Tabs.Panel>
        <Tabs.Panel value="tools" className="tab-panel">
          <ToolConnections />
        </Tabs.Panel>
        <Tabs.Panel value="environments" className="tab-panel"><Environments /></Tabs.Panel>
      </Tabs.Root>
    </>
  );
}
function ModelConnections() {
  const { t } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState("new");
  const page = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/connections", {
        signal,
        params: { query: { cursor } },
      }),
    ),
  );
  return (
    <div className="detail-grid">
      <section className="card">
        <div className="page-title">
          <h2>{t("connections.myModels")}</h2>
          <Button className="button" onClick={() => setSelected("new")}>
            {t("connections.addConnection")}
          </Button>
        </div>
        {!page.data ? (
          <Loading error={page.error} retry={page.reload} />
        ) : (
          <>
            {page.data.items.filter(item=>!item.platformGroupRef).map((item) => (
              <Button
                className={`select-row ${selected === item.id ? "selected" : ""}`}
                key={item.id}
                onClick={() => setSelected(item.id)}
              >
                <span>
                  {item.name}
                  <small>
                    {item.model} · {item.protocol}
                  </small>
                </span>
                <span className="subtle-badge">
                  {item.enabled ? t("connections.enabled") : t("connections.disabled")}
                </span>
              </Button>
            ))}
            {!page.data.items.some(item=>!item.platformGroupRef) && (
              <Empty>{t("connections.emptyModels")}</Empty>
            )}
            <Pager
              nextCursor={page.data.nextCursor}
              onNext={setCursor}
              onReset={() => setCursor(undefined)}
            />
          </>
        )}
      </section>
      <section className="card">
        <h2>{selected === "new" ? t("connections.newModel") : t("connections.editConnection")}</h2>
        <ModelConnectionLoader
          key={selected}
          id={selected}
          onSaved={(value) => {
            page.reload();
            setSelected(value.id);
          }}
        />
      </section>
    </div>
  );
}
function ModelConnectionLoader({
  id,
  onSaved,
}: {
  id: string;
  onSaved(value: Connection): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [saved, setSaved] = useState(false);
  const page = useRemote(id, async (signal) =>
    id === "new"
      ? null
      : result(
          await api.client.GET("/v1/connections/{id}", {
            signal,
            params: { path: { id } },
          }),
        ),
  );
  return (
    <>
      {saved && (
        <p role="status">{t("connections.saved")}</p>
      )}
      {id !== "new" && !page.data ? (
        <Loading error={page.error} retry={page.reload} />
      ) : (
        <ModelConnectionEditor
          initial={page.data ?? undefined}
          onSaved={(value) => {
            setSaved(true);
            onSaved(value);
            page.reload();
          }}
        />
      )}
    </>
  );
}
function ModelConnectionEditor({
  initial,
  onSaved,
}: {
  initial?: Connection;
  onSaved(value: Connection): void;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [name, setName] = useState(initial?.name ?? ""),
    [protocol, setProtocol] = useState<Connection["protocol"]>(
      initial?.protocol ?? "openai-chat",
    );
  const [baseURL, setURL] = useState(
      initial?.baseURL ?? "https://api.openai.com/v1",
    ),
    [model, setModel] = useState(initial?.model ?? ""),
    [apiKey, setKey] = useState(""),
    [capabilities, setCapabilities] = useState(initial?.capabilities ?? []),
    [enabled, setEnabled] = useState(initial?.enabled ?? true);
  return (
    <Form
      label={initial ? t("connections.saveConnection") : t("connections.createConnection")}
      submit={async () => {
        const values = {
          name,
          protocol,
          baseURL,
          model,
          capabilities,
          ...(apiKey ? { apiKey } : {}),
        };
        const value = initial
          ? result(
              await api.client.PATCH("/v1/connections/{id}", {
                params: { path: { id: initial.id } },
                body: updateConnectionSchema.parse({ ...values, enabled }),
              }),
            )
          : result(
              await api.client.POST("/v1/connections", {
                body: createConnectionSchema.parse(values),
              }),
            );
        setKey("");
        onSaved(value);
      }}
    >
      <Field label={t("connections.name")}>
        <Input
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label={t("connections.protocol")}>
        <Select
          value={protocol}
          onChange={(e) =>
            setProtocol(e.target.value as Connection["protocol"])
          }
        >
          <option value="openai-chat">
            {t("connections.compatible")}
          </option>
          <option value="openai-responses">OpenAI Responses</option>
          <option value="anthropic">Anthropic Messages</option>
        </Select>
      </Field>
      <Field
        label={t("connections.baseUrl")}
        hint={
          protocol === "anthropic"
            ? t("connections.anthropicHint")
            : t("connections.baseHint")
        }
      >
        <Input
          type="url"
          required
          value={baseURL}
          onChange={(e) => setURL(e.target.value)}
        />
      </Field>
      <Field label={t("connections.modelId")}>
        <Input
          required
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder={t("connections.modelPlaceholder")}
        />
      </Field>
      <Field label={initial ? t("connections.newKey") : t("connections.key")}>
        <Input
          type="password"
          autoComplete="new-password"
          required={!initial}
          value={apiKey}
          onChange={(e) => setKey(e.target.value)}
        />
      </Field>
      <fieldset className="section-fieldset">
        <legend>{t("connections.capabilities")}</legend>
        <p className="muted">
          {t("connections.capabilitiesHint")}
        </p>
        {(["tools", "structured-output", "vision"] as const).map(
          (capability) => (
            <Check
              key={capability}
              label={capability}
              checked={capabilities.includes(capability)}
              onChange={(checked) =>
                setCapabilities((values) =>
                  checked
                    ? [...values, capability]
                    : values.filter((value) => value !== capability),
                )
              }
            />
          ),
        )}
      </fieldset>
      {initial && (
        <>
          <Check label={t("connections.enableConnection")} checked={enabled} onChange={setEnabled} />
          <p className="muted">
            {t("connections.revisionWarning", { revision: initial.credentialRevision.toLocaleString(locale) })}
          </p>
        </>
      )}
    </Form>
  );
}

function ToolConnections() {
  const { t } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState("new");
  const page = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/tool-connections", {
        signal,
        params: { query: { cursor } },
      }),
    ),
  );
  return (
    <div className="detail-grid">
      <section className="card">
        <div className="page-title">
          <h2>{t("connections.myTools")}</h2>
          <Button className="button" onClick={() => setSelected("new")}>
            {t("connections.addTool")}
          </Button>
        </div>
        {!page.data ? (
          <Loading error={page.error} retry={page.reload} />
        ) : (
          <>
            {page.data.items.map((item) => (
              <Button
                className={`select-row ${selected === item.id ? "selected" : ""}`}
                key={item.id}
                onClick={() => setSelected(item.id)}
              >
                <span>
                  {item.name}
                  <small>{item.origin}</small>
                  <small className="code">{item.id}</small>
                </span>
                <span>{item.enabled ? t("connections.enabled") : t("connections.disabled")}</span>
              </Button>
            ))}
            {!page.data.items.length && (
              <Empty>{t("connections.emptyTools")}</Empty>
            )}
            <Pager
              nextCursor={page.data.nextCursor}
              onNext={setCursor}
              onReset={() => setCursor(undefined)}
            />
          </>
        )}
      </section>
      <section className="card">
        <h2>{selected === "new" ? t("connections.newTool") : t("connections.editTool")}</h2>
        <ToolConnectionLoader
          key={selected}
          id={selected}
          onSaved={(value) => {
            page.reload();
            setSelected(value?.id ?? 'new');
          }}
        />
      </section>
    </div>
  );
}
function ToolConnectionLoader({
  id,
  onSaved,
}: {
  id: string;
  onSaved(value?: ToolConnection): void;
}) {
  const { api } = useSession(),
    page = useRemote(id, async (signal) =>
      id === "new"
        ? null
        : result(
            await api.client.GET("/v1/tool-connections/{id}", {
              signal,
              params: { path: { id } },
            }),
          ),
    );
  if (id !== "new" && !page.data)
    return <Loading error={page.error} retry={page.reload} />;
  return (
    <ToolConnectionEditor
      initial={page.data ?? undefined}
      onSaved={(value) => {
        onSaved(value);
        page.reload();
      }}
    />
  );
}
function ToolConnectionEditor({
  initial,
  onSaved,
}: {
  initial?: ToolConnection;
  onSaved(value?: ToolConnection): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [name, setName] = useState(initial?.name ?? ""),
    [origin, setOrigin] = useState(initial?.origin ?? ""),
    [headers, setHeaders] = useState(""),
    [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [kind, setKind] = useState(initial?.kind ?? 'http');
  const [configuration, setConfiguration] = useState<Record<string, string>>(initial?.configuration ?? {});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const catalog = useRemote('tool-connection-kinds', async signal => result(await api.client.GET('/v1/extensions', { signal })));
  const requirements = [...new Map((catalog.data?.items ?? []).flatMap(item => item.connectionRequirement ? [[item.connectionRequirement.kind, item.connectionRequirement] as const] : [])).values()];
  const requirement = requirements.find(item => item.kind === kind);
  const fields = (schema?: Record<string, unknown>) => Object.entries((schema?.properties ?? {}) as Record<string, { type?: string; description?: string; maxLength?: number; enum?: string[] }>);
  return (
    <Form
      label={initial ? t("connections.saveTool") : t("connections.createTool")}
      submit={async () => {
        const providedSecrets = Object.fromEntries(Object.entries(secrets).filter(([, value]) => value.length > 0));
        const values = {
          name,
          ...(kind === 'http' ? (headers.trim() ? { headers: parseHeaders(headers, t("connections.invalidHeaders")) } : {}) : { configuration, ...(Object.keys(providedSecrets).length || !initial ? { secrets: providedSecrets } : {}) }),
        };
        const value = initial
          ? result(
              await api.client.PATCH("/v1/tool-connections/{id}", {
                params: { path: { id: initial.id } },
                body: updateToolConnectionSchema.parse({ ...values, enabled }),
              }),
            )
          : result(
              await api.client.POST("/v1/tool-connections", {
                body: createToolConnectionSchema.parse({ ...values, origin, ...(kind === 'http' ? {} : { kind }) }),
              }),
            );
        setHeaders("");
        setSecrets({});
        onSaved(value);
      }}
    >
      <Field label={t("connections.toolName")}>
        <Input
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label={t("connections.toolType")} hint={t("connections.toolTypeHint")}>
        <Select value={kind} disabled={!!initial} onChange={event => { setKind(event.target.value); setConfiguration({}); setSecrets({}); setHeaders(''); }}>
          <option value="http">{t("connections.httpHeaders")}</option>
          {requirements.map(item => <option key={item.kind} value={item.kind}>{item.kind}</option>)}
        </Select>
      </Field>
      {kind !== 'http' && !catalog.data && <Loading error={catalog.error} retry={catalog.reload} />}
      {kind !== 'http' && catalog.data && !requirement && <p role="alert">{t("connections.unavailableKind")}</p>}
      {kind !== 'http' && requirement && <>
        {fields(requirement.configurationSchema).map(([key, field]) => <Field key={key} label={t("connections.configuration", { key })} hint={field.description ?? t("connections.configurationHint")}>
          {field.enum ? <Select value={configuration[key] ?? ''} required={(requirement.configurationSchema.required as string[] | undefined)?.includes(key)} onChange={event => setConfiguration(value => {
            const next = { ...value }; if (event.target.value) next[key] = event.target.value; else delete next[key]; return next;
          })}><option value="">{t("connections.defaultValue")}</option>{field.enum.map(option => <option key={option} value={option}>{option}</option>)}</Select>
            : <textarea className="input" rows={key === 'ca' ? 4 : 2} maxLength={field.maxLength} value={configuration[key] ?? ''} required={(requirement.configurationSchema.required as string[] | undefined)?.includes(key)} onChange={event => setConfiguration(value => ({ ...value, [key]: event.target.value }))} />}
        </Field>)}
        {fields(requirement.secretSchema).map(([key, field]) => <Field key={key} label={t(initial ? "connections.secretExisting" : "connections.secret", { key })} hint={field.description ?? t("connections.secretHint")}><Input type="password" autoComplete="new-password" value={secrets[key] ?? ''} required={!initial && (requirement.secretSchema.required as string[] | undefined)?.includes(key)} onChange={event => setSecrets(value => ({ ...value, [key]: event.target.value }))} /></Field>)}
      </>}
      <Field
        label={t("connections.origin")}
        hint={t("connections.originHint")}
      >
        <Input
          type="url"
          required
          disabled={!!initial}
          value={origin}
          onChange={(e) => setOrigin(e.target.value)}
        />
      </Field>
      {kind === 'http' && <Field
        label={initial ? t("connections.newHeaders") : t("connections.headers")}
        hint={t("connections.headersHint")}
      >
        <textarea
          className="input code secret-input"
          rows={4}
          autoComplete="off"
          spellCheck={false}
          required={!initial}
          value={headers}
          onChange={(e) => setHeaders(e.target.value)}
        />
      </Field>}
      {initial && (
        <Check label={t("connections.enableTool")} checked={enabled} onChange={setEnabled} />
      )}
      <p className="muted">
        {t("connections.toolWarning")}
      </p>
      {initial && <Confirm title={t("connections.deleteToolTitle", { name: initial.name })} description={t("connections.deleteToolDescription")} onConfirm={async () => { result(await api.client.DELETE('/v1/tool-connections/{id}', { params: { path: { id: initial.id } } })); onSaved(); }}>{t("connections.deleteTool")}</Confirm>}
    </Form>
  );
}

export function AccessPage() {
  const { t } = useLanguage();
  return (
    <>
      <PageTitle
        title={t("connections.access")}
        description={t("connections.accessDescription")}
      />
      <Tabs.Root defaultValue="applications">
        <Tabs.List className="tabs" aria-label={t("connections.accessTypes")}>
          <Tabs.Tab className="tab" value="applications">
            {t("connections.applicationApi")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="channels">
            {t("connections.channels")}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="applications" className="tab-panel">
          <ApplicationAccess />
        </Tabs.Panel>
        <Tabs.Panel value="channels" className="tab-panel">
          <ChannelsAccess />
        </Tabs.Panel>
      </Tabs.Root>
    </>
  );
}

export function ApplicationAccess({
  applicationId,
  instances,
}: {
  applicationId?: string;
  instances?: import("@ganyx/contracts").Instance[];
} = {}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [name, setName] = useState(""),
    [agentIds, setAgents] = useState<string[]>([]),
    [scopes, setScopes] = useState<
      ("agents:read" | "runs:read" | "runs:write")[]
    >(["runs:read", "runs:write"]),
    [days, setDays] = useState(30),
    [secret, setSecret] = useState("");
  const tokens = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/tokens", {
        signal,
        params: { query: { cursor, applicationId } },
      }),
    ),
  );
  const agents = useRemote("token-agents", async (signal) => {
    if (instances) {
      const groups = new Map<string, string[]>();
      for (const instance of instances)
        groups.set(instance.agentId, [
          ...(groups.get(instance.agentId) ?? []),
          instance.name,
        ]);
      return [...groups].map(([id, names]) => ({
        id,
        name: `${names.join(", ")} · Agent ${id}`,
      }));
    }
    return (
      await collectPages(async (cursor) =>
        result(
          await api.client.GET("/v1/agents", {
            signal,
            params: { query: { scope: "discover", cursor, limit: 100 } },
          }),
        ),
      )
    ).filter((agent) => agent.allowedActions.includes("use"));
  });
  const [extraId, setExtraId] = useState("");
  return (
    <>
      <div className="detail-grid">
        <section className="card">
          <h2>{t("connections.createApplicationToken")}</h2>
          <p className="hint">
            {applicationId ? (
              t("connections.rotationHint")
            ) : (
              <>
                {t("connections.legacyMessage").split("{applications}")[0]}
                <a href="#/applications">{t("connections.applications")}</a>
                {t("connections.legacyMessage").split("{applications}")[1]}
              </>
            )}
          </p>
          <Form
            label={t("connections.createToken")}
            submit={async () => {
              const created = result(
                await api.client.POST("/v1/tokens", {
                  body: createApiTokenSchema.parse({
                    name,
                    applicationId,
                    agentIds: [
                      ...new Set([
                        ...agentIds,
                        ...extraId
                          .split(",")
                          .map((item) => item.trim())
                          .filter(Boolean),
                      ]),
                    ],
                    scopes,
                    expiresInDays: days,
                  }),
                }),
              );
              setSecret(created.token);
              tokens.reload();
            }}
          >
            <Field label={t("connections.tokenName")}>
              <Input
                required
                pattern="[a-z0-9][a-z0-9_\-]{0,63}"
                placeholder={t("connections.tokenNameHint")}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <fieldset className="section-fieldset">
              <legend>{t("connections.allowedAgents")}</legend>
              {!agents.data ? (
                <Loading error={agents.error} retry={agents.reload} />
              ) : (
                agents.data.map((agent) => (
                  <Check
                    label={agent.name}
                    key={agent.id}
                    checked={agentIds.includes(agent.id)}
                    onChange={(checked) =>
                      setAgents((values) =>
                        checked
                          ? [...values, agent.id]
                          : values.filter((value) => value !== agent.id),
                      )
                    }
                  />
                ))
              )}
              {!instances && (
                <Field
                  label={t("connections.extraAgents")}
                  hint={t("connections.extraAgentsHint")}
                >
                  <Input
                    value={extraId}
                    onChange={(e) => setExtraId(e.target.value)}
                  />
                </Field>
              )}
            </fieldset>
            <div className="actions">
              {(["agents:read", "runs:read", "runs:write"] as const).map(
                (scope) => (
                  <Check
                    label={scope}
                    key={scope}
                    checked={scopes.includes(scope)}
                    onChange={(checked) =>
                      setScopes((values) =>
                        checked
                          ? [...values, scope]
                          : values.filter((value) => value !== scope),
                      )
                    }
                  />
                ),
              )}
            </div>
            <Field label={t("connections.validDays")}>
              <Input
                type="number"
                min={1}
                max={365}
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              />
            </Field>
          </Form>
          {secret && (
            <section className="notice">
              <p>{t("connections.tokenOnce")}</p>
              <pre className="secret-input">{secret}</pre>
              <Action onClick={() => navigator.clipboard.writeText(secret)}>
                {t("connections.copyToken")}
              </Action>
              <Button className="button" onClick={() => setSecret("")}>
                {t("connections.savedClose")}
              </Button>
            </section>
          )}
        </section>
        <section className="card">
          <h2>{t("connections.httpCall")}</h2>
          <pre>{`POST ${window.location.origin}/v1/runs\nAuthorization: Bearer <APPLICATION_TOKEN>\nContent-Type: application/json\nIdempotency-Key: <business-request-id>\n\n${formatJson({ ...(applicationId ? { instanceId: instances?.[0]?.id, externalUserId: "user-1", externalSessionId: "session-1" } : { agent: "owner/agent-name" }), input: { prompt: translate("zh-CN", "connections.samplePrompt") }, waitMs: 0 })}`}</pre>
          <p>
            {t("connections.runIdHint")} {" "}
            {applicationId
              ? t("connections.applicationCallHint")
              : t("connections.namedCallHint")}
          </p>
          <a href="/openapi.json" target="_blank" rel="noreferrer">
            {t("connections.contract")}
          </a>
        </section>
      </div>
      <section className="card">
        <h2>{t("connections.applicationTokens")}</h2>
        {!tokens.data ? (
          <Loading error={tokens.error} retry={tokens.reload} />
        ) : (
          <>
            {tokens.data.items.map((token) => (
              <div className="list-row" key={token.id}>
                <span>
                  {token.name}{" "}
                  {!applicationId && token.applicationId && (
                    <a href={`#/applications/${token.applicationId}`}>
                      {t("connections.owningApplication")}
                    </a>
                  )}
                  <small>
                    {token.scopes.join(" · ")} · {t("connections.expires", { date: new Date(token.expiresAt).toLocaleString(locale) })}
                  </small>
                </span>
                {token.revoked ? (
                  <span>{t("connections.revoked")}</span>
                ) : (
                  <Confirm
                    title={t("connections.revokeTitle")}
                    description={t("connections.revokeDescription")}
                    onConfirm={async () => {
                      result(
                        await api.client.DELETE("/v1/tokens/{id}", {
                          params: { path: { id: token.id } },
                        }),
                      );
                      setSecret("");
                      tokens.reload();
                    }}
                  >
                    {t("connections.revoke")}
                  </Confirm>
                )}
              </div>
            ))}
            {!tokens.data.items.length && <Empty>{t("connections.noTokens")}</Empty>}
            <Pager
              nextCursor={tokens.data.nextCursor}
              onNext={setCursor}
              onReset={() => setCursor(undefined)}
            />
          </>
        )}
      </section>
    </>
  );
}

export function SettingsPage() {
  const { t, locale } = useLanguage();
  const { api, user } = useSession(),
    policy = useRemote("decision-policy", async (signal) =>
      result(await api.client.GET("/v1/decision-policy", { signal })),
    );
  return (
    <>
      <PageTitle
        title={t("connections.settings")}
        description={t("connections.settingsDescription")}
      />
      <div className="detail-grid">
        <section className="card">
          <h2>{t("connections.personalSpace")}</h2>
          <dl>
            <dt>{t("connections.username")}</dt>
            <dd>{user.username}</dd>
            <dt>{t("connections.userId")}</dt>
            <dd className="code">{user.id}</dd>
            <dt>{t("connections.spaceId")}</dt>
            <dd className="code">{user.spaceId}</dd>
          </dl>
          <p className="muted">
            {t("connections.cookieHint")}
          </p>
        </section>
        <section className="card">
          <h2>{t("connections.decision")}</h2>
          {!policy.data ? (
            <Loading error={policy.error} retry={policy.reload} />
          ) : policy.data.enabled ? (
            <>
              <p>
                {t("connections.decisionEnabled", { provider: policy.data.provider, model: policy.data.model })}
              </p>
              <p>{policy.data.dataNotice}</p>
              <p>{policy.data.costNotice}</p>
              <p>
                {t("connections.decisionLimits", { timeout: policy.data.timeoutMs.toLocaleString(locale), confidence: policy.data.minimumConfidence.toLocaleString(locale) })}
              </p>
              <p className="muted">
                {t("connections.decisionHint")}
              </p>
            </>
          ) : (
            <p>{t("connections.decisionDisabled")}</p>
          )}
        </section>
      </div>
    </>
  );
}
