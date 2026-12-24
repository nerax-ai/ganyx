import { useEffect, useMemo, useRef, useState } from "react";
import {
  createRunSchema,
  type Application,
  type Instance,
  type Run,
  type RunEvent,
  type RunInteraction,
} from "@ganyx/contracts";
import type { AgentEvent } from "@cortx/sdk";
import { result, collectPages, RequestError } from "./api";
import { ActivityList, SessionActions } from "./activity";
import { Glyph, IdentityMark, SignalArt } from "./glyph";
import { useSession } from "./session";
import { useLanguage } from "./language";
import { LocalizedError } from "./i18n";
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
  Loading,
  Empty,
  Pager,
  useRemote,
  ErrorNotice,
} from "./ui";
import {
  activeRun,
  formatJson,
  parseJson,
  runPresentation,
  submissionIdentity,
  pendingInteraction,
  isSendShortcut,
} from "./run-state";
import { MarkdownMessage } from "./markdown-message";
import { consumeRunEvents } from "./run-stream";
import { InstanceEditor } from "./agents";
import { RunArtifacts } from "./artifacts";
import { approvalBindings, approvalTarget } from "./approval-targets";
import { artifactReview, findToolDescriptor, schemaRecord } from "./tool-presentation";
import {
  ProjectFiles,
  ToolSummary,
  ToolParameters,
  ToolEventDetails,
} from "./tool-parameters";
import { toolRiskLabel } from "./tool-selection";
import {
  InstanceExtensionHost,
  ExtensionAreas,
  ExtensionControls,
  ExtensionRenderer,
} from "./extension-host";

const route = (instance?: string, session?: string) =>
  `#/runs?${new URLSearchParams({ ...(instance ? { instance } : {}), ...(session ? { session } : {}) })}`;
