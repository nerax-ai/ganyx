import { Glyph, IdentityMark } from "./glyph";
import { useState } from "react";
import { applicationInputSchema, type Application } from "@ganyx/contracts";
import { collectPages, result } from "./api";
import { useLanguage } from "./language";
import { useSession } from "./session";
import {
  Button,
  Check,
  Empty,
  Field,
  Form,
  Input,
  Loading,
  PageTitle,
  Pager,
  Textarea,
  useRemote,
} from "./ui";
import { ApplicationAccess } from "./connections";
import { RunsPage } from "./runs";

export default function ApplicationsPage({
  id,
  query,
}: {
  id?: string;
  query: URLSearchParams;
}) {
  if (!id) return <Directory />;
  return <ApplicationDetail id={id} query={query} />;
}

function Directory() {
  const { t, locale } = useLanguage();
  const { api } = useSession();
  const [cursor, setCursor] = useState<string>(),
    [creating, setCreating] = useState(false);
  const apps = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/applications", {
        signal,
        params: { query: { cursor, limit: 20 } },
      }),
    ),
  );
  return (
    <>
      <PageTitle
        title={t("admin.applicationsTitle")}
        description={t("admin.applicationsDescription")}
      >
        <Button
          className="button primary"
          onClick={() => setCreating(!creating)}
        >
          <Glyph name={creating ? "close" : "plus"} size={16} />
          {creating ? t("admin.collapse") : t("admin.newApplication")}
        </Button>
      </PageTitle>
      {creating && (
        <Configuration
          onSaved={(app) => {
            window.location.hash = `#/applications/${app.id}?tab=keys`;
          }}
        />
      )}
      {!apps.data ? (
        <Loading error={apps.error} retry={apps.reload} />
      ) : (
        <>
          {!apps.data.items.length && !creating && (
            <Empty>{t("admin.applicationsEmpty")}</Empty>
          )}
          <div className="agent-grid">
            {apps.data.items.map((app) => (
              <article key={app.id} className="card application-tile">
                <IdentityMark id={app.id} app />
                <h2>
                  <a href={`#/applications/${app.id}`}>{app.name}</a>
                  {!app.enabled&&<span className="subtle-badge">{t("admin.disabled")}</span>}
                </h2>
                <p>{app.description || t("admin.noDescription")}</p>
                <p className="hint">
                  {t("admin.instanceCreated", { count: app.instanceIds.length.toLocaleString(locale), date: new Date(app.createdAt).toLocaleDateString(locale) })}
                </p>
                <div className="actions">
                  <a className="button" href={`#/applications/${app.id}`}>
                    {t("admin.viewSessions")}
                  </a>
                  <a
                    className="text-link"
                    href={`#/applications/${app.id}?tab=pending`}
                  >
                    {t("admin.pending")}
                  </a>
                </div>
              </article>
            ))}
          </div>
          {(cursor || apps.data.nextCursor) && (
            <Pager
              nextCursor={apps.data.nextCursor}
              onNext={setCursor}
              onReset={() => setCursor(undefined)}
            />
          )}
        </>
      )}
    </>
  );
}

