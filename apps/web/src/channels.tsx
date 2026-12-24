import { useState } from "react";
import {
  createChannelSchema,
  updateChannelSchema,
  createChannelPairingSchema,
  bindGiteaSchema,
  type Channel,
} from "@ganyx/contracts";
import { collectPages, result } from "./api";
import { useSession } from "./session";
import { useLanguage } from "./language";
import {
  Action,
  Button,
  Check,
  Confirm,
  Empty,
  Field,
  Form,
  Input,
  Loading,
  Pager,
  Select,
  useRemote,
} from "./ui";

export function ChannelsAccess() {
  const { api } = useSession();
  const { t } = useLanguage();
  const [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState("new");
  const channels = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/channels", {
        signal,
        params: { query: { cursor } },
      }),
    ),
  );
  const current = useRemote(selected, async (signal) =>
    selected === "new"
      ? null
      : result(
          await api.client.GET("/v1/channels/{id}", {
            signal,
            params: { path: { id: selected } },
          }),
        ),
  );
  return (
    <>
      <p className="muted">
        {t("channels.intro")}
      </p>
      <div className="detail-grid">
        <section className="card">
          <div className="page-title">
            <h2>{t("channels.myChannels")}</h2>
            <Button className="button" onClick={() => setSelected("new")}>
              {t("channels.add")}
            </Button>
          </div>
          {!channels.data ? (
            <Loading error={channels.error} retry={channels.reload} />
          ) : (
            <>
              {channels.data.items.map((channel) => (
                <Button
                  key={channel.id}
                  className={`select-row ${selected === channel.id ? "selected" : ""}`}
                  onClick={() => setSelected(channel.id)}
                >
                  <span>
                    {channel.name}
                    <small>{channel.id}</small>
                  </span>
                  <span>{channel.enabled ? t("channels.enabled") : t("channels.disabled")}</span>
                </Button>
              ))}
              {!channels.data.items.length && (
                <Empty>
                  {t("channels.emptyChannels")}
                </Empty>
              )}
              <Pager
                nextCursor={channels.data.nextCursor}
                onNext={setCursor}
                onReset={() => setCursor(undefined)}
              />
            </>
          )}
        </section>
        <section className="card">
          <h2>{selected === "new" ? t("channels.new") : t("channels.edit")}</h2>
          {selected !== "new" && !current.data ? (
            <Loading error={current.error} retry={current.reload} />
          ) : (
            <ChannelEditor
              key={selected}
              initial={current.data ?? undefined}
              onSaved={(channel) => {
                setSelected(channel.id);
                channels.reload();
              }}
            />
          )}
        </section>
      </div>
      <div className="detail-grid">
        <PairingForm />
        <Bindings />
      </div>
    </>
  );
}