export type Draft = { prompt: string; inputJson: string; jsonInput: boolean };
export function RunsPage({
  query,
  application,
  drafts,
}: {
  query: URLSearchParams;
  application?: Application;
  drafts?: Map<string, Draft>;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    instanceId = application ? undefined : query.get("instance") || undefined,
    sessionId = query.get("session") || undefined,
    agentId = application ? undefined : query.get("agent") || undefined;
  const draftKey = sessionId ?? JSON.stringify([instanceId, agentId]);
  const origin = window.location.hash;
  const home = application
    ? `#/applications/${application.id}?tab=${query.get("tab") || "sessions"}`
    : route(query.has("all") ? undefined : instanceId) + "&list=1";
  const [version, update] = useState(0),
    [runCursor, setRunCursor] = useState<string>(),
    [expanded, setExpanded] = useState<string>();
  const [updatedRuns, setUpdatedRuns] = useState<Record<string, Run>>({});
  const composer = useRef<HTMLElement>(null);
  const [manualAgent, setManualAgent] = useState(agentId ?? ""),
    [createInstance, setCreateInstance] = useState(false);
  useEffect(() => {
    setUpdatedRuns({});
    setRunCursor(undefined);
    setExpanded(undefined);
  }, [instanceId, sessionId]);
  useEffect(() => {
    setManualAgent(agentId ?? "");
    setCreateInstance(false);
  }, [agentId, sessionId]);
  const instances = useRemote("run-instances", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/instances", {
          signal,
          params: { query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  const instance = useRemote(instanceId ?? "", async (signal) =>
    instanceId
      ? result(
          await api.client.GET("/v1/instances/{id}", {
            signal,
            params: { path: { id: instanceId } },
          }),
        )
      : undefined,
  );
  const selectedSession = useRemote(sessionId ?? "", async (signal) =>
    sessionId
      ? result(
          await api.client.GET("/v1/sessions/{id}", {
            signal,
            params: { path: { id: sessionId } },
          }),
        )
      : undefined,
  );
  const sessionMismatch =
    selectedSession.data &&
    (selectedSession.data.applicationId !== application?.id ||
      (!!instanceId && selectedSession.data.instanceId !== instanceId));
  const ready = !sessionId || (!!selectedSession.data && !sessionMismatch);
  const runs = useRemote(
    JSON.stringify([sessionId, runCursor, ready]),
    async (signal) =>
      sessionId && ready
        ? result(
            await api.client.GET("/v1/runs", {
              signal,
              params: { query: { sessionId, cursor: runCursor, limit: 20 } },
            }),
          )
        : { items: [] as Run[], nextCursor: undefined },
  );
  const policy = useRemote("run-decision", async (signal) =>
    application
      ? undefined
      : result(await api.client.GET("/v1/decision-policy", { signal })),
  );
  const list = instances.data?.filter(
    (item) => !agentId || item.agentId === agentId,
  );
  const refresh = () => {
    setUpdatedRuns({});
    if (application && sessionId) selectedSession.reload();
    runs.reload();
    update((v) => v + 1);
  };
  const visibleRuns =
    runs.data?.items.map((run) => updatedRuns[run.id] ?? run) ?? [];
  const thread = useRef<HTMLDivElement>(null);
  const latestId = visibleRuns[0]?.id;
  useEffect(() => {
    const panel = thread.current;
    if (!panel) return;
    if (createInstance || !latestId) {
      panel.scrollTop = 0;
      return;
    }
    const last = panel.querySelector<HTMLElement>(".run-card:last-child");
    if (last)
      panel.scrollTop = Math.max(
        0,
        last.getBoundingClientRect().top -
          panel.getBoundingClientRect().top +
          panel.scrollTop -
          16,
      );
  }, [latestId, createInstance]);
  const subscribedRun = visibleRuns.find((run) => activeRun(run.status))?.id;
  return (
    <>
      <div
        className={`run-layout ${sessionId || query.has("new") || (instanceId && !query.has("list")) || agentId || createInstance ? "detail-open" : ""}`}
      >
        <ActivityList
          application={application}
          query={query}
          instances={instances.data ?? []}
          version={version}
        >
          {application ? (
            <div className="inbox-title">
              <h2>
                {query.get("tab") === "pending"
                  ? t("conversation.pending")
                  : query.get("tab") === "archived"
                    ? t("conversation.archived")
                    : t("conversation.sessionList")}
              </h2>
              <Button
                className="icon-action"
                aria-label={t("conversation.refreshRecords")}
                title={t("conversation.refreshRecords")}
                onClick={refresh}
              >
                <Glyph name="refresh" size={16} />
              </Button>
            </div>
          ) : (
            <>
              <div className="inbox-title">
                <h1>{t("conversation.sessions")}</h1>
                <Button
                  className="icon-action"
                  aria-label={t("conversation.refreshHistory")}
                  title={t("conversation.refreshHistory")}
                  onClick={refresh}
                >
                  <Glyph name="refresh" size={16} />
                </Button>
                <a
                  className="button primary"
                  href={route(instanceId) + "&new=1"}
                  onClick={() => setCreateInstance(false)}
                >
                  <Glyph name="plus" size={16} />
                  {t("conversation.newSession")}
                </a>
              </div>
              <div className="instance-select">
                <Glyph name="agents" size={17} />
                <Select
                  aria-label={t("conversation.instances")}
                  value={query.has("all") ? "" : (instanceId ?? "")}
                  onChange={(e) => {
                    setCreateInstance(false);
                    window.location.hash = e.target.value
                      ? route(e.target.value) + "&list=1"
                      : "#/runs";
                  }}
                >
                  <option value="">{t("conversation.allInstances")}</option>
                  {list?.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · v{item.revision}
                      {item.isDefault ? t("conversation.default") : ""}
                    </option>
                  ))}
                  {instanceId &&
                    !list?.some((item) => item.id === instanceId) && (
                      <option value={instanceId}>
                        {instance.data?.name ?? instanceId}
                      </option>
                    )}
                </Select>

                <Button
                  className="button"
                  title={t("conversation.configure")}
                  aria-label={t("conversation.configure")}
                  onClick={() => setCreateInstance((v) => !v)}
                >
                  <Glyph name="plus" size={17} />
                </Button>
              </div>
            </>
          )}
        </ActivityList>
        <section className="conversation" aria-label={t("conversation.runMessages")}>
          {(sessionId ||
            instanceId ||
            agentId ||
            query.has("new") ||
            createInstance) && (
            <a
              className="text-link back-to-list"
              href={home}
              onClick={() => setCreateInstance(false)}
            >
              {t("conversation.back")}
            </a>
          )}
          <InstanceExtensionHost
            key={instanceId ?? "no-instance"}
            instanceId={ready && !application ? instanceId : undefined}
            sessionId={ready && !application ? sessionId : undefined}
          >
            <div className="conversation-heading">
              <div className="thread-title">
                <h2>
                  {sessionId
                    ? application
                      ? (ready && selectedSession.data?.externalSessionId) ||
                        t("conversation.review")
                      : instance.data?.name || t("conversation.sessionHistory")
                    : application
                      ? t("conversation.review")
                      : t("conversation.newSession")}
                </h2>
                <div className="thread-meta">
                  {application && ready && selectedSession.data && (
                    <div className="app-facts">
                      <span>
                        <Glyph name="person" size={15} />
                        {t("conversation.user")}{" "}
                        <b>{selectedSession.data.externalUserId ?? t("conversation.unspecified")}</b>
                      </span>
                      <span>
                        <Glyph name="agents" size={16} />
                        {t("conversation.instance")}{" "}
                        <b>
                          {instances.data?.find(
                            (i) => i.id === selectedSession.data?.instanceId,
                          )?.name ?? selectedSession.data.instanceId}
                        </b>
                      </span>
                    </div>
                  )}
                  {sessionId && (
                    <details className="session-info">
                      <summary>{t("conversation.info")}</summary>
                      <div>
                        {t("conversation.sessionId")}<code>{sessionId}</code>
                        {ready && selectedSession.data && (
                          <p>
                            {t("conversation.instanceId")}
                            <code>{selectedSession.data.instanceId}</code>
                          </p>
                        )}
                        {application && (
                          <p>
                            {t("conversation.applicationId")}<code>{application.id}</code>
                          </p>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              </div>
              {sessionId && application && (
                <span className="read-only">
                  <Glyph name="review" size={15} />
                  {t("conversation.reviewOnly")}
                </span>
              )}
              {!application && (
                <>
                  {instance.data && (
                    <a
                      className="button"
                      href={`#/agents/${encodeURIComponent(instance.data.agentId)}`}
                    >
                      <Glyph name="settings" size={15} />
                      {t("conversation.manage")}
                    </a>
                  )}
                  {sessionId && ready && (
                    <Button
                      className="button"
                      onClick={() => {
                        composer.current?.querySelector("textarea")?.focus();
                      }}
                    >
                      <Glyph name="edit" size={15} />
                      {t("conversation.continue")}
                    </Button>
                  )}
                </>
              )}
              {ready && selectedSession.data && runs.data && (
                <SessionActions
                  session={selectedSession.data}
                  busy={!!subscribedRun}
                  home={home}
                  onChange={(deleted) => {
                    if (deleted) drafts?.delete(draftKey);
                    update((v) => v + 1);
                  }}
                />
              )}
            </div>
            <div className="thread-body" ref={thread}>
              <div className="thread-content">
                {!instances.data && (
                  <Loading error={instances.error} retry={instances.reload} />
                )}
                {instanceId && !instance.data && (
                  <Loading error={instance.error} retry={instance.reload} />
                )}
                {createInstance && (
                  <section className="card">
                    <div className="actions">
                      <h2>{t("conversation.createInstance")}</h2>
                      <Button
                        className="button"
                        onClick={() => setCreateInstance(false)}
                      >
                        {t("conversation.closeConfig")}
                      </Button>
                    </div>
                    <Field label={t("conversation.authorizedAgent")}>
                      <Input
                        value={manualAgent}
                        onChange={(e) => setManualAgent(e.target.value)}
                      />
                    </Field>
                    {manualAgent && (
                      <InstanceEditor
                        key={manualAgent}
                        agentId={manualAgent}
                        onSaved={(value) => {
                          instances.reload();
                          setCreateInstance(false);
                          if (value) window.location.hash = route(value.id);
                        }}
                      />
                    )}
                  </section>
                )}
                {!application && ready && (
                  <>
                    <ExtensionControls />
                    <ExtensionAreas kind="view" />
                  </>
                )}
                {sessionId &&
                  (!selectedSession.data ? (
                    <Loading
                      error={selectedSession.error}
                      retry={selectedSession.reload}
                    />
                  ) : sessionMismatch ? (
                    <p className="notice error" role="alert">
                      {t("conversation.mismatch")}
                    </p>
                  ) : null)}
                {application && !sessionId && (
                  <div className="start-panel">
                    <Glyph name="review" size={38} />
                    <h2>{t("conversation.selectReview")}</h2>
                    <p>
                      {t("conversation.reviewHint")}
                    </p>
                  </div>
                )}
                {!application && !sessionId && !createInstance && (
                  <div className="start-panel">
                    <SignalArt />
                    <h2>
                      {instance.data
                        ? t("conversation.startWith", { name: instance.data.name })
                        : t("conversation.start")}
                    </h2>
                    <p>
                      {instance.data
                        ? t("conversation.firstMessage")
                        : t("conversation.chooseInstance")}
                    </p>
                    {!instanceId && (
                      <div className="start-actions">
                        {list?.slice(0, 3).map((item) => (
                          <a
                            key={item.id}
                            className="button"
                            href={route(item.id)}
                          >
                            <IdentityMark id={item.id} />
                            {item.name}
                          </a>
                        ))}
                        {!list?.length && (
                          <>
                            <a className="button" href="#/agents">
                              <Glyph name="agents" />
                              {t("conversation.myAgents")}
                            </a>
                            <a className="button" href="#/discover">
                              <Glyph name="discover" />
                              {t("conversation.discoverAgents")}
                            </a>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {ready &&
                  sessionId &&
                  (!runs.data ? (
                    <Loading error={runs.error} retry={runs.reload} />
                  ) : (
                    <>
                      <div className="run-history">
                        {[...visibleRuns].reverse().map((run) => (
                          <RunCard
                            key={run.id}
                            initial={run}
                            subscribe={
                              run.id === subscribedRun || expanded === run.id
                            }
                            expanded={expanded === run.id}
                            onUpdate={(run) => {
                              update((v) => v + 1);
                              setUpdatedRuns((values) => ({
                                ...values,
                                [run.id]: run,
                              }));
                            }}
                            onExpand={() =>
                              setExpanded((current) =>
                                current === run.id ? undefined : run.id,
                              )
                            }
                          />
                        ))}
                        {!runs.data.items.length && (
                          <Empty>
                            {t("conversation.resultsHint")}
                          </Empty>
                        )}
                      </div>
                      {(runCursor || runs.data.nextCursor) && (
                        <Pager
                          nextCursor={runs.data.nextCursor}
                          onNext={setRunCursor}
                          onReset={() => setRunCursor(undefined)}
                        />
                      )}
                    </>
                  ))}
                {!application && ready && <ExtensionAreas kind="panel" />}
              </div>
            </div>
            {!application && ready && (
              <section
                className="composer"
                ref={composer}
                onInvalidCapture={(event) => {
                  const options = (event.target as HTMLElement).closest(
                    "details",
                  );
                  if (options) options.open = true;
                }}
                aria-label={sessionId ? t("conversation.continue") : t("conversation.newConversation")}
              >
                <RunComposer
                  key={draftKey}
                  draft={drafts?.get(draftKey)}
                  saveDraft={(value) => {
                    if (!drafts) return;
                    drafts.delete(draftKey);
                    if (value) drafts.set(draftKey, value);
                    if (drafts.size > 50)
                      drafts.delete(drafts.keys().next().value!);
                  }}
                  instanceId={instanceId}
                  sessionId={sessionId}
                  agentId={agentId}
                  instances={instances.data ?? []}
                  policy={policy.data}
                  disabled={
                    !!sessionMismatch ||
                    (!!sessionId && !selectedSession.data) ||
                    (!!sessionId && !runs.data) ||
                    (!!instanceId && !instance.data) ||
                    visibleRuns.some(
                      (run) =>
                        run.sessionId === sessionId && activeRun(run.status),
                    )
                  }
                  onCreated={(run) => {
                    if (window.location.hash !== origin) return;
                    if (!sessionId)
                      window.location.hash = route(
                        run.instanceId,
                        run.sessionId,
                      );
                    setExpanded(undefined);
                    setRunCursor(undefined);
                    refresh();
                  }}
                />
              </section>
            )}
          </InstanceExtensionHost>
        </section>
      </div>
    </>
  );
}

function RunComposer({
  draft,
  saveDraft,
  instanceId,
  sessionId,
  agentId,
  instances,
  policy,
  disabled,
  onCreated,
}: {
  instanceId?: string;
  sessionId?: string;
  agentId?: string;
  instances: Instance[];
  policy?: import("./api.generated").components["schemas"]["DecisionPolicy"];
  disabled?: boolean;
  draft?: Draft;
  saveDraft(value?: Draft): void;
  onCreated(run: Run): void;
}) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [prompt, setPrompt] = useState(draft?.prompt ?? ""),
    [inputJson, setInputJson] = useState(draft?.inputJson ?? '{"prompt":""}'),
    [jsonInput, setJsonInput] = useState(draft?.jsonInput ?? false);
  const [agent, setAgent] = useState(agentId ?? ""),
    [mode, setMode] = useState<"direct" | "auto">("direct"),
    [candidates, setCandidates] = useState<string[]>([]),
    [context, setContext] = useState("");
  const [dataConsent, setDataConsent] = useState(false),
    [costConsent, setCostConsent] = useState(false),
    [fallback, setFallback] = useState(""),
    [tokens, setTokens] = useState(8192),
    [timeout, setTimeoutMs] = useState(120000);
  const [interactive, setInteractive] = useState(false);
  const [guided, setGuided] = useState(false), [maxTools, setMaxTools] = useState(4), [maxSkills, setMaxSkills] = useState(2), [advice, setAdvice] = useState(true),
    [guidanceFallback, setGuidanceFallback] = useState<'fail' | 'original'>('fail');
  const policyId = policy?.enabled ? policy.id : undefined;
  useEffect(() => { setDataConsent(false); setCostConsent(false); }, [policyId]);
  const submission = useRef<ReturnType<typeof submissionIdentity> | undefined>(
    undefined,
  );
  return (
    <Form
      label={
        <>
          <Glyph name="send" size={16} />
          {t("composer.send")}
        </>
      }
      submitDisabled={disabled}
      submit={async () => {
        if (disabled)
          throw new Error(
            t("composer.disabledError"),
          );
        if (
          (mode === "auto" || guided) &&
          (!policy?.enabled || !dataConsent || !costConsent)
        )
          throw new Error(t("composer.consentError"));
        const target =
          mode === "auto" && policy?.enabled
            ? {
                selection: {
                  instanceIds: candidates,
                  context,
                  consent: {
                    policyId: policy.id,
                    dataSharing: true,
                    cost: true,
                  },
                  ...(fallback ? { fallbackInstanceId: fallback } : {}),
                },
              }
            : instanceId
              ? { instanceId }
              : { agent };
        const body = createRunSchema.parse({
          ...target,
          ...(guided && policy?.enabled ? { guidance: { context, consent: { policyId: policy.id, dataSharing: true, cost: true },
            ...(maxTools ? { maxTools } : {}), ...(maxSkills ? { maxSkills } : {}), advice, fallback: guidanceFallback } } : {}),
          ...(sessionId ? { sessionId } : {}),
          input: jsonInput ? parseJson(inputJson, t("composer.taskInput")) : { prompt },
          maxTotalTokens: tokens,
          timeoutMs: timeout,
          waitMs: 0,
          approvalMode: interactive ? "interactive" : "deny",
        });
        // Keep the identity across an ambiguous failure; retrying the same body must not create a second Run.
        submission.current = submissionIdentity(submission.current, body);
        const run = result(
          await api.client.POST("/v1/runs", {
            body,
            params: { header: { "idempotency-key": submission.current.key } },
          }),
        );
        submission.current = undefined;
        saveDraft();
        setPrompt("");
        setInputJson('{"prompt":""}');
        onCreated(run);
      }}
    >
      {!instanceId && mode === "direct" && (
        <Field label={t("composer.agent")}>
          <Input
            placeholder={t("composer.defaultInstance")}
            required
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
          />
        </Field>
      )}
      {jsonInput ? (
        <JsonField
          label={t("composer.jsonInput")}
          value={inputJson}
          onChange={(value) => {
            setInputJson(value);
            saveDraft({ prompt, inputJson: value, jsonInput });
          }}
        />
      ) : (
        <label className="prompt-box">
          <Textarea
            aria-label={t("composer.task")}
            required={!jsonInput}
            rows={2}
            maxLength={64000}
            placeholder={
              sessionId ? t("composer.continuePlaceholder") : t("composer.taskPlaceholder")
            }
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              saveDraft({ prompt: e.target.value, inputJson, jsonInput });
            }}
            onKeyDown={(event) => {
              if (!isSendShortcut(event.nativeEvent)) return;
              event.preventDefault();
              if (!disabled) event.currentTarget.form?.requestSubmit();
            }}
          />
        </label>
      )}
      <details className="input-options">
        <summary>
          <Glyph name="code" size={16} />
          {t("composer.inputOptions")}{jsonInput ? " · JSON" : ""}
          {guided ? t("composer.guidedBadge") : ""}
          {mode === "auto" ? t("composer.autoBadge") : ""}
        </summary>
        {policy?.enabled && !sessionId && (
          <Field label={t("composer.execution")}>
            <Select
              value={mode}
              onChange={(e) => setMode(e.target.value as typeof mode)}
            >
              <option value="direct">{t("composer.direct")}</option>
              <option value="auto">{t("composer.automatic")}</option>
            </Select>
          </Field>
        )}
        {policy?.enabled && (
          <Check
            label={t("composer.enableGuidance")}
            checked={guided}
            onChange={setGuided}
          />
        )}
        {(mode === "auto" || guided) && policy?.enabled && (
          <fieldset className="section-fieldset">
            <legend>{t("composer.consent")}</legend>
            <p>{policy.dataNotice}</p>
            <p>{policy.costNotice}</p>
            {mode === "auto" &&
              instances.map((instance) => (
                <Check
                  key={instance.id}
                  label={instance.name}
                  checked={candidates.includes(instance.id)}
                  onChange={(checked) => {
                    setCandidates((values) =>
                      checked
                        ? [...values, instance.id]
                        : values.filter((value) => value !== instance.id),
                    );
                    if (!checked && fallback === instance.id) setFallback("");
                  }}
                />
              ))}
            <Field
              label={t("composer.decisionContext")}
              hint={t("composer.contextHint")}
            >
              <Textarea
                required
                value={context}
                onChange={(e) => setContext(e.target.value)}
                maxLength={8192}
              />
            </Field>
            {mode === "auto" && (
              <Field label={t("composer.fallback")}>
                <Select
                  value={fallback}
                  onChange={(e) => setFallback(e.target.value)}
                >
                  <option value="">{t("composer.noFallback")}</option>
                  {instances
                    .filter((instance) => candidates.includes(instance.id))
                    .map((instance) => (
                      <option key={instance.id} value={instance.id}>
                        {instance.name}
                      </option>
                    ))}
                </Select>
              </Field>
            )}
            {guided && (
              <>
                <p className="hint">
                  {t("composer.guidanceHint")}
                </p>
                <div className="form-grid">
                  <Field label={t("composer.maxTools")}>
                    <Input
                      type="number"
                      min={0}
                      max={8}
                      value={maxTools}
                      onChange={(event) =>
                        setMaxTools(Number(event.target.value))
                      }
                    />
                  </Field>
                  <Field label={t("composer.maxSkills")}>
                    <Input
                      type="number"
                      min={0}
                      max={8}
                      value={maxSkills}
                      onChange={(event) =>
                        setMaxSkills(Number(event.target.value))
                      }
                    />
                  </Field>
                </div>
                <Check
                  label={t("composer.advice")}
                  checked={advice}
                  onChange={setAdvice}
                />
                <Field label={t("composer.guidanceUnavailable")}>
                  <Select
                    value={guidanceFallback}
                    onChange={(event) =>
                      setGuidanceFallback(
                        event.target.value as typeof guidanceFallback,
                      )
                    }
                  >
                    <option value="fail">{t("composer.stop")}</option>
                    <option value="original">
                      {t("composer.keepOriginal")}
                    </option>
                  </Select>
                </Field>
              </>
            )}
            <Check
              label={t("composer.dataConsent")}
              checked={dataConsent}
              onChange={setDataConsent}
            />
            <Check
              label={t("composer.costConsent")}
              checked={costConsent}
              onChange={setCostConsent}
            />
          </fieldset>
        )}
        <Check
          label={t("composer.enableJson")}
          checked={jsonInput}
          onChange={(value) => {
            setJsonInput(value);
            saveDraft({ prompt, inputJson, jsonInput: value });
          }}
        />
      </details>
      <details className="limits">
        <summary>
          <Glyph name="settings" size={16} />
          {t("composer.limits")}
        </summary>
        <Check
          label={t("composer.interactive")}
          checked={interactive}
          onChange={setInteractive}
        />
        <p className="hint">
          {t("composer.interactiveHint")}
        </p>
        <div className="actions">
          <Button type="button" className="button" onClick={() => { setTokens(24576); setTimeoutMs(180000); }}>
            {t("composer.longCode")}
          </Button>
          <Button type="button" className="button" onClick={() => { setTokens(8192); setTimeoutMs(120000); }}>
            {t("composer.restore")}
          </Button>
        </div>
        <p className="hint">
          {t("composer.longCodeHint")}
        </p>
        <div className="form-grid">
          <Field label={t("composer.maxTokens")}>
            <Input
              type="number"
              min={256}
              max={32000}
              value={tokens}
              onChange={(e) => setTokens(Number(e.target.value))}
            />
          </Field>
          <Field label={t("composer.timeout")}>
            <Input
              type="number"
              min={100}
              max={600000}
              value={timeout}
              onChange={(e) => setTimeoutMs(Number(e.target.value))}
            />
          </Field>
        </div>
      </details>
      {interactive && <span className="human-mode">{t("composer.humanApproval")}</span>}
      {!jsonInput && (
        <small className="shortcut">{t("composer.shortcut")}</small>
      )}
      {disabled && (
        <p className="notice" role="status">
          {t("composer.disabledHint")}
        </p>
      )}
    </Form>
  );
}

function useRunStream(initial: Run, enabled: boolean) {
  const { t } = useLanguage();
  const { api } = useSession(),
    [run, setRun] = useState(initial),
    [events, setEvents] = useState<readonly RunEvent[]>([]),
    [error, setError] = useState<unknown>(),
    [state, setState] = useState(""),
    [attempt, setAttempt] = useState(0);
  const retained = useRef<readonly RunEvent[]>([]);
  useEffect(() => {
    setRun(initial);
  }, [initial]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      for (let retry = 0; retry < 3 && !controller.signal.aborted; retry++) {
        try {
          setError(undefined);
          setState(retry ? "run.reconnecting" : "run.subscribing");
          const after = retained.current.at(-1)?.sequence ?? 0;
          const response = await api.transport(
            `/v1/runs/${encodeURIComponent(initial.id)}/events?after=${after}`,
            {
              signal: controller.signal,
              headers: { accept: "text/event-stream" },
            },
          );
          if (controller.signal.aborted) return;
          if (response.ok) setState("run.connected");
          await consumeRunEvents(
            response,
            initial.id,
            retained.current,
            (next) => {
              retained.current = next;
              if (!controller.signal.aborted) setEvents(next);
            },
          );
          const current = result(
            await api.client.GET("/v1/runs/{id}", {
              signal: controller.signal,
              params: { path: { id: initial.id } },
            }),
          );
          if (controller.signal.aborted) return;
          setRun(current);
          if (activeRun(current.status))
            throw new LocalizedError("error.streamDisconnected");
          setState("run.complete");
          return;
        } catch (error) {
          if (controller.signal.aborted) return;
          setError(error);
          setState("run.disconnected");
          if (
            retry === 2 ||
            (error instanceof RequestError &&
              [400, 401, 403, 404, 409].includes(error.status))
          )
            return;
          await new Promise<void>((resolve) => {
            const abort = () => {
              clearTimeout(timer);
              resolve();
            };
            controller.signal.addEventListener("abort", abort, { once: true });
            timer = setTimeout(
              () => {
                controller.signal.removeEventListener("abort", abort);
                resolve();
              },
              (retry + 1) * 1000,
            );
          });
        }
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, initial.id, enabled, attempt]);
  return {
    run,
    events,
    error,
    state: activeRun(run.status)
      ? enabled
        ? state ? t(state) : ""
        : t("run.paused")
      : t(`run.${run.status}`),
    retry: () => setAttempt((value) => value + 1),
    setRun,
  };
}

export function RunCard({
  initial,
  expanded,
  subscribe,
  onExpand,
  onUpdate,
}: {
  initial: Run;
  expanded: boolean;
  subscribe: boolean;
  onExpand(): void;
  onUpdate(run: Run): void;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    stream = useRunStream(initial, subscribe),
    { run, events } = stream;
  useEffect(() => {
    if (run.status !== initial.status) onUpdate(run);
  }, [run, initial, onUpdate]);
  const presentation = runPresentation(events, run.text),
    running = activeRun(run.status),
    guidanceEvents = events.filter(
      (event) => event.type === "decision_guidance",
    ),
    children = presentation.children.map((child) => ({
      ...child,
      toolNames: runPresentation(child.events).toolNames,
    }));
  const interaction = running
    ? pendingInteraction(events, run.interaction)
    : undefined;
  const userEvent: AgentEvent = {
    type: "user_message",
    message: typeof run.input === "string" ? run.input : formatJson(run.input),
  };
  const assistantEvent: AgentEvent = {
    type: "text",
    content: presentation.text,
  };
  const userText =
    typeof run.input === "string"
      ? run.input
      : typeof run.input === "object" && run.input && "prompt" in run.input
        ? String(run.input.prompt)
        : undefined;
  return (
    <article className="run-card" data-run-id={run.id}>
      <section className="message user-message">
        <h3>{run.applicationId ? run.externalUserId || t("run.externalUser") : t("run.you")}</h3>
        <ExtensionRenderer
          kind="message"
          match="user"
          projection={{ sessionId: run.sessionId, event: userEvent }}
          fallback={
            userText !== undefined ? (
              <MarkdownMessage>{userText}</MarkdownMessage>
            ) : (
              <pre className="prose-pre">{formatJson(run.input)}</pre>
            )
          }
        />
      </section>
      <header>
        <IdentityMark id={run.instanceId} />
        <strong>Agent</strong>
        <span className={`status status-${run.status}`}>
          {interaction
            ? interaction.kind === "approval"
              ? t("run.awaitApproval")
              : t("run.awaitAnswer")
            : t(`run.${run.status}`)}
        </span>
        <small>
          {new Date(run.createdAt).toLocaleString(locale, {
            dateStyle: "short",
            timeStyle: "short",
            hour12: false,
          })}{" "}
          · {run.model} · v{run.revision}
        </small>
      </header>
      {interaction && (
        <RunInteractionCard
          key={interaction.requestId}
          runId={run.id}
          resources={run.resources ?? []}
          environment={run.environment}
          tools={run.toolDescriptors}
          events={events}
          interaction={interaction}
          onAnswered={(value) => {
            stream.setRun(value);
            onUpdate(value);
          }}
        />
      )}
      {presentation.thinking && (
        <details className="thinking">
          <summary>
            {running && !interaction ? t("run.thinkingProgress") : t("run.thinking")}
          </summary>
          <MarkdownMessage>{presentation.thinking}</MarkdownMessage>
        </details>
      )}
      <section className="message assistant-message">
        <ExtensionRenderer
          kind="message"
          match="assistant"
          projection={{ sessionId: run.sessionId, event: assistantEvent }}
          fallback={
            <MarkdownMessage replyStatus={run.status}>
              {presentation.text ||
                (interaction
                  ? t("run.awaitInteraction")
                  : running
                    ? t("run.awaitEvent")
                    : t("run.noText"))}
            </MarkdownMessage>
          }
        />
      </section>
      {children.length > 0 && (
        <section className="tool-events" aria-label={t("run.subagents")}>
          <h3>{t("run.subagentCount", { count: children.length })}</h3>
          {children.map((child) => (
            <details key={child.id}>
              <summary>{child.description ?? t("run.subagent")} · {child.isBackground ? t("run.background") : t("run.foreground")} · {child.status === 'completed' ? t("run.succeeded") : child.status === 'error' ? t("run.failed") : running ? t("run.running") : t("run.stopped")}</summary>
              <small>{child.id}</small>
              {child.output && <MarkdownMessage>{child.output}</MarkdownMessage>}
              <details>
                <summary>{t("run.childEvents", { count: child.events.length })}</summary>
                {child.events.map((event) => (
                  event.type.startsWith('tool')
                    ? <RunToolEvent key={event.sequence} event={event} run={run} names={child.toolNames} />
                    : <details key={event.sequence}><summary>{event.sequence} · {event.type}</summary><pre>{formatJson(event.data)}</pre></details>
                ))}
              </details>
            </details>
          ))}
        </section>
      )}
      {guidanceEvents.length > 0 && <details className="tool-events">
        <summary>{t("run.guidance", { count: guidanceEvents.length })}</summary>
        <p className="hint">{t("run.guidanceHint")}</p>
        {guidanceEvents.map(event => <pre key={event.sequence}>{formatJson(event.data)}</pre>)}
      </details>}
      {presentation.tools.length > 0 && (
        <details className="tool-events" open={running}>
          <summary>{t("run.toolEvents", { count: presentation.tools.length })}</summary>
          {presentation.tools.map(event => <RunToolEvent key={event.sequence} event={event} run={run} names={presentation.toolNames} />)}
        </details>
      )}
      {run.error && (
        <p role="alert" className="notice error">
          {run.error.code}：{run.error.message}
        </p>
      )}
      {run.failureNotification && <section aria-label={t("run.notification")}>
        <p>{t("run.notificationStatus", { status: { pending: running ? t("run.waitingResult") : t("run.pendingSend"), sending: t("run.sending"), sent: t("run.sent"), skipped: t("run.skipped"), uncertain: t("run.uncertain") }[run.failureNotification.status] })}</p>
        <Action onClick={async () => {
          const updated = result(await api.client.GET('/v1/runs/{id}', { params: { path: { id: run.id } } }));
          stream.setRun(updated); onUpdate(updated);
        }}>{t("run.refreshNotification")}</Action>
      </section>}
      <RunArtifacts runId={run.id} version={`${run.status}/${events.filter(event => event.type === 'artifact_created').length}`} />
      <ErrorNotice error={stream.error} />
      <footer className="actions">
        <Button className="button" onClick={onExpand}>
          <Glyph name="file" size={14} />
          {expanded ? t("run.hideDetails") : t("run.viewDetails")}
        </Button>
        {(running || stream.error !== undefined) && stream.state && (
          <small role="status">{stream.state}</small>
        )}
        {!!stream.error && (
          <Button className="button" onClick={stream.retry}>
            {t("run.reconnect")}
          </Button>
        )}
        {running && (
          <Action
            dangerous
            onClick={async () => {
              stream.setRun(
                result(
                  await api.client.POST("/v1/runs/{id}/cancel", {
                    params: { path: { id: run.id } },
                  }),
                ),
              );
            }}
          >
            {t("run.cancel")}
          </Action>
        )}
        {run.usage && (
          <small>
            {run.usage.inputTokens + run.usage.outputTokens} tokens
            {run.usage.estimated ? t("run.estimated") : ""}
          </small>
        )}
      </footer>
      {expanded && (
        <details open>
          <summary>{t("run.facts")}</summary>
          <RunEvidence events={events}/>
          <pre>
            {formatJson({
              id: run.id,
              source:run.source,applicationId:run.applicationId,externalUserId:run.externalUserId,externalSessionId:run.externalSessionId,
              instanceId: run.instanceId,
              sessionId: run.sessionId,
              revision: run.revision,
              connectionId: run.connectionId,
              credentialRevision: run.credentialRevision,
              status: run.status,
              resources: run.resources,
              output: run.output,
              decision: run.decision,
              approvalMode: run.approvalMode,
            })}
          </pre>
          <details>
            <summary>{t("run.events", { count: events.length })}</summary>
            <pre>{formatJson(events)}</pre>
          </details>
        </details>
      )}
    </article>
  );
}

function RunToolEvent({ event, run, names }: { event: RunEvent; run: Run; names: Map<string, string> }) {
  const data = schemaRecord(event.data), call = schemaRecord(data.toolCall);
  const name = String(data.toolName ?? call.toolName ?? names.get(String(data.toolCallId)) ?? 'tool');
  const projection = { sessionId: run.sessionId, event: event.data as AgentEvent };
  return <ExtensionRenderer kind="tool" match={name} projection={projection} fallback={
    <ExtensionRenderer kind="message" match="tool" projection={projection} fallback={
      <ToolEventDetails event={event} tool={findToolDescriptor(run.toolDescriptors, name)} name={name} />
    } />
  } />;
}

function RunInteractionCard({
  runId,
  resources,
  environment,
  tools,
  events,
  interaction,
  onAnswered,
}: {
  runId: string;
  resources: NonNullable<Run["resources"]>;
  environment: Run["environment"];
  tools: Run["toolDescriptors"];
  events: readonly RunEvent[];
  interaction: RunInteraction;
  onAnswered(run: Run): void;
}) {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [response, setResponse] = useState(""),
    [submitted, setSubmitted] = useState(false),
    [error, setError] = useState<unknown>();
  const [now, setNow] = useState(Date.now());
  const storage = interaction.kind === "approval" && !!interaction.context?.artifactCallId;
  const review = useMemo(() => storage && interaction.context
    ? artifactReview(events, interaction.context) : undefined, [storage, events, interaction.context]);
  const bindings = storage ? [] : approvalBindings(resources);
  const targets = useRemote(JSON.stringify(bindings), (signal) =>
    Promise.all(
      bindings.map(async (binding) =>
        approvalTarget(
          binding,
          result(
            await api.client.GET("/v1/tool-connections/{id}", {
              signal,
              params: { path: { id: binding.id } },
            }),
          ),
        ),
      ),
    ),
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const expired = now >= interaction.expiresAt;
  const tool = findToolDescriptor(tools, interaction.context?.toolName ?? "");
  const canApprove = storage ? !!review : !!targets.data;
  const answer = async (value: string) => {
    if (
      submitted ||
      expired ||
      (interaction.kind === "approval" && value === "yes" && !canApprove)
    )
      return;
    setSubmitted(true);
    setError(undefined);
    try {
      onAnswered(
        result(
          await api.client.POST("/v1/runs/{id}/answer", {
            params: { path: { id: runId } },
            body: { requestId: interaction.requestId, response: value },
          }),
        ),
      );
    } catch (error) {
      setError(error);
      setSubmitted(false);
    }
  };
  return (
    <section
      className="notice run-interaction"
      aria-label={interaction.kind === "approval" ? t("approval.approval") : t("approval.answer")}
    >
      <div className="review-title">
        <h3>
          <Glyph name="review" size={20} />
          {interaction.kind === "approval"
            ? t("approval.needApproval")
            : t("approval.needAnswer")}
        </h3>
        <span>
          <Glyph name="clock" size={15} />
          {expired
            ? t("approval.expired")
            : t("approval.deadline", { time: new Date(interaction.expiresAt).toLocaleTimeString(locale) })}
        </span>
      </div>
      {storage ? (
        <>
          <h4>{interaction.context?.toolName === "save_project" ? t("approval.saveProject") : t("approval.saveFile")}</h4>
          <p>{t("approval.storageInfo")}</p>
          {!review ? <p role="alert">{t("approval.incomplete")}</p>
            : review.kind === "project" ? <ProjectFiles input={review.input} />
            : <details><summary><strong>{review.name}</strong> · {review.mediaType}</summary><pre>{review.content}</pre></details>}
          <details><summary>{t("approval.native")}{review?.truncated && t("approval.truncated")}</summary>
            <pre className="prose-pre">{interaction.prompt}</pre>
          </details>
        </>
      ) : interaction.kind === "approval" && tool ? (
        <>
          <ToolSummary tool={tool} />
          <small>
            {tool.pluginId} · {tool.version}
          </small>
          <details>
            <summary>{t("approval.native")}</summary>
            <pre className="prose-pre">{interaction.prompt}</pre>
          </details>
        </>
      ) : (
        <pre className="prose-pre">{interaction.prompt}</pre>
      )}
      {!storage && interaction.kind === "approval" && (
        <>
          <h4>{t("approval.targets")}</h4>
          <p className="hint">
            {t("approval.targetHint")}
          </p>
          {!targets.data ? (
            <Loading error={targets.error} retry={targets.reload} />
          ) : targets.data.length ? (
            <ul>
              {targets.data.map((target) => (
                <li key={`${target.id}@${target.revision}`}>
                  {target.name} · {target.origin} · v{target.revision}
                  <small> · {target.id}</small>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t("approval.noTargets")}</p>
          )}
          {environment && (
            <p>
              {t("approval.environment", { id: environment.id, revision: environment.revision })}
            </p>
          )}
        </>
      )}
      {!storage && interaction.context && (
        <>
          <p>
            {t("approval.toolDetails", { name: interaction.context.toolName ?? t("approval.notProvided"), effects: interaction.context.sideEffects ?? t("approval.notProvided") })} ·{" "}
            {toolRiskLabel(interaction.context.sideEffects, locale)}
          </p>
          <h4>{t("approval.parameters")}</h4>
          <ToolParameters
            input={interaction.context.inputPreview}
            tool={tool}
          />
        </>
      )}
      <p className="review-warning">
        {expired
          ? t("approval.expiredWarning")
          : t("approval.warning")}
        {!storage && interaction.kind === "approval" &&
          t("approval.scopeWarning")}
      </p>
      {interaction.kind === "approval" ? (
        <div className="actions">
          <Button
            className="button danger"
            disabled={submitted || expired}
            onClick={() => void answer("no")}
          >
            {t("approval.deny")}
          </Button>
          <Button
            className="button primary"
            disabled={submitted || expired || !canApprove}
            onClick={() => void answer("yes")}
          >
            <Glyph name="check" size={16} />
            {t("approval.approve")}
          </Button>
        </div>
      ) : (
        <Form label={t("approval.submit")} submit={() => answer(response)}>
          <Field label={t("approval.response")}>
            {interaction.allowedResponses?.length ? (
              <Select
                value={response}
                required
                disabled={submitted || expired}
                onChange={(e) => setResponse(e.target.value)}
              >
                <option value="">{t("approval.select")}</option>
                {interaction.allowedResponses.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            ) : (
              <Textarea
                required
                disabled={submitted || expired}
                maxLength={4096}
                value={response}
                onChange={(e) => setResponse(e.target.value)}
              />
            )}
          </Field>
        </Form>
      )}
      {submitted && <p role="status">{t("approval.submitted")}</p>}
      <ErrorNotice error={error} />
    </section>
  );
}

function RunEvidence({ events }: { events: readonly RunEvent[] }) {
  const { t, locale } = useLanguage();
  const types: Record<string, string> = {
    model_request: t("evidence.request"),
    model_response: t("evidence.response"),
    model_usage: t("evidence.usage"),
    interaction_answer_submitted: t("evidence.submitted"),
    interaction_answered: t("evidence.accepted"),
  };
  const records = events.filter((event) => Object.hasOwn(types, event.type));
  if (!records.length) return null;
  return (
    <section className="run-evidence">
      <h3>{t("evidence.title")}</h3>
      <p className="hint">{t("evidence.hint")}</p>
      {records.map((event) => {
        const data = schemaRecord(event.data);
        const text =
          event.type === "model_usage"
            ? [
                typeof data.inputTokens === "number"
                  ? t("evidence.input", { count: data.inputTokens.toLocaleString(locale) })
                  : null,
                typeof data.outputTokens === "number"
                  ? t("evidence.output", { count: data.outputTokens.toLocaleString(locale) })
                  : null,
                data.estimated ? t("evidence.estimated") : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : event.type.startsWith("interaction_")
              ? [data.actorId, data.requestId, data.response]
                  .filter((v) => typeof v === "string")
                  .join(" · ")
              : data.model;
        return (
          <details key={event.sequence}>
            <summary>
              {new Date(event.timestamp).toLocaleString(locale)} · {types[event.type]}{" "}
              {typeof text === "string" ? text : ""}
            </summary>
            <pre>{formatJson(event.data)}</pre>
          </details>
        );
      })}
    </section>
  );
}