function ApplicationDetail({
  id,
  query,
}: {
  id: string;
  query: URLSearchParams;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    tab = query.get("tab") || "sessions";
  const item = useRemote(id, async (signal) =>
    result(
      await api.client.GET("/v1/applications/{id}", {
        signal,
        params: { path: { id } },
      }),
    ),
  );
  const app = item.data;
  if (!app) return <Loading error={item.error} retry={item.reload} />;
  return (
    <>
      <div className="app-banner">
        <IdentityMark id={app.id} app />
        <PageTitle
          title={app.name}
          description={
            app.description ||
            t("admin.ownerReview")
          }
        >
          <a className="text-link" href="#/applications">
            {t("admin.allApplications")}
          </a>
        </PageTitle>
      </div>
      {!app.enabled&&<p className="notice" role="status">{t("admin.applicationDisabled")}</p>}
      <nav className="application-tabs" aria-label={t("admin.applicationManagement")}>
        {(
          [
            ["sessions", "runs", t("admin.applicationSessions")],
            ["pending", "review", t("admin.pending")],
            ["archived", "archive", t("admin.archived")],
            ["keys", "key", t("admin.accessKeys")],
            ["settings", "settings", t("admin.applicationSettings")],
          ] as const
        ).map(([value, icon, label]) => (
          <a
            key={value}
            aria-current={tab === value ? "page" : undefined}
            href={`#/applications/${id}?tab=${value}`}
          >
            <Glyph name={icon} size={16} />
            {label}
          </a>
        ))}
      </nav>
      {tab === "settings" ? (
        <Configuration
          app={app}
          onSaved={() => {
            item.reload();
            window.location.hash = `#/applications/${id}`;
          }}
        />
      ) : tab === "keys" ? (
        <Bindings app={app} />
      ) : (
        <RunsPage key={tab} query={query} application={app} />
      )}
    </>
  );
}

function useInstances() {
  const { api } = useSession();
  return useRemote("instances", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/instances", {
          signal,
          params: { query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
}
function Bindings({ app }: { app: Application }) {
  const { t, locale } = useLanguage();
  const all = useInstances();
  if (!all.data) return <Loading error={all.error} retry={all.reload} />;
  const instances = all.data.filter((i) => app.instanceIds.includes(i.id));
  return (
    <>
      <details className="card">
        <summary>{t("admin.boundInstances", { count: instances.length.toLocaleString(locale) })}</summary>
        {instances.map((i) => (
          <p key={i.id}>
            {i.name} · <code>{i.id}</code>
          </p>
        ))}
      </details>
      {app.enabled&&<ApplicationAccess applicationId={app.id} instances={instances} />}
    </>
  );
}

function Configuration({
  app,
  onSaved,
}: {
  app?: Application;
  onSaved(app: Application): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    instances = useInstances();
  const [name, setName] = useState(app?.name ?? ""),
    [description, setDescription] = useState(app?.description ?? ""),
    [ids, setIds] = useState(app?.instanceIds ?? []),
    [confirmed, setConfirmed] = useState(false);
  const changed =
    app &&
    (ids.length !== app.instanceIds.length ||
      ids.some((id) => !app.instanceIds.includes(id)));
  const options = new Map(instances.data?.map((i) => [i.id, i.name]));
  for (const id of app?.instanceIds ?? [])
    if (!options.has(id)) options.set(id, t("admin.unavailableUnbind"));
  return (
    <section className="card">
      <Form
        label={app ? t("admin.saveApplication") : t("admin.createApplication")}
        submitDisabled={!ids.length || (!!changed && !confirmed)}
        submit={async () => {
          const body = applicationInputSchema.parse({
            name,
            description,
            instanceIds: ids,
          });
          onSaved(
            app
              ? result(
                  await api.client.PUT("/v1/applications/{id}", {
                    params: { path: { id: app.id } },
                    body,
                  }),
                )
              : result(await api.client.POST("/v1/applications", { body })),
          );
        }}
      >
        <Field label={t("admin.applicationName")}>
          <Input
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t("admin.applicationDescription")}>
          <Textarea
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <fieldset className="section-fieldset">
          <legend>{t("admin.bindInstances")}</legend>
          <p className="hint">
            {t("admin.bindingWarning")}
          </p>
          {!instances.data ? (
            <Loading error={instances.error} retry={instances.reload} />
          ) : !options.size ? (
            <a className="text-link" href="#/agents">
              {t("admin.configureInstance")}
            </a>
          ) : (
            [...options].map(([id, label]) => (
              <Check
                key={id}
                label={`${label} · ${id}`}
                checked={ids.includes(id)}
                onChange={(checked) => {
                  setConfirmed(false);
                  setIds(checked ? [...ids, id] : ids.filter((i) => i !== id));
                }}
              />
            ))
          )}
        </fieldset>
        {changed && (
          <Check
            checked={confirmed}
            onChange={setConfirmed}
            label={t("admin.confirmBinding")}
          />
        )}
      </Form>
    </section>
  );
}
