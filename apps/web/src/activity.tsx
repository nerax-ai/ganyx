import { useEffect, useState } from "react";
import type {
  Application,
  Instance,
  SessionActivity,
  Session,
} from "@ganyx/contracts";
import { result } from "./api";
import { useSession } from "./session";
import { useLanguage } from "./language";
import type { Locale } from "./i18n";
import {
  Action,
  Button,
  Confirm,
  Empty,
  Field,
  Input,
  Loading,
  Pager,
  Select,
  useRemote,
} from "./ui";
import { Glyph, IdentityMark } from "./glyph";
import { activeRun } from "./run-state";

export function sessionLink(
  instance: string,
  session: string,
  app?: string,
  tab = "sessions",
) {
  return app
    ? `#/applications/${app}?${new URLSearchParams({ tab, session })}`
    : `#/runs?${new URLSearchParams({ instance, session })}`;
}
const groups = {
  pending: "activity.pending",
  running: "activity.running",
  failed: "activity.failed",
  completed: "activity.completed",
};
type Group = keyof typeof groups;
function group(row: SessionActivity): Group {
  return row.pending
    ? "pending"
    : activeRun(row.status)
      ? "running"
      : row.status === "failed" || row.status === "interrupted"
        ? "failed"
        : "completed";
}

function shortTime(time: number, locale: Locale) {
  const d = new Date(time);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : d.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
}