function ChannelEditor({
  initial,
  onSaved,
}: {
  initial?: Channel;
  onSaved(channel: Channel): void;
}) {
  const { api } = useSession();
  const { t } = useLanguage();
  const [name, setName] = useState(initial?.name ?? ""),
    [secret, setSecret] = useState(""),
    [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [adapter, setAdapter] = useState<Channel['adapter']>(
      initial?.adapter ?? "generic",
    ),
    [teamId, setTeam] = useState(initial?.slack?.teamId ?? ""),
    [botUserId, setBotUser] = useState(initial?.slack?.botUserId ?? ""),
    [botToken, setBotToken] = useState("");
  const [giteaOrigin, setGiteaOrigin] = useState(initial?.gitea?.origin ?? ''),
    [repositoryId, setRepositoryId] = useState(String(initial?.gitea?.repositoryId ?? '')),
    [repository, setRepository] = useState(initial?.gitea?.repository ?? ''),
    [events, setEvents] = useState(initial?.gitea?.events.join(',') ?? 'pull_request,issues,issue_comment'),
    [actions, setActions] = useState(initial?.gitea?.actions?.join(',') ?? '');
  return (
    <>
      <Form
        label={initial ? t("channels.save") : t("channels.create")}
        submit={async () => {
          const channel = initial
            ? result(
                await api.client.PATCH("/v1/channels/{id}", {
                  params: { path: { id: initial.id } },
                  body: updateChannelSchema.parse({
                    name,
                    enabled,
                    ...(secret ? { signingSecret: secret } : {}),
                    ...(botToken ? { slackBotToken: botToken } : {}),
                  }),
                }),
              )
            : result(
                await api.client.POST("/v1/channels", {
                  body: createChannelSchema.parse({
                    name,
                    signingSecret: secret,
                    adapter,
                    ...(adapter === "slack"
                      ? { slack: { teamId, botUserId, botToken } }
                      : {}),
                    ...(adapter === 'gitea' ? { gitea: { origin: giteaOrigin, repositoryId: Number(repositoryId), repository,
                      events: events.split(',').map(value => value.trim()), ...(actions.trim() ? { actions: actions.split(',').map(value => value.trim()) } : {}) } } : {}),
                  }),
                }),
              );
          setSecret("");
          setBotToken("");
          onSaved(channel);
        }}
      >
        {!initial && (
          <Field label={t("channels.type")}>
            <Select
              value={adapter}
              onChange={(event) =>
                setAdapter(event.target.value as Channel['adapter'])
              }
            >
              <option value="generic">{t("channels.generic")}</option>
              <option value="slack">Slack</option>
              <option value="gitea">{t("channels.giteaEvents")}</option>
            </Select>
          </Field>
        )}
        <Field label={t("channels.name")}>
          <Input
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label={initial ? t("channels.newSecret") : t("channels.secret")}>
          <Input
            type="password"
            autoComplete="new-password"
            minLength={32}
            maxLength={4096}
            required={!initial}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
        </Field>
        <p className="muted">
          {t("channels.secretHelp")}
        </p>
        {adapter === "slack" && (
          <>
            <Field label={t("channels.slackTeam")}>
              <Input
                required
                readOnly={!!initial}
                value={teamId}
                onChange={(event) => setTeam(event.target.value)}
              />
            </Field>
            <Field label={t("channels.slackBot")}>
              <Input
                required
                readOnly={!!initial}
                value={botUserId}
                onChange={(event) => setBotUser(event.target.value)}
              />
            </Field>
            <Field
              label={
                initial ? t("channels.newToken") : t("channels.slackToken")
              }
            >
              <Input
                type="password"
                autoComplete="new-password"
                required={!initial}
                minLength={20}
                maxLength={4096}
                value={botToken}
                onChange={(event) => setBotToken(event.target.value)}
              />
            </Field>
            <p className="muted">
              {t("channels.slackHelp")}
            </p>
          </>
        )}
        {adapter === 'gitea' && <>
          <Field label={t("channels.giteaOrigin")}><Input required type="url" readOnly={!!initial} value={giteaOrigin} onChange={event => setGiteaOrigin(event.target.value)} /></Field>
          <Field label={t("channels.giteaRepoId")}><Input required type="number" min={1} readOnly={!!initial} value={repositoryId} onChange={event => setRepositoryId(event.target.value)} /></Field>
          <Field label={t("channels.giteaRepo")}><Input required readOnly={!!initial} placeholder="team/service" value={repository} onChange={event => setRepository(event.target.value)} /></Field>
          <Field label={t("channels.giteaTypes")}><Input required readOnly={!!initial} value={events} onChange={event => setEvents(event.target.value)} /></Field>
          <Field label={t("channels.giteaActions")}><Input readOnly={!!initial} placeholder="opened,synchronized" value={actions} onChange={event => setActions(event.target.value)} /></Field>
          <p className="muted">{t("channels.giteaHelp")}</p>
        </>}
        {initial && (
          <>
            <Check label={t("channels.enableChannel")} checked={enabled} onChange={setEnabled} />
            <p className="muted">
              {t("channels.disableHelp")}
            </p>
          </>
        )}
      </Form>
      {initial && (
        <>
          <h3>
            {initial.adapter === "slack" ? "Slack Events API" : initial.adapter === 'gitea' ? 'Gitea Webhook' : t("channels.genericWebhook")}
          </h3>
          <pre>
            {initial.adapter === "slack"
              ? `${window.location.origin}/webhooks/slack/${initial.id}`
              : initial.adapter === 'gitea' ? `${window.location.origin}/webhooks/gitea/${initial.id}`
              : `POST ${window.location.origin}/webhooks/channels/${initial.id}\nx-ganyx-timestamp: <Unix seconds>\nx-ganyx-signature: sha256=<HMAC-SHA256(secret, timestamp + "." + exact JSON body)>`}
          </pre>
          <p className="muted">
            {initial.adapter === "slack"
              ? t("channels.slackWebhookHelp")
              : initial.adapter === 'gitea' ? t("channels.giteaWebhookHelp")
              : t("channels.genericWebhookHelp")}
          </p>
        </>
      )}
    </>
  );
}

function PairingForm() {
  const { api } = useSession();
  const { t, locale } = useLanguage();
  const [channelId, setChannel] = useState(""),
    [instanceId, setInstance] = useState("");
  const [mode, setMode] = useState('chat'), [connectionId, setConnectionId] = useState(''), [linked, setLinked] = useState(false);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number }>();
  const instances = useRemote("pairing-instances", (signal) =>
    collectPages(async (cursor) =>
      result(
        await api.client.GET("/v1/instances", {
          signal,
          params: { query: { cursor, limit: 100 } },
        }),
      ),
    ),
  );
  return (
    <section className="card">
      <h2>{t("channels.pairTitle")}</h2>
      <p>
        {t("channels.pairHelp")}
      </p>
      <Form
        label={mode === 'gitea' ? t("channels.bindGitea") : t("channels.generateCode")}
        submit={async () => {
          setPairing(undefined);
          setLinked(false);
          if (mode === 'gitea') {
            result(await api.client.POST('/v1/channels/{id}/gitea-binding', { params: { path: { id: channelId } }, body: bindGiteaSchema.parse({ instanceId, connectionId }) }));
            setLinked(true);
            return;
          }
          setPairing(
            result(
              await api.client.POST("/v1/channel-pairings", {
                body: createChannelPairingSchema.parse({
                  channelId,
                  instanceId,
                }),
              }),
            ),
          );
        }}
      >
        <Field label={t("channels.method")}><Select value={mode} onChange={event => { setMode(event.target.value); setPairing(undefined); setLinked(false); }}>
          <option value="chat">{t("channels.chatMethod")}</option><option value="gitea">{t("channels.giteaMethod")}</option>
        </Select></Field>
        {mode === 'gitea' && <><Field label={t("channels.connectionId")}><Input required value={connectionId} onChange={event => { setConnectionId(event.target.value); setLinked(false); }} /></Field>
          <p className="muted">{t("channels.connectionHelp")}</p></>}
        <Field label={t("channels.channelId")}>
          <Input
            required
            value={channelId}
            onChange={(event) => {
              setChannel(event.target.value);
              setPairing(undefined);
              setLinked(false);
            }}
          />
        </Field>
        {!instances.data ? (
          <Loading error={instances.error} retry={instances.reload} />
        ) : (
          <Field label={t("channels.instance")}>
            <Select
              required
              value={instanceId}
              onChange={(event) => {
                setInstance(event.target.value);
                setPairing(undefined);
                setLinked(false);
              }}
            >
              <option value="">{t("channels.selectInstance")}</option>
              {instances.data.map((instance) => (
                <option value={instance.id} key={instance.id}>
                  {instance.name} · {instance.id}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </Form>
      {linked && <p role="status">{t("channels.linked")}</p>}
      {pairing && (
        <section className="notice">
          <p>
            {t("channels.pairExpiry", { date: new Date(pairing.expiresAt).toLocaleString(locale) })}
          </p>
          <pre className="secret-input">{pairing.code}</pre>
          <Action onClick={() => navigator.clipboard.writeText(pairing.code)}>
            {t("channels.copyCode")}
          </Action>
          <Button className="button" onClick={() => setPairing(undefined)}>
            {t("channels.closeCode")}
          </Button>
        </section>
      )}
    </section>
  );
}

function Bindings() {
  const { t, locale } = useLanguage();
  const { api } = useSession(),
    [cursor, setCursor] = useState<string>();
  const bindings = useRemote(cursor ?? "", async (signal) =>
    result(
      await api.client.GET("/v1/channel-bindings", {
        signal,
        params: { query: { cursor } },
      }),
    ),
  );
  return (
    <section className="card">
      <div className="page-title">
        <h2>{t("channels.bindings")}</h2>
        <Button className="button" onClick={bindings.reload}>
          {t("channels.refresh")}
        </Button>
      </div>
      {!bindings.data ? (
        <Loading error={bindings.error} retry={bindings.reload} />
      ) : (
        <>
          {bindings.data.items.map((binding) => (
            <div
              className="list-row"
              data-binding-id={binding.id}
              key={binding.id}
            >
              <span>
                <strong>
                  {binding.actor} · {binding.conversation}
                </strong>
                <small>{t("channels.channelLabel", { id: binding.channelId })}</small>
                <small>
                  {t("channels.expiry", { date: new Date(binding.expiresAt).toLocaleString(locale) })}
                </small>
                {binding.delivery && (
                  <small>
                    {t("channels.recentDelivery", { status:
                      {
                        pending: t("channels.pending"),
                        sending: t("channels.sending"),
                        sent: t("channels.sent"),
                        failed: t("channels.failed"),
                        skipped: t("channels.skipped"),
                        uncertain: t("channels.uncertain"),
                      }[binding.delivery.status] })}
                    {binding.delivery.errorCode
                      ? ` (${binding.delivery.errorCode})`
                      : ""}
                  </small>
                )}
                {binding.sessionId && (
                  <a
                    href={`#/runs?instance=${encodeURIComponent(binding.instanceId)}&session=${encodeURIComponent(binding.sessionId)}`}
                  >
                    {t("channels.viewSession")}
                  </a>
                )}
              </span>
              {binding.revoked ? (
                <span>{t("channels.revoked")}</span>
              ) : (
                <>
                  <span>
                    {binding.expiresAt <= Date.now()
                      ? t("channels.expired")
                      : t("channels.bound")}
                  </span>
                  <Confirm
                    title={t("channels.revokeTitle")}
                    description={t("channels.revokeDescription")}
                    onConfirm={async () => {
                      result(
                        await api.client.DELETE("/v1/channel-bindings/{id}", {
                          params: { path: { id: binding.id } },
                        }),
                      );
                      bindings.reload();
                    }}
                  >
                    {t("channels.revoke")}
                  </Confirm>
                </>
              )}
            </div>
          ))}
          {!bindings.data.items.length && (
            <Empty>{t("channels.emptyBindings")}</Empty>
          )}
          <Pager
            nextCursor={bindings.data.nextCursor}
            onNext={setCursor}
            onReset={() => setCursor(undefined)}
          />
        </>
      )}
    </section>
  );
}
