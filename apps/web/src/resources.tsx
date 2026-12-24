import { useState, type InputHTMLAttributes } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  createResourceSchema,
  resourceSpecSchema,
  pluginSpecSchema,
  extensionSpecSchema,
  type Resource,
  type ResourceSpec,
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
  ErrorNotice,
  useAction,
} from "./ui";
import {
  createDraft,
  draftSpec,
  buildSpec,
  importPluginFiles,
} from "./resource-draft";
import { formatJson } from "./run-state";
import { useLanguage } from "./language";
import { parseResourceJson } from "./resource-draft";

const resourceLink = (id: string) => `#/resource/${encodeURIComponent(id)}`;
export function ResourcesPage() {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [scope, setScope] = useState<"mine" | "discover">("mine"),
    [cursor, setCursor] = useState<string>(),
    [creating, setCreating] = useState(false);
  const page = useRemote(`${scope}/${cursor}`, async (signal) =>
    result(
      await api.client.GET("/v1/resources", {
        signal,
        params: { query: { scope, cursor, limit: 24 } },
      }),
    ),
  );
  return (
    <>
      <PageTitle
        title={t("resources.title")}
        description={t("resources.description")}
      >
        <Button
          className="button primary"
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? t("resources.collapse") : t("resources.createResource")}
        </Button>
      </PageTitle>
      <div className="tabs">
        <Button
          className="tab"
          aria-pressed={scope === "mine"}
          onClick={() => {
            setScope("mine");
            setCursor(undefined);
          }}
        >
          {t("resources.mine")}
        </Button>
        <Button
          className="tab"
          aria-pressed={scope === "discover"}
          onClick={() => {
            setScope("discover");
            setCursor(undefined);
          }}
        >
          {t("resources.discover")}
        </Button>
      </div>
      {creating && (
        <section className="card">
          <ResourceEditor
            submit={async (value) => {
              const resource = result(
                await api.client.POST("/v1/resources", {
                  body: createResourceSchema.parse(value),
                }),
              );
              window.location.hash = resourceLink(resource.id);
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
              {page.data.items.map((resource) => (
                <a
                  href={resourceLink(resource.id)}
                  className="agent-card"
                  key={resource.id}
                >
                  <span className="subtle-badge">{resource.spec.kind}</span>
                  <h2>{resource.name}</h2>
                  <p>{resource.description || t("resources.noDescription")}</p>
                  <footer>
                    <span>
                      {resource.enabled
                        ? resource.publishedRevision
                          ? `v${resource.publishedRevision}`
                          : t("resources.draft")
                        : t("resources.disabled")}
                    </span>
                    <span>{resource.canManage ? t("resources.manage") : t("resources.view")}</span>
                  </footer>
                </a>
              ))}
            </div>
          ) : (
            <Empty>
              {t("resources.empty")}
            </Empty>
          )}
          <Pager
            nextCursor={page.data.nextCursor}
            onNext={setCursor}
            onReset={() => setCursor(undefined)}
          />
        </>
      )}
    </>
  );
}

