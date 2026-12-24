import { Glyph, IdentityMark } from "./glyph";
import { useState } from "react";
import type { Run } from "@ganyx/contracts";
import { result } from "./api";
import { useSession } from "./session";
import { useLanguage } from "./language";
import {
  Button,
  Empty,
  Field,
  Input,
  Loading,
  PageTitle,
  Pager,
  Select,
  useRemote,
} from "./ui";
import { RunCard } from "./runs";
import { labels } from "./run-state";
import { sessionLink } from "./activity";

const sources = {
  personal: "history.personal",
  application: "history.application",
  api: "history.api",
  channel: "history.channel",
};
type Filters = {
  source?: Run["source"];
  status?: Run["status"];
  applicationId?: string;
  instanceId?: string;
  agentId?: string;
  runId?: string;
  sessionId?: string;
  from?: number;
  to?: number;
};
export default function HistoryPage() {
  const { t, locale } = useLanguage();
  const { api } = useSession();
  const [cursor, setCursor] = useState<string>(),
    [advanced, setAdvanced] = useState(false),
    [filters, setFilters] = useState<Filters>({}),
    [expanded, setExpanded] = useState<string>();
  const list = useRemote(JSON.stringify([filters, cursor]), async (signal) =>
    result(
      await api.client.GET("/v1/runs", {
        signal,
        params: { query: { ...filters, limit: 20, cursor } },
      }),
    ),
  );
  function search(value: Filters) {
    setFilters(value);
    setCursor(undefined);
    setExpanded(undefined);
    list.reload();
  }
  return (
    <>
      <PageTitle
        title={t("history.title")}
        description={t("history.description")}
      />
      <form
        className="history-filters"
        onInvalidCapture={() => setAdvanced(true)}
        onReset={() => search({})}
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget),
            entries = Object.fromEntries([...data].filter(([, v]) => v));
          for (const key of ["from", "to"])
            if (entries[key])
              Object.assign(entries, {
                [key]: Date.parse(String(entries[key])),
              });
          search(entries);
        }}
      >
        <Field label={t("history.source")}>
          <Select name="source">
            <option value="">{t("history.allSources")}</option>
            {Object.entries(sources).map(([k, v]) => (
              <option key={k} value={k}>
                {t(v)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("history.status")}>
          <Select name="status">
            <option value="">{t("history.allStatuses")}</option>
            {Object.keys(labels).map((k) => (
              <option key={k} value={k}>
                {t(`run.${k}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("history.runId")}>
          <Input name="runId" maxLength={128} placeholder={t("history.fullId")} />
        </Field>
        <Button
          className="button"
          aria-expanded={advanced}
          aria-controls="more-filters"
          onClick={() => setAdvanced(!advanced)}
        >
          <Glyph name="settings" size={15} />
          {advanced ? t("history.hideFilters") : t("history.moreFilters")}
          {!advanced &&
            Object.keys(filters).some(
              (k) => !["source", "status", "runId"].includes(k),
            ) &&
            t("history.applied")}
        </Button>
        <div className="advanced-filters" id="more-filters" hidden={!advanced}>
          {Object.entries({
            applicationId: t("history.applicationId"),
            instanceId: t("history.instanceId"),
            agentId: "Agent ID",
            sessionId: t("history.sessionId"),
          }).map(([k, v]) => (
            <Field key={k} label={v}>
              <Input name={k} maxLength={128} />
            </Field>
          ))}
          <Field label={t("history.from")}>
            <Input type="datetime-local" name="from" />
          </Field>
          <Field label={t("history.to")}>
            <Input type="datetime-local" name="to" />
          </Field>
        </div>
        <div className="actions">
          <Button type="submit" className="button primary">
            <Glyph name="search" size={15} />
            {t("history.search")}
          </Button>
          <Button type="reset" className="button">
            {t("history.reset")}
          </Button>
        </div>
      </form>
      {!list.data ? (
        <Loading error={list.error} retry={list.reload} />
      ) : (
        <>
          {!list.data.items.length && <Empty>{t("history.empty")}</Empty>}
          <div className="history-results">
            {list.data.items.map((run) => (
              <section key={run.id} className="history-item">
                <div className="list-row">
                  <IdentityMark id={run.instanceId} app={!!run.applicationId} />
                  <span className="history-meta">
                    <strong>
                      {run.source ? t(sources[run.source]) : t("history.historical")} ·{" "}
                      {run.externalUserId} {run.model}
                    </strong>
                    <small>
                      {new Date(run.createdAt).toLocaleString(locale, {
                        hour12: false,
                      })}{" "}
                      · {run.id}
                    </small>
                  </span>
                  <span className={`status status-${run.status}`}>
                    {t(`run.${run.status}`)}
                  </span>
                  <a
                    className="text-link"
                    href={sessionLink(
                      run.instanceId,
                      run.sessionId,
                      run.applicationId,
                    )}
                  >
                    {t("history.open")}
                  </a>
                  <Button
                    className="button"
                    onClick={() =>
                      setExpanded(expanded === run.id ? undefined : run.id)
                    }
                  >
                    {expanded === run.id ? t("history.collapse") : t("history.details")}
                  </Button>
                </div>
                {expanded === run.id && (
                  <>
                    {run.applicationId && (
                      <p className="request-owner">
                        {t("history.owner", { application: run.applicationId, user: run.externalUserId ?? t("conversation.unspecified") })}
                      </p>
                    )}
                    <RunCard
                      initial={run}
                      expanded
                      subscribe
                      onExpand={() => setExpanded(undefined)}
                      onUpdate={() => list.reload()}
                    />
                  </>
                )}
              </section>
            ))}
          </div>
          {(cursor || list.data.nextCursor) && (
            <Pager
              nextCursor={list.data.nextCursor}
              onNext={setCursor}
              onReset={() => setCursor(undefined)}
            />
          )}
        </>
      )}
    </>
  );
}
