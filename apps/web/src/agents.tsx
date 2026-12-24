import { useEffect, useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  agentDefinitionSchema,
  createAgentSchema,
  extensionConfigurationsSchema,
  grantSchema,
  resourceBindingsSchema,
  type Agent,
  type AgentDefinition,
  type Instance,
  type ResourceReference,
} from "@ganyx/contracts";
import { result, collectPages } from "./api";
import { IdentityMark, Glyph } from "./glyph";
import { useSession } from "./session";
import { useLanguage } from "./language";
import { agents as chineseAgents } from "./locales/zh-CN.agents";
import {
  Button,
  Field,
  Input,
  Textarea,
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
import { formatJson, parseJson } from "./run-state";
import { catalogToolChoices, selectCatalogTools, toolRiskLabel } from './tool-selection';
import { ToolParameterHelp } from './tool-parameters';

const defaultDefinition = agentDefinitionSchema.parse({
  instructions: chineseAgents["agents.defaultInstructions"],
});
const agentLink = (id: string) => `#/agents/${encodeURIComponent(id)}`;

export function AgentsPage({ discover = false }: { discover?: boolean }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [archived, setArchived] = useState(false),
    [creating, setCreating] = useState(false);
  const page = useRemote(`${discover}/${cursor}/${archived}`, async (signal) =>
    result(
      await api.client.GET("/v1/agents", {
        signal,
        params: {
          query: {
            scope: discover ? "discover" : "mine",
            limit: 24,
            cursor,
            includeArchived: archived ? "true" : "false",
          },
        },
      }),
    ),
  );
  return (
    <>
      <PageTitle
        title={discover ? t("agents.discover") : t("agents.myAgents")}
        description={
          discover
            ? t("agents.discoverDescription")
            : t("agents.myDescription")
        }
      >
        {!discover && (
          <Button
            className="button primary"
            onClick={() => setCreating((v) => !v)}
          >
            {creating ? t("agents.collapse") : t("agents.newAgent")}
          </Button>
        )}
      </PageTitle>
      {!discover && (
        <Check
          label={t("agents.showArchived")}
          checked={archived}
          onChange={(value) => {
            setArchived(value);
            setCursor(undefined);
          }}
        />
      )}
      {creating && (
        <section className="card">
          <AgentEditor
            submit={async (value) => {
              const agent = result(
                await api.client.POST("/v1/agents", {
                  body: createAgentSchema.parse(value),
                }),
              );
              window.location.hash = agentLink(agent.id);
            }}
          />
        </section>
      )}
      {!page.data ? (
        <Loading error={page.error} retry={page.reload} />
      ) : (
        <>
          {page.data.items.length ? (
            <div className="agent-grid">
              {page.data.items.map((agent) => (
                <a
                  className="agent-card"
                  href={agentLink(agent.id)}
                  key={agent.id}
                >
                  <IdentityMark id={agent.id} />
                  <span className="subtle-badge">
                    {agent.archived
                      ? t("agents.archived")
                      : agent.publishedRevision
                        ? `v${agent.publishedRevision.toLocaleString(locale)}`
                        : t("agents.draft")}
                  </span>
                  <h2>{agent.name}</h2>
                  <p>{agent.description || t("agents.noDescription")}</p>
                  <footer>
                    <span>
                      {agent.visibility === "public"
                        ? t("agents.public")
                        : t("agents.private")}
                    </span>
                    <span>{t("agents.open")} <Glyph name="external" size={14}/></span>
                  </footer>
                </a>
              ))}
            </div>
          ) : (
            <Empty>
              {discover
                ? t("agents.discoverEmpty")
                : t("agents.mineEmpty")}
            </Empty>
          )}
          {(cursor || page.data.nextCursor) && <Pager
            nextCursor={page.data.nextCursor}
            onNext={setCursor}
            onReset={() => setCursor(undefined)}
          />}
        </>
      )}
    </>
  );
}

export function AgentEditor({
  initial,
  submit,
}: {
  initial?: Agent;
  submit(value: {
    name: string;
    description: string;
    definition: AgentDefinition;
  }): Promise<unknown>;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [name, setName] = useState(initial?.name ?? ""),
    [description, setDescription] = useState(initial?.description ?? "");
  const definition = initial?.definition ?? defaultDefinition;
  const [instructions, setInstructions] = useState(definition.instructions),
    [inputSchema, setInputSchema] = useState(
      formatJson(definition.inputSchema),
    ),
    [outputSchema, setOutputSchema] = useState(
      formatJson(definition.outputSchema),
    );
  const [capabilities, setCapabilities] = useState(definition.capabilities),
    [referenceText, setReferenceText] = useState(
      formatJson(definition.resources),
    );
  const [subAgents, setSubAgents] = useState(definition.subAgents);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [toolQuery, setToolQuery] = useState('');
  const catalog = useRemote('agent-editor-tool-catalog', async signal => result(await api.client.GET('/v1/extensions', { signal })));
  const toolChoices = catalogToolChoices(catalog.data?.items ?? []);
  let references: ResourceReference[] = [],
    referenceError = false;
  try {
    references = agentDefinitionSchema.shape.resources.parse(
      parseJson(referenceText, t("agents.resourceReferences")),
    );
  } catch {
    referenceError = true;
  }
  const setReferences = (
    update: (values: ResourceReference[]) => ResourceReference[],
  ) => setReferenceText(formatJson(update(references)));
  const resources = useRemote("agent-editor-resources", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/resources", {
          signal,
          params: { query: { scope: "discover", cursor, limit: 100 } },
        }),
      ),
    ),
  );
  return (
    <Form
      label={initial ? t("agents.saveDraft") : t("agents.createAgent")}
      submit={async () => {
        const parsed = agentDefinitionSchema.parse({
          instructions, inputSchema: parseJson(inputSchema, t("agents.inputSchema")),
          ...(outputSchema.trim() ? { outputSchema: parseJson(outputSchema, t("agents.outputSchema")) } : {}),
          capabilities, ...(subAgents ? { subAgents } : {}), resources: parseJson(referenceText, t("agents.resourceReferences")),
        });
        if (selectedTools.length && !catalog.data) throw new Error(t("agents.catalogNotLoaded"));
        const chosen = await selectCatalogTools(api, toolChoices.filter(item => selectedTools.includes(item.key)));
        const merged = new Map(parsed.resources.map(reference => [reference.id, reference]));
        for (const reference of chosen) merged.set(reference.id, reference);
        await submit({
          name,
          description,
          definition: agentDefinitionSchema.parse({ ...parsed, capabilities: chosen.length ? [...new Set([...parsed.capabilities, 'tools'])] : parsed.capabilities, resources: [...merged.values()] }),
        });
      }}
    >
      <div className="form-grid">
        <Field
          label={t("agents.name")}
          hint={t("agents.nameHint")}
        >
          <Input
            required
            pattern={"[a-z0-9][a-z0-9_\\-]{0,63}"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t("agents.description")}>
          <Input
            maxLength={2048}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
      </div>
      <Field label={t("agents.instructions")}>
        <Textarea
          required
          rows={8}
          maxLength={64000}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </Field>
      <fieldset className="section-fieldset">
        <legend>{t("agents.resourcesTools")}</legend>
        <p className="muted">
          {t("agents.resourcesHint")}
        </p>
        <details open>
          <summary>{t("agents.selectedTools", { count: selectedTools.length.toLocaleString(locale) })}</summary>
          <p className="hint">{t("agents.catalogHint")}</p>
          <Field label={t("agents.searchTools")}><Input type="search" value={toolQuery} onChange={event => setToolQuery(event.target.value)} /></Field>
          {!catalog.data ? <Loading error={catalog.error} retry={catalog.reload} /> : !toolChoices.length ? <Empty>{t("agents.noTools")}</Empty> : toolChoices.filter(tool => `${tool.label} ${tool.spec.pluginId} ${tool.description ?? ''}`.toLowerCase().includes(toolQuery.trim().toLowerCase())).map(tool => <div className="resource-choice" key={tool.key}>
            <Check label={`${tool.label} · ${toolRiskLabel(tool.sideEffects, locale)}`} checked={selectedTools.includes(tool.key)}
              onChange={checked => setSelectedTools(values => checked ? [...values, tool.key] : values.filter(key => key !== tool.key))} />
            <small>{tool.spec.pluginId}</small><p className="hint">{tool.description}</p>
            {tool.tool?.presentation?.warning && <p className="notice">{tool.tool.presentation.warning}</p>}
            {tool.tool && <ToolParameterHelp tool={tool.tool} />}
          </div>)}
          <p className="notice">{t("agents.k8sWarning")}</p>
        </details>
        <h3>{t("agents.publishedResources")}</h3>
        {!resources.data ? (
          <Loading error={resources.error} retry={resources.reload} />
        ) : (
          resources.data
            .filter((resource) => resource.publishedRevision > 0)
            .map((resource) => {
              const reference = references.find(
                (item) => item.id === resource.id,
              );
              return (
                <div className="resource-choice" key={resource.id}>
                  <Check
                    label={`${resource.name} · ${resource.spec.kind} · v${resource.publishedRevision.toLocaleString(locale)}`}
                    disabled={referenceError}
                    checked={!!reference}
                    onChange={(checked) =>
                      setReferences((values) =>
                        checked
                          ? [
                              ...values,
                              {
                                id: resource.id,
                                revision: resource.publishedRevision,
                              },
                            ]
                          : values.filter((value) => value.id !== resource.id),
                      )
                    }
                  />
                  {reference && (
                    <Field label={t("agents.pinnedVersion", { name: resource.name })}>
                      <Input
                        type="number"
                        min={1}
                        value={reference.revision}
                        onChange={(e) =>
                          setReferences((values) =>
                            values.map((value) =>
                              value.id === resource.id
                                ? { ...value, revision: Number(e.target.value) }
                                : value,
                            ),
                          )
                        }
                      />
                    </Field>
                  )}
                </div>
              );
            })
        )}
        {references.some(
          (ref) => !resources.data?.some((resource) => resource.id === ref.id),
        ) && (
          <p className="notice">
            {t("agents.missingReferences")}
          </p>
        )}
        <details>
          <summary>{t("agents.advancedReferences")}</summary>
          <JsonField
            label={t("agents.referencesJson")}
            value={referenceText}
            onChange={setReferenceText}
          />
        </details>
        {referenceError && (
          <p className="notice error" role="alert">
            {t("agents.invalidReferences")}
          </p>
        )}
      </fieldset>
      <details>
        <summary>{t("agents.boundedSubagents")}</summary>
        <Check label={t("agents.allowSubagents")} checked={!!subAgents} onChange={enabled => setSubAgents(enabled ? { maxCalls: 4, maxConcurrent: 2 } : undefined)} />
        <p className="muted">{t("agents.subagentsHint")}</p>
        {subAgents && <div className="form-grid">
          <Field label={t("agents.maxCalls")}><Input type="number" min={1} max={8} required value={subAgents.maxCalls} onChange={e => setSubAgents({ ...subAgents, maxCalls: Number(e.target.value) })} /></Field>
          <Field label={t("agents.maxConcurrent")}><Input type="number" min={1} max={Math.min(4, subAgents.maxCalls)} required value={subAgents.maxConcurrent} onChange={e => setSubAgents({ ...subAgents, maxConcurrent: Number(e.target.value) })} /></Field>
        </div>}
      </details>
      <details>
        <summary>{t("agents.modelCapabilities")}</summary>
        <div className="form-grid">
          <JsonField
            label={t("agents.inputSchema")}
            value={inputSchema}
            onChange={setInputSchema}
          />
          <JsonField
            label={t("agents.optionalOutputSchema")}
            value={outputSchema}
            onChange={setOutputSchema}
            hint={t("agents.outputHint")}
          />
        </div>
        <div className="actions">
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
        </div>
      </details>
    </Form>
  );
}
export function AgentDetail({ id }: { id: string }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    page = useRemote(id, async (signal) =>
      result(
        await api.client.GET("/v1/agents/{id}", {
          signal,
          params: { path: { id } },
        }),
      ),
    );
  const [visibility, setVisibility] = useState<"private" | "public">("private"),
    [copyName, setCopyName] = useState(""),
    [tab, setTab] = useState("definition");
  if (!page.data) return <Loading error={page.error} retry={page.reload} />;
  const agent = page.data,
    can = (action: Agent["allowedActions"][number]) =>
      agent.allowedActions.includes(action);
  return (
    <>
      <a className="back-link" href="#/agents">
        ← Agent
      </a>
      <PageTitle
        title={agent.name}
        description={agent.description || t("agents.agentDetails")}
      >
        <span className="subtle-badge">
          {agent.archived
            ? t("agents.archived")
            : agent.publishedRevision
              ? t("agents.publishedVersion", { revision: agent.publishedRevision.toLocaleString(locale) })
              : t("agents.unpublishedDraft")}
        </span>
        {can("use") && !agent.archived && agent.publishedRevision > 0 && (
          <a
            className="button primary"
            href={`#/runs?agent=${encodeURIComponent(id)}`}
          >
            {t("agents.tryAgent")}
          </a>
        )}
      </PageTitle>
      <Tabs.Root value={tab} onValueChange={(value) => setTab(String(value))}>
        <Tabs.List className="tabs" aria-label={t("agents.agentManagement")}>
          <Tabs.Tab className="tab" value="definition">
            {t("agents.definition")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="instances">
            {t("agents.myInstances")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="versions">
            {t("agents.versionsSharing")}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="definition" className="tab-panel">
          <section className="card">
            {can("edit") ? (
              <AgentEditor
                key={agent.updatedAt}
                initial={agent}
                submit={async (value) => {
                  result(
                    await api.client.PATCH("/v1/agents/{id}", {
                      params: { path: { id } },
                      body: value,
                    }),
                  );
                  page.reload();
                }}
              />
            ) : (
              <>
                <h2>{t("agents.publishedInstructions")}</h2>
                <pre className="prose-pre">{agent.definition.instructions}</pre>
                <details>
                  <summary>{t("agents.inputOutputResources")}</summary>
                  <pre>{formatJson(agent.definition)}</pre>
                </details>
              </>
            )}
          </section>
        </Tabs.Panel>
        <Tabs.Panel value="instances" className="tab-panel">
          <AgentInstances agent={agent} />
        </Tabs.Panel>
        <Tabs.Panel value="versions" className="tab-panel">
          <div className="detail-grid">
            <section className="card">
              <h2>{t("agents.publish")}</h2>
              <p className="muted">
                {t("agents.publishHint")}
              </p>
              {can("publish") && !agent.archived && (
                <>
                  <Field label={t("agents.publishVisibility")}>
                    <Select
                      value={visibility}
                      onChange={(e) =>
                        setVisibility(e.target.value as typeof visibility)
                      }
                    >
                      <option value="private">{t("agents.private")}</option>
                      <option value="public">{t("agents.publicDiscovery")}</option>
                    </Select>
                  </Field>
                  <Action
                    onClick={async () => {
                      result(
                        await api.client.POST("/v1/agents/{id}/publish", {
                          params: { path: { id } },
                          body: { visibility },
                        }),
                      );
                      page.reload();
                    }}
                  >
                    {t("agents.publishVersion")}
                  </Action>
                </>
              )}
              {can("copy") && !agent.archived && (
                <Form
                  label={t("agents.copyToMine")}
                  submit={async () => {
                    const copy = result(
                      await api.client.POST("/v1/agents/{id}/copy", {
                        params: { path: { id } },
                        body: { name: copyName },
                      }),
                    );
                    window.location.hash = agentLink(copy.id);
                  }}
                >
                  <Field label={t("agents.copyName")}>
                    <Input
                      required
                      value={copyName}
                      onChange={(e) => setCopyName(e.target.value)}
                    />
                  </Field>
                </Form>
              )}
              {can("manage") && (
                <Confirm
                  title={agent.archived ? t("agents.restoreAgentQuestion") : t("agents.archiveAgentQuestion")}
                  description={
                    agent.archived
                      ? t("agents.restoreAgentHint")
                      : t("agents.archiveAgentHint")
                  }
                  onConfirm={async () => {
                    result(
                      await api.client.PATCH("/v1/agents/{id}", {
                        params: { path: { id } },
                        body: { archived: !agent.archived },
                      }),
                    );
                    page.reload();
                  }}
                >
                  {agent.archived ? t("agents.restoreAgent") : t("agents.archiveAgent")}
                </Confirm>
              )}
            </section>
            <AgentVersions id={id} />
          </div>
          {can("manage") && <AgentGrants id={id} />}
        </Tabs.Panel>
      </Tabs.Root>
    </>
  );
}

function AgentVersions({ id }: { id: string }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState<unknown>();
  const versions = useRemote(`${id}/${cursor}`, async (signal) =>
    result(
      await api.client.GET("/v1/agents/{id}/revisions", {
        signal,
        params: { path: { id }, query: { cursor } },
      }),
    ),
  );
  return (
    <section className="card">
      <h2>{t("agents.publicationHistory")}</h2>
      {!versions.data ? (
        <Loading error={versions.error} retry={versions.reload} />
      ) : (
        <>
          {versions.data.items.map((item) => (
            <div className="list-row" key={item.revision}>
              <span>
                v{item.revision.toLocaleString(locale)} · {new Date(item.createdAt).toLocaleString(locale)}
              </span>
              <Action
                onClick={async () =>
                  setSelected(
                    result(
                      await api.client.GET(
                        "/v1/agents/{id}/revisions/{revision}",
                        { params: { path: { id, revision: item.revision } } },
                      ),
                    ),
                  )
                }
              >
                {t("agents.viewDefinition")}
              </Action>
            </div>
          ))}
          {!versions.data.items.length && <Empty>{t("agents.notPublished")}</Empty>}
          <Pager
            nextCursor={versions.data.nextCursor}
            onNext={setCursor}
            onReset={() => setCursor(undefined)}
          />
        </>
      )}
      {selected !== undefined && <pre>{formatJson(selected)}</pre>}
    </section>
  );
}

function AgentGrants({ id }: { id: string }) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [username, setUsername] = useState(""),
    [actions, setActions] = useState<Agent["allowedActions"]>(["view", "use"]);
  const grants = useRemote(id, (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/agents/{id}/grants", {
          signal,
          params: { path: { id }, query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  return (
    <section className="card">
      <h2>{t("agents.targetedGrants")}</h2>
      <p className="muted">
        {t("agents.grantsHint")}
      </p>
      <Form
        label={t("agents.updateGrant")}
        submit={async () => {
          result(
            await api.client.PUT("/v1/agents/{id}/grants", {
              params: { path: { id } },
              body: grantSchema.parse({ username, actions }),
            }),
          );
          grants.reload();
        }}
      >
        <Field label={t("agents.username")}>
          <Input
            required
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </Field>
        <div className="actions">
          {(["view", "use", "copy", "edit", "publish", "manage"] as const).map(
            (action) => (
              <Check
                label={action}
                key={action}
                checked={actions.includes(action)}
                onChange={(checked) =>
                  setActions((values) =>
                    checked
                      ? [...values, action]
                      : values.filter((value) => value !== action),
                  )
                }
              />
            ),
          )}
        </div>
      </Form>
      {!grants.data ? (
        <Loading error={grants.error} retry={grants.reload} />
      ) : (
        grants.data.map((grant) => (
          <div className="list-row" key={grant.userId}>
            <span>
              {grant.username}
              <small>{grant.actions.join(" · ")}</small>
            </span>
            <Confirm
              title={t("agents.revokeQuestion")}
              description={t("agents.revokeHint")}
              onConfirm={async () => {
                result(
                  await api.client.PUT("/v1/agents/{id}/grants", {
                    params: { path: { id } },
                    body: { userId: grant.userId, actions: [] },
                  }),
                );
                grants.reload();
              }}
            >
              {t("agents.revoke")}
            </Confirm>
          </div>
        ))
      )}
    </section>
  );
}

function AgentInstances({ agent }: { agent: Agent }) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [archived, setArchived] = useState(false);
  const instances = useRemote(`${agent.id}/${archived}`, (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/instances", {
          signal,
          params: {
            query: {
              agentId: agent.id,
              includeArchived: archived ? "true" : "false",
              cursor,
              limit: 100,
            },
          },
        }),
      ),
    ),
  );
  return (
    <>
      <section className="card">
        <h2>{t("agents.newInstance")}</h2>
        {agent.publishedRevision > 0 &&
        agent.allowedActions.includes("use") &&
        !agent.archived ? (
          <InstanceEditor
            agentId={agent.id}
            latestRevision={agent.publishedRevision}
            onSaved={instances.reload}
          />
        ) : (
          <p>{t("agents.instancePermission")}</p>
        )}
      </section>
      <Check label={t("agents.showArchivedInstances")} checked={archived} onChange={setArchived} />
      {!instances.data ? (
        <Loading error={instances.error} retry={instances.reload} />
      ) : (
        <div className="stack">
          {instances.data.map((instance) => (
            <section
              className="card"
              key={`${instance.id}/${instance.revision}/${instance.connectionId}/${instance.isDefault}/${instance.archived}`}
            >
              <div className="page-title">
                <h2>
                  {instance.name}{" "}
                  {instance.isDefault && (
                    <span className="subtle-badge">{t("agents.default")}</span>
                  )}
                </h2>
                {!instance.archived && (
                  <a
                    className="button"
                    href={`#/runs?instance=${encodeURIComponent(instance.id)}`}
                  >
                    {t("agents.openSession")}
                  </a>
                )}
              </div>
              <InstanceEditor
                initial={instance}
                agentId={agent.id}
                latestRevision={agent.publishedRevision}
                onSaved={instances.reload}
              />
              <Confirm
                title={instance.archived ? t("agents.restoreInstanceQuestion") : t("agents.archiveInstanceQuestion")}
                description={t("agents.archiveInstanceHint")}
                onConfirm={async () => {
                  result(
                    await api.client.PATCH("/v1/instances/{id}", {
                      params: { path: { id: instance.id } },
                      body: { archived: !instance.archived },
                    }),
                  );
                  instances.reload();
                }}
              >
                {instance.archived ? t("agents.restoreInstance") : t("agents.archiveInstance")}
              </Confirm>
            </section>
          ))}
        </div>
      )}
    </>
  );
}