function ResourceEditor({
  initial,
  submit,
}: {
  initial?: Resource;
  submit(value: {
    name: string;
    description: string;
    spec: ResourceSpec;
  }): Promise<unknown>;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [name, setName] = useState(initial?.name ?? ""),
    [description, setDescription] = useState(initial?.description ?? "");
  const [draft, setDraft] = useState(() =>
      createDraft(initial?.spec.kind ?? "http", initial?.spec),
    ),
    [advanced, setAdvanced] = useState(false),
    [raw, setRaw] = useState("");
  const [inspection, setInspection] =
      useState<Awaited<ReturnType<typeof inspect>>>(),
    importer = useAction();
  const catalog = useRemote("extension-catalog", async (signal) =>
    result(await api.client.GET("/v1/extensions", { signal })),
  );
  const inspect = async (files: Record<string, string>) =>
    result(await api.client.POST("/v1/plugins/inspect", { body: { files } }));
  const field = <K extends keyof typeof draft>(
    key: K,
    value: (typeof draft)[K],
  ) => setDraft((current) => ({ ...current, [key]: value }));
  const selectedExtension = catalog.data?.items.find(
    (item) =>
      item.pluginId === draft.pluginId && item.version === draft.version,
  );
  let selectedIds: string[] | undefined,
    selectedContributions:
      import("@ganyx/contracts").ExtensionSpec["contributions"] | undefined;
  try {
    selectedIds = pluginSpecSchema.shape.selection.element
      .array()
      .max(128)
      .parse(parseResourceJson(draft.selection, t("resources.selection"), locale));
  } catch {
    /* Invalid advanced JSON remains visible and blocks saving. */
  }
  try {
    selectedContributions = extensionSpecSchema.shape.contributions.parse(
      parseResourceJson(draft.contributions, t("resources.contributionSelection"), locale),
    );
  } catch {
    /* The same contract is checked on submit. */
  }
  return (
    <Form
      label={initial ? t("resources.saveDraft") : t("resources.create")}
      submit={() =>
        submit({
          name,
          description,
          spec: advanced
            ? resourceSpecSchema.parse(parseResourceJson(raw, t("resources.resourceConfig"), locale))
            : buildSpec(draft, locale),
        })
      }
    >
      <div className="form-grid">
        <Field label={t("resources.name")}>
          <Input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t("resources.resourceDescription")}>
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={2048}
          />
        </Field>
      </div>
      <Field label={t("resources.kind")}>
        <Select
          value={draft.kind}
          disabled={advanced}
          onChange={(e) => {
            setDraft(createDraft(e.target.value as ResourceSpec["kind"]));
            setInspection(undefined);
          }}
        >
          <option value="http">{t("resources.http")}</option>
          <option value="openapi">{t("resources.openapi")}</option>
          <option value="mcp">{t("resources.mcp")}</option>
          <option value="plugin">{t("resources.plugin")}</option>
          <option value="extension">{t("resources.extension")}</option>
        </Select>
      </Field>
      <p className="hint">
        {t("resources.kindHint")}
      </p>
      <Action
        onClick={async () => {
          if (advanced) {
            const spec = resourceSpecSchema.parse(parseResourceJson(raw, t("resources.resourceConfig"), locale));
            setDraft(createDraft(spec.kind, spec));
          } else setRaw(formatJson(draftSpec(draft, locale)));
          setAdvanced(!advanced);
        }}
      >
        {advanced ? t("resources.guided") : t("resources.advanced")}
      </Action>
      {advanced ? (
        <JsonField
          label={t("resources.fullConfig")}
          value={raw}
          onChange={setRaw}
          rows={20}
          hint={t("resources.fullConfigHint")}
        />
      ) : (
        <>
          {draft.kind !== "extension" && (
            <Field
              label={
                draft.kind === "plugin" ? t("resources.pluginName") : t("resources.toolPrefix")
              }
            >
              <Input
                required
                value={draft.toolName}
                onChange={(e) => field("toolName", e.target.value)}
              />
            </Field>
          )}
          {["http", "openapi", "mcp"].includes(draft.kind) && (
            <>
              <Field label={t("resources.serviceUrl")}>
                <Input
                  type="url"
                  required
                  value={draft.baseURL}
                  onChange={(e) => field("baseURL", e.target.value)}
                  placeholder="https://service.example/api"
                />
              </Field>
              <Check
                label={t("resources.credential")}
                checked={draft.credentialRequired}
                onChange={(v) => field("credentialRequired", v)}
              />
            </>
          )}
          {draft.kind === "http" && (
            <>
              <div className="form-grid">
                <Field label={t("resources.path")}>
                  <Input
                    required
                    value={draft.path}
                    onChange={(e) => field("path", e.target.value)}
                  />
                </Field>
                <Field label={t("resources.method")}>
                  <Select
                    value={draft.method}
                    onChange={(e) => {
                      const method = e.target.value;
                      setDraft((d) => ({
                        ...d,
                        method,
                        base: {
                          ...d.base,
                          sideEffects:
                            method === "GET"
                              ? "read"
                              : method === "DELETE"
                                ? "destructive"
                                : "write",
                        },
                      }));
                    }}
                  >
                    {["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => (
                      <option key={method}>{method}</option>
                    ))}
                  </Select>
                </Field>
              </div>
              <JsonField
                label={t("resources.inputSchema")}
                value={draft.input}
                onChange={(v) => field("input", v)}
              />
              <details>
                <summary>{t("resources.outputValidation")}</summary>
                <JsonField
                  label={t("resources.outputSchema")}
                  value={draft.output}
                  onChange={(v) => field("output", v)}
                />
              </details>
            </>
          )}
          {draft.kind === "openapi" && (
            <>
              <JsonField
                label={t("resources.openapiDocument")}
                value={draft.document}
                onChange={(v) => field("document", v)}
                rows={10}
              />
              <JsonField
                label={t("resources.operations")}
                value={draft.operations}
                onChange={(v) => field("operations", v)}
                hint={t("resources.operationsHint")}
              />
            </>
          )}
          {draft.kind === "mcp" && (
            <>
              <Field label={t("resources.transport")}>
                <Select
                  value={draft.transport}
                  onChange={(e) => field("transport", e.target.value)}
                >
                  <option value="http">Streamable HTTP</option>
                  <option value="sse">{t("resources.legacySse")}</option>
                </Select>
              </Field>
              <JsonField
                label={t("resources.remoteTools")}
                value={draft.tools}
                onChange={(v) => field("tools", v)}
                hint={t("resources.toolsHint")}
              />
            </>
          )}
          {draft.kind === "plugin" && (
            <>
              <p className="notice">
                {t("resources.pluginNotice")}
              </p>
              <Field label={t("resources.importDirectory")}>
                <Input
                  type="file"
                  multiple
                  {...({
                    webkitdirectory: "",
                  } as InputHTMLAttributes<HTMLInputElement>)}
                  disabled={importer.pending}
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    void importer.run(async () => {
                      const mapping = await importPluginFiles(files, locale),
                        inspection = await inspect(mapping);
                      setDraft((d) => ({
                        ...d,
                        files: formatJson(mapping),
                        toolName: inspection.name,
                        selection: formatJson(
                          inspection.resources
                            .filter(
                              (item) =>
                                item.selectable &&
                                !item.requiresTrust &&
                                ["skill", "command"].includes(item.kind),
                            )
                            .map((item) => item.id),
                        ),
                        role: "",
                        mcp: "",
                      }));
                      setInspection(inspection);
                    });
                  }}
                />
              </Field>
              <ErrorNotice error={importer.error} />
              <details>
                <summary>{t("resources.fileMapping")}</summary>
                <JsonField
                  label={t("resources.fileJson")}
                  value={draft.files}
                  onChange={(v) => {
                    field("files", v);
                    setInspection(undefined);
                  }}
                  rows={8}
                />
              </details>
              <Action
                onClick={async () => {
                  const inspection = await inspect(
                    parseResourceJson(draft.files, t("resources.pluginFiles"), locale) as Record<
                      string,
                      string
                    >,
                  );
                  setInspection(inspection);
                }}
              >
                {t("resources.inspect")}
              </Action>
              {inspection && (
                <div className="notice">
                  <p>
                    {inspection.name} · {inspection.format} ·{" "}
                    {inspection.version || t("resources.noVersion")}
                  </p>
                  {inspection.resources.map((item) => (
                    <div key={item.id}>
                      <Check
                        label={`${item.id} · ${item.kind}${item.requiresTrust ? ` · ${t("resources.trustRequired")}` : ""}${!item.selectable ? ` · ${t("resources.unsupported")}` : ""}`}
                        disabled={!item.selectable || !selectedIds}
                        checked={selectedIds?.includes(item.id) ?? false}
                        onChange={(checked) => {
                          if (selectedIds)
                            field(
                              "selection",
                              formatJson(
                                checked
                                  ? [...selectedIds, item.id]
                                  : selectedIds.filter((id) => id !== item.id),
                              ),
                            );
                        }}
                      />
                    </div>
                  ))}
                  {inspection.diagnostics.map((item, i) => (
                    <p key={i}>
                      {item.path}：{item.message}
                    </p>
                  ))}
                </div>
              )}
              <JsonField
                label={t("resources.selectIds")}
                value={draft.selection}
                onChange={(v) => field("selection", v)}
                hint={t("resources.selectIdsHint")}
              />
              <Field label={t("resources.role")}>
                <Input
                  value={draft.role}
                  onChange={(e) => field("role", e.target.value)}
                />
              </Field>
              <details>
                <summary>{t("resources.multiMcp")}</summary>
                <JsonField
                  label={t("resources.mcpSelection")}
                  value={draft.mcp}
                  onChange={(v) => field("mcp", v)}
                  hint={t("resources.mcpHint")}
                />
              </details>
            </>
          )}
          {draft.kind === "extension" && (
            <>
              <p className="notice">
                {t("resources.extensionNotice")}
              </p>
              {!catalog.data ? (
                <Loading error={catalog.error} retry={catalog.reload} />
              ) : (
                <Field label={t("resources.installed")}>
                  <Select
                    required
                    value={
                      selectedExtension
                        ? `${draft.pluginId}@${draft.version}`
                        : ""
                    }
                    onChange={(e) => {
                      const extension = catalog.data?.items.find(
                        (item) =>
                          `${item.pluginId}@${item.version}` === e.target.value,
                      );
                      if (extension)
                        setDraft((d) => ({
                          ...d,
                          pluginId: extension.pluginId,
                          version: extension.version,
                          contributions: formatJson(
                            extension.contributions.map((item) => ({
                              use: item.use,
                              options: item.defaultOptions ?? {},
                            })),
                          ),
                        }));
                    }}
                  >
                    <option value="">{t("resources.chooseExtension")}</option>
                    {catalog.data.items.map((item) => (
                      <option
                        key={`${item.pluginId}@${item.version}`}
                        value={`${item.pluginId}@${item.version}`}
                      >
                        {item.name} · {item.pluginId}@{item.version}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              {selectedExtension?.contributions.map((item) => (
                <div key={item.use}>
                  <Check
                    label={`${item.use} · ${item.type}`}
                    disabled={!selectedContributions}
                    checked={
                      selectedContributions?.some(
                        (value) => value.use === item.use,
                      ) ?? false
                    }
                    onChange={(checked) => {
                      if (selectedContributions)
                        field(
                          "contributions",
                          formatJson(
                            checked
                              ? [
                                  ...selectedContributions,
                                  {
                                    use: item.use,
                                    options: item.defaultOptions ?? {},
                                  },
                                ]
                              : selectedContributions.filter(
                                  (value) => value.use !== item.use,
                                ),
                          ),
                        );
                    }}
                  />
                  {item.description}
                  <details>
                    <summary>{t("resources.optionsSchema")}</summary>
                    <pre>{formatJson(item.schema ?? {})}</pre>
                  </details>
                </div>
              ))}
              <JsonField
                label={t("resources.contributions")}
                value={draft.contributions}
                onChange={(v) => field("contributions", v)}
              />
              <JsonField
                label={t("resources.sharedConfig")}
                value={draft.configuration}
                onChange={(v) => field("configuration", v)}
                hint={t("resources.sharedConfigHint")}
              />
            </>
          )}
        </>
      )}
    </Form>
  );
}

export function ResourceDetail({ id }: { id: string }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    page = useRemote(id, async (signal) =>
      result(
        await api.client.GET("/v1/resources/{id}", {
          signal,
          params: { path: { id } },
        }),
      ),
    );
  const [visibility, setVisibility] = useState<"private" | "public">("private"),
    [validation, setValidation] = useState<string[]>(),
    [tab, setTab] = useState("definition");
  if (!page.data) return <Loading error={page.error} retry={page.reload} />;
  const resource = page.data;
  return (
    <>
      <a className="back-link" href="#/resources">
        ← {t("resources.title")}
      </a>
      <PageTitle title={resource.name} description={resource.description}>
        <span className="subtle-badge">
          {resource.spec.kind} · {resource.enabled ? t("resources.enabled") : t("resources.disable")}
        </span>
      </PageTitle>
      <Tabs.Root value={tab} onValueChange={(value) => setTab(String(value))}>
        <Tabs.List className="tabs" aria-label={t("resources.management")}>
          <Tabs.Tab className="tab" value="definition">
            {t("resources.definition")}
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="versions">
            {t("resources.versionsGrants")}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="definition" className="tab-panel">
          <section className="card">
            {resource.canManage ? (
              <ResourceEditor
                key={resource.updatedAt}
                initial={resource}
                submit={async (value) => {
                  result(
                    await api.client.PATCH("/v1/resources/{id}", {
                      params: { path: { id } },
                      body: value,
                    }),
                  );
                  setValidation(undefined);
                  page.reload();
                }}
              />
            ) : (
              <pre>{formatJson(resource.spec)}</pre>
            )}
          </section>
        </Tabs.Panel>
        <Tabs.Panel value="versions" className="tab-panel">
          {resource.canManage && (
            <section className="card">
              <h2>{t("resources.validatePublish")}</h2>
              <p className="muted">
                {t("resources.publishHint")}
              </p>
              <div className="actions">
                <Action
                  onClick={async () => {
                    const validated = result(
                      await api.client.POST("/v1/resources/{id}/validate", {
                        params: { path: { id } },
                      }),
                    );
                    setValidation(validated.tools);
                  }}
                >
                  {t("resources.validateDraft")}
                </Action>
                <Field label={t("resources.visibility")}>
                  <Select
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(e.target.value as typeof visibility)
                    }
                  >
                    <option value="private">{t("resources.private")}</option>
                    <option value="public">{t("resources.public")}</option>
                  </Select>
                </Field>
                <Action
                  onClick={async () => {
                    result(
                      await api.client.POST("/v1/resources/{id}/publish", {
                        params: { path: { id } },
                        body: { visibility },
                      }),
                    );
                    page.reload();
                  }}
                >
                  {t("resources.publish")}
                </Action>
              </div>
              {validation && <p role="status">{t("resources.validation", { tools: validation.join(locale === "zh-CN" ? "、" : ", ") || t("resources.runtimeTools") })}</p>}
              <Confirm
                title={resource.enabled ? t("resources.disableQuestion") : t("resources.restoreQuestion")}
                description={t("resources.disableHint")}
                onConfirm={async () => {
                  result(
                    await api.client.PATCH("/v1/resources/{id}", {
                      params: { path: { id } },
                      body: { enabled: !resource.enabled },
                    }),
                  );
                  page.reload();
                }}
              >
                {resource.enabled ? t("resources.disableResource") : t("resources.restoreResource")}
              </Confirm>
            </section>
          )}
          <ResourceVersions
            id={id}
            canManage={resource.canManage}
            onChanged={page.reload}
          />
          {resource.canManage && <ResourceGrants id={id} />}
        </Tabs.Panel>
      </Tabs.Root>
    </>
  );
}
function ResourceVersions({
  id,
  canManage,
  onChanged,
}: {
  id: string;
  canManage: boolean;
  onChanged(): void;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState<unknown>();
  const page = useRemote(`${id}/${cursor}`, async (signal) =>
    result(
      await api.client.GET("/v1/resources/{id}/revisions", {
        signal,
        params: { path: { id }, query: { cursor } },
      }),
    ),
  );
  return (
    <section className="card">
      <h2>{t("resources.versions")}</h2>
      {!page.data ? (
        <Loading error={page.error} retry={page.reload} />
      ) : (
        <>
          {page.data.items.map((item) => (
            <div className="list-row" key={item.revision}>
              <span>
                v{new Intl.NumberFormat(locale, { useGrouping: false }).format(item.revision)}
                {item.revoked && ` · ${t("resources.revoked")}`}
                <small>{new Date(item.createdAt).toLocaleString(locale)}</small>
              </span>
              <div className="actions">
                <Action
                  onClick={async () =>
                    setSelected(
                      result(
                        await api.client.GET(
                          "/v1/resources/{id}/revisions/{revision}",
                          { params: { path: { id, revision: item.revision } } },
                        ),
                      ),
                    )
                  }
                >
                  {t("resources.viewVersion")}
                </Action>
                {canManage && !item.revoked && (
                  <>
                    <Confirm
                      title={t("resources.rollbackTitle", { revision: item.revision })}
                      description={t("resources.rollbackHint")}
                      onConfirm={async () => {
                        result(
                          await api.client.POST("/v1/resources/{id}/rollback", {
                            params: { path: { id } },
                            body: { revision: item.revision },
                          }),
                        );
                        page.reload();
                        onChanged();
                      }}
                    >
                      {t("resources.rollback")}
                    </Confirm>
                    <Confirm
                      title={t("resources.revokeTitle", { revision: item.revision })}
                      description={t("resources.revokeHint")}
                      onConfirm={async () => {
                        result(
                          await api.client.POST(
                            "/v1/resources/{id}/revisions/{revision}/revoke",
                            {
                              params: { path: { id, revision: item.revision } },
                            },
                          ),
                        );
                        page.reload();
                      }}
                    >
                      {t("resources.revokeVersion")}
                    </Confirm>
                  </>
                )}
              </div>
            </div>
          ))}
          {!page.data.items.length && <Empty>{t("resources.noVersions")}</Empty>}
          <Pager
            nextCursor={page.data.nextCursor}
            onNext={setCursor}
            onReset={() => setCursor(undefined)}
          />
        </>
      )}
      {selected !== undefined && <pre>{formatJson(selected)}</pre>}
    </section>
  );
}
function ResourceGrants({ id }: { id: string }) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [userId, setUserId] = useState("");
  const grants = useRemote(id, (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/resources/{id}/grants", {
          signal,
          params: { path: { id }, query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  return (
    <section className="card">
      <h2>{t("resources.grants")}</h2>
      <Form
        label={t("resources.grant")}
        submit={async () => {
          result(
            await api.client.PUT("/v1/resources/{id}/grants", {
              params: { path: { id } },
              body: { userId, allowed: true },
            }),
          );
          grants.reload();
        }}
      >
        <Field
          label={t("resources.userId")}
          hint={t("resources.userIdHint")}
        >
          <Input
            required
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
          />
        </Field>
      </Form>
      {!grants.data ? (
        <Loading error={grants.error} retry={grants.reload} />
      ) : (
        grants.data.map((grant) => (
          <div className="list-row" key={grant.userId}>
            <span>{grant.username}</span>
            <Confirm
              title={t("resources.revokeGrantQuestion")}
              description={t("resources.revokeGrantHint")}
              onConfirm={async () => {
                result(
                  await api.client.PUT("/v1/resources/{id}/grants", {
                    params: { path: { id } },
                    body: { userId: grant.userId, allowed: false },
                  }),
                );
                grants.reload();
              }}
            >
              {t("resources.revokeGrant")}
            </Confirm>
          </div>
        ))
      )}
    </section>
  );
}