export function ActivityList({
  application,
  query,
  instances,
  version,
  children,
}: {
  application?: Application;
  query: URLSearchParams;
  instances: Instance[];
  version: number;
  children?: React.ReactNode;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    tab = query.get("tab") || "sessions",
    current = query.get("session"),
    archived = tab === "archived";
  const [cursor, setCursor] = useState<string>(),
    [state, setState] = useState<Group | "">(
      tab === "pending" ? "pending" : "",
    ),
    [instance, setInstance] = useState(""),
    [term, setTerm] = useState(""),
    [q, setQ] = useState("");
  const instanceId = application
    ? instance || undefined
    : query.has("all")
      ? undefined
      : query.get("instance") || undefined;
  const params = {
    instanceId,
    agentId: application ? undefined : query.get("agent") || undefined,
    applicationId: application?.id,
    cursor,
    limit: 20,
    q: q || undefined,
    state: state || undefined,
    archived: archived ? ("true" as const) : ("false" as const),
  };
  const sessions = useRemote(
    JSON.stringify(params),
    async (signal) =>
      result(
        await api.client.GET("/v1/activity", {
          signal,
          params: { query: params },
        }),
      ),
    true,
  );
  const { data, reload } = sessions;
  useEffect(() => {
    if (version) reload();
  }, [version]);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) reload();
    };
    const timer = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return (
    <aside className="session-list" aria-label={t("conversation.sessionList")}>
      <div className="inbox-head">
        {children}
        {application && (
          <>
            <form
              className="actions"
              onSubmit={(e) => {
                e.preventDefault();
                setCursor(undefined);
                setQ(term.trim());
              }}
            >
              <Input
                aria-label={t("activity.searchIdentity")}
                placeholder={t("activity.searchIdentity")}
                maxLength={128}
                value={term}
                onChange={(e) => {
                  setTerm(e.target.value);
                  if (!e.target.value) {
                    setQ("");
                    setCursor(undefined);
                  }
                }}
              />
              <Button type="submit" className="button">
                <Glyph name="search" size={15} />
                {t("activity.search")}
              </Button>
            </form>
            <Field label={t("activity.instance")}>
              <Select
                aria-label={t("activity.instance")}
                value={instance}
                onChange={(e) => {
                  setCursor(undefined);
                  setInstance(e.target.value);
                }}
              >
                <option value="">{t("conversation.allInstances")}</option>
                {instances
                  .filter((i) => application.instanceIds.includes(i.id))
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                    </option>
                  ))}
              </Select>
            </Field>
          </>
        )}
        {tab !== "pending" && (
          <div role="group" aria-label={t("activity.status")} className="inbox-filter">
            {(["", "pending", "running", "failed", "completed"] as const).map(
              (key) => (
                <Button
                  key={key}
                  aria-pressed={key === state}
                  onClick={() => {
                    setState(key);
                    setCursor(undefined);
                  }}
                >
                  {key === "completed" ? t("activity.filterCompleted") : key ? t(groups[key]) : t("activity.all")}
                </Button>
              ),
            )}
          </div>
        )}
      </div>
      <div className="inbox-scroll">
        {!data ? (
          <Loading error={sessions.error} retry={reload} />
        ) : (
          <>
            {Object.entries(groups).map(([key, label]) => {
              const items = data.items.filter((item) => group(item) === key);
              return (
                items.length > 0 && (
                  <section key={key} data-group={key}>
                    <h2>
                      {t(label)} <span>{items.length}</span>
                    </h2>
                    {items.map((item) => (
                      <div
                        key={item.id}
                        className={`session-row ${current === item.id ? "selected" : ""}`}
                      >
                        <a
                          href={
                            sessionLink(
                              item.instanceId,
                              item.id,
                              item.applicationId,
                              application ? tab : "sessions",
                            ) +
                            (!instanceId && !item.applicationId ? "&all=1" : "")
                          }
                          aria-current={
                            current === item.id ? "page" : undefined
                          }
                        >
                          <IdentityMark
                            id={item.instanceId}
                            app={!!item.applicationId}
                          />
                          <strong title={item.title}>{item.title}</strong>
                          <time
                            title={new Date(item.updatedAt).toLocaleString(locale)}
                          >
                            {shortTime(item.updatedAt, locale)}
                          </time>
                          <small title={item.instanceName}>
                            {[
                              !application && item.applicationName,
                              item.externalUserId,
                              item.externalSessionId,
                              item.instanceName,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                          {item.pending ? (
                            <span className="pending-label">
                              {item.pending === "approval"
                                ? t("activity.pendingApproval")
                                : t("activity.pendingAnswer")}{" "}
                              {item.expiresAt &&
                                t("activity.deadline", { time: shortTime(item.expiresAt, locale) })}
                            </span>
                          ) : (
                            <span
                              className="row-state"
                              role="img"
                              aria-label={t(`run.${item.status}`)}
                              title={t(`run.${item.status}`)}
                            />
                          )}
                        </a>
                      </div>
                    ))}
                  </section>
                )
              );
            })}
            {!data.items.length && (
              <Empty>
                {tab === "pending"
                  ? t("activity.noPending")
                  : application
                    ? t("activity.noResults")
                    : t("activity.noSessions")}
              </Empty>
            )}
            {(data.nextCursor || cursor) && (
              <Pager
                nextCursor={data.nextCursor}
                onNext={setCursor}
                onReset={() => setCursor(undefined)}
              />
            )}
          </>
        )}
      </div>
    </aside>
  );
}

export function SessionActions({
  session,
  busy,
  home,
  onChange,
}: {
  session: Session;
  busy: boolean;
  home: string;
  onChange(deleted: boolean): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession();
  const params = { path: { id: session.id } };
  const origin = window.location.hash;
  function done(deleted: boolean) {
    if (window.location.hash === origin) window.location.hash = home;
    onChange(deleted);
  }
  if (busy) return null;
  return (
    <div className="actions">
      {session.applicationId && (
        <Action
          onClick={async () => {
            result(
              await api.client.PATCH("/v1/sessions/{id}", {
                params,
                body: { archived: !session.archived },
              }),
            );
            done(false);
          }}
        >
          {session.archived ? t("activity.restore") : t("activity.archive")}
        </Action>
      )}
      <Confirm
        title={t("activity.delete")}
        description={t("activity.deleteHint")}
        onConfirm={async () => {
          result(await api.client.DELETE("/v1/sessions/{id}", { params }));
          done(true);
        }}
      >
        {t("activity.deleteAction")}
      </Confirm>
    </div>
  );
}