export function InstanceEditor({
  agentId,
  latestRevision,
  initial,
  onSaved,
}: {
  agentId: string;
  latestRevision?: number;
  initial?: Instance;
  onSaved(value?: Instance): void;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [name, setName] = useState(initial?.name ?? "default"),
    [connectionId, setConnectionId] = useState(initial?.connectionId ?? ""),
    [environmentId, setEnvironmentId] = useState(initial?.environmentId ?? ''),
    [revision, setRevision] = useState(
      initial?.revision ?? latestRevision ?? 1,
    ),
    [isDefault, setDefault] = useState(initial?.isDefault ?? true);
  const [bindings, setBindings] = useState(
      formatJson(initial?.resourceBindings ?? {}),
    ),
    [configurations, setConfigurations] = useState(
      formatJson(initial?.extensionConfigurations ?? {}),
    );
  const [notifyFailure, setNotifyFailure] = useState(!!initial?.failureNotification),
    [notificationResourceId, setNotificationResourceId] = useState(initial?.failureNotification?.resource.id ?? ''),
    [notificationRevision, setNotificationRevision] = useState(initial?.failureNotification?.resource.revision ?? 1),
    [notificationConnectionId, setNotificationConnectionId] = useState(initial?.failureNotification?.connectionId ?? '');
  const groups=useRemote("platform-models",async signal=>result(await api.client.GET("/v1/platform/models",{signal})));
  useEffect(()=>{
    if(initial)return;
    const preferred=groups.data?.find(g=>g.preferred&&g.ready);
    if(preferred)setConnectionId(current=>current||'group:'+preferred.ref);
  },[groups.data,initial]);
  const environments = useRemote('instance-environments', signal => collectPages(async cursor => result(await api.client.GET('/v1/environments', { signal, params: { query: { cursor, limit: 100 } } }))));
  const connections = useRemote("instance-connections", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/connections", {
          signal,
          params: { query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  return (
    <Form
      label={initial ? t("agents.saveInstance") : t("agents.createInstance")}
      submit={async () => {
        const values = {
          name,
          ...(connectionId.startsWith('group:')?{platformGroupRef:connectionId.slice(6)}:{connectionId}),
          environmentId: environmentId || null,
          revision,
          isDefault,
          resourceBindings: resourceBindingsSchema.parse(parseJson(bindings, t("agents.toolBindings"))),
          extensionConfigurations: extensionConfigurationsSchema.parse(parseJson(configurations, t("agents.extensionConfig"))),
          failureNotification: notifyFailure ? { resource: { id: notificationResourceId, revision: notificationRevision }, ...(notificationConnectionId ? { connectionId: notificationConnectionId } : {}) } : null,
        };
        const instance = initial
          ? result(
              await api.client.PATCH("/v1/instances/{id}", {
                params: { path: { id: initial.id } },
                body: values,
              }),
            )
          : result(
              await api.client.POST("/v1/instances", {
                body: { ...values, agentId },
              }),
            );
        onSaved(instance);
      }}
    >
      <div className="form-grid">
        <Field label={t("agents.instanceName")}>
          <Input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t("agents.modelConnection")}>
          <Select
            required
            value={connectionId}
            onChange={(e) => setConnectionId(e.target.value)}
          >
            <option value="">{t("agents.selectModel")}</option>
            {groups.data?.length ? <optgroup label={t("agents.platformGroups")}>{groups.data.map(group=>
              <option key={group.ref} value={'group:'+group.ref} disabled={!group.ready}>{group.id}{group.preferred ? t('agents.platformDefaultSuffix') : ''}{group.ready ? '' : t('agents.notReadySuffix')}</option>
            )}</optgroup>:null}
            {initial&&connections.data?.find(c=>c.id===initial.connectionId&&c.platformGroupRef)&&
              <option value={initial.connectionId}>{t("agents.keepPlatformGroup")}</option>}
            <optgroup label={t("agents.personalConnections")}>{connections.data?.filter(c=>!c.platformGroupRef).map((connection) => (
              <option
                key={connection.id}
                value={connection.id}
                disabled={!connection.enabled}
              >
                {connection.name} · {connection.model}
                {connection.enabled ? "" : t("agents.disabled")}
              </option>
            ))}
            </optgroup>
          </Select>
        </Field>
        {groups.error ? <p className="muted" role="status">{t("agents.platformUnavailable")}</p>:null}
        <Field label={t("agents.personalEnvironment")} hint={t("agents.environmentHint")}>
          <Select value={environmentId} onChange={e => setEnvironmentId(e.target.value)}><option value="">{t("agents.noEnvironment")}</option>{environments.data?.map(env => <option key={env.id} value={env.id} disabled={!env.enabled}>{env.name} · v{env.revision.toLocaleString(locale)}</option>)}{environmentId && !environments.data?.some(env => env.id === environmentId) && <option value={environmentId}>{t("agents.previousEnvironment")}</option>}</Select>
          {!environments.data && <Loading error={environments.error} retry={environments.reload} />}
        </Field>
        <Field label={t("agents.agentVersion")}>
          <Input
            type="number"
            min={1}
            max={latestRevision}
            value={revision}
            onChange={(e) => setRevision(Number(e.target.value))}
          />
        </Field>
        <Check
          label={t("agents.setDefault")}
          checked={isDefault}
          onChange={setDefault}
        />
      </div>
      {!connections.data && (
        <Loading error={connections.error} retry={connections.reload} />
      )}
      {connections.data?.length === 0 && (
        <p>
          <a href="#/connections">{t("agents.createConnection")}</a>
        </p>
      )}
      <InstanceBindings
        agentId={agentId}
        revision={revision}
        value={bindings}
        onChange={setBindings}
      />
      <details>
        <summary>{t("agents.failureNotification")}</summary>
        <Check label={t("agents.notifyFailure")} checked={notifyFailure} onChange={setNotifyFailure} />
        <p className="muted">{t("agents.notificationHint")}</p>
        {notifyFailure && <div className="form-grid">
          <Field label={t("agents.notificationResourceId")}><Input required value={notificationResourceId} onChange={event => setNotificationResourceId(event.target.value)} /></Field>
          <Field label={t("agents.notificationRevision")}><Input required type="number" min={1} value={notificationRevision} onChange={event => setNotificationRevision(Number(event.target.value))} /></Field>
          <Field label={t("agents.notificationConnectionId")}><Input value={notificationConnectionId} onChange={event => setNotificationConnectionId(event.target.value)} /></Field>
        </div>}
        <p className="hint">{t("agents.notificationSetup")}</p>
      </details>
      <details>
        <summary>{t("agents.bindingsConfiguration")}</summary>
        <p className="muted">
          {t("agents.configurationHint")}
        </p>
        <JsonField
          label={t("agents.toolBindings")}
          value={bindings}
          onChange={setBindings}
          hint={t("agents.bindingsExample")}
        />
        <JsonField
          label={t("agents.extensionConfig")}
          value={configurations}
          onChange={setConfigurations}
          hint={t("agents.configurationExample")}
        />
      </details>
    </Form>
  );
}

function InstanceBindings({
  agentId,
  revision,
  value,
  onChange,
}: {
  agentId: string;
  revision: number;
  value: string;
  onChange(value: string): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession();
  const catalog = useRemote('binding-extension-catalog', async signal => result(await api.client.GET('/v1/extensions', { signal })));
  const resources = useRemote(`${agentId}/${revision}`, async (signal) => {
    const agent = result(
      await api.client.GET("/v1/agents/{id}/revisions/{revision}", {
        signal,
        params: { path: { id: agentId, revision } },
      }),
    );
    return Promise.all(
      agent.definition.resources.map((reference) =>
        api.client
          .GET("/v1/resources/{id}/revisions/{revision}", {
            signal,
            params: {
              path: { id: reference.id, revision: reference.revision },
            },
          })
          .then(result),
      ),
    );
  });
  const connections = useRemote("binding-connections", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/tool-connections", {
          signal,
          params: { query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  let bindings: import("@ganyx/contracts").ResourceBindings | undefined;
  try {
    bindings = resourceBindingsSchema.parse(parseJson(value, t("agents.toolBindings")));
  } catch {
    /* The submit path reports the same schema error. */
  }
  if (!resources.data)
    return resources.error ? (
      <p className="muted">
        {t("agents.resourceReadError")}
      </p>
    ) : (
      <p className="muted" role="status">
        {t("agents.loadingResources")}
      </p>
    );
  const fields = resources.data.flatMap<{
    id: string;
    label: string;
    service?: string;
    origin?: string;
    kind?: string;
  }>((resource) => {
    const spec = resource.spec;
    if (spec.kind === "extension") {
      const requirement = catalog.data?.items.find(item => item.pluginId === spec.pluginId && item.version === spec.version)?.connectionRequirement;
      return requirement ? [{ id: resource.resourceId, label: resource.name, kind: requirement.kind }] : [];
    }
    if (spec.kind === "plugin")
      return Object.entries(spec.mcp ?? {})
        .filter(([, options]) => options.credentialRequired)
        .map(([service]) => ({
          id: resource.resourceId,
          label: `${resource.name} / ${service}`,
          service,
          origin: undefined,
        }));
    return spec.credentialRequired
      ? [
          {
            id: resource.resourceId,
            label: resource.name,
            service: undefined,
            origin: new URL(spec.baseURL).origin,
          },
        ]
      : [];
  });
  if (!fields.length) return null;
  return (
    <fieldset className="section-fieldset">
      <legend>{t("agents.bindCredentials")}</legend>
      <p className="muted">{t("agents.credentialsHint")}</p>
      {!connections.data && (
        <Loading error={connections.error} retry={connections.reload} />
      )}
      {!bindings && (
        <p className="notice error" role="alert">
          {t("agents.invalidBindings")}
        </p>
      )}
      {fields.map((field) => {
        const binding = bindings?.[field.id],
          selected = field.service
            ? typeof binding === "object"
              ? (binding[field.service] ?? "")
              : ""
            : typeof binding === "string"
              ? binding
              : "";
        const choices =
          connections.data?.filter(
            (connection) => (connection.kind ?? 'http') === (field.kind ?? 'http') && (!field.origin || connection.origin === field.origin),
          ) ?? [];
        return (
          <Field
            key={`${field.id}/${field.service}`}
            label={t("agents.credential", { name: field.label })}
          >
            <Select
              disabled={!bindings}
              value={selected}
              onChange={(event) => {
                if (!bindings) return;
                const next = { ...bindings },
                  choice = event.target.value;
                if (field.service) {
                  const previous = next[field.id],
                    services =
                      typeof previous === "object" ? { ...previous } : {};
                  if (choice) services[field.service] = choice;
                  else delete services[field.service];
                  if (Object.keys(services).length) next[field.id] = services;
                  else delete next[field.id];
                } else if (choice) next[field.id] = choice;
                else delete next[field.id];
                onChange(formatJson(next));
              }}
            >
              <option value="">{t("agents.selectToolConnection")}</option>
              {choices.map((connection) => (
                <option
                  key={connection.id}
                  value={connection.id}
                  disabled={!connection.enabled}
                >
                  {connection.name} · {connection.origin}
                  {connection.enabled ? "" : t("agents.disabledShort")}
                </option>
              ))}
              {selected &&
                !choices.some((connection) => connection.id === selected) && (
                  <option value={selected}>{t("agents.previousBinding", { id: selected })}</option>
                )}
            </Select>
          </Field>
        );
      })}
      <a href="#/connections">{t("agents.manageConnections")}</a>
    </fieldset>
  );
}
