import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  WebExtensionRuntime,
  type WebMount,
  type WebUiContribution,
  type WebUiSnapshot,
} from "@cortx/client/web-extension";
import type { UiProjection } from "@cortx/sdk/ui";
import { useSession } from "./session";
import { useLanguage } from "./language";
import { LocalizedError } from "./i18n";
import { result } from "./api";
import { Action, Button, ErrorNotice, Field, Input } from "./ui";

const empty: WebUiSnapshot = {
  connected: false,
  items: [],
  commands: [],
  diagnostics: [],
};
const emptySnapshot = () => empty,
  emptySubscribe = () => () => {};
const Context = createContext<{
  runtime?: WebExtensionRuntime;
  snapshot: WebUiSnapshot;
  sessionId?: string;
  error?: unknown;
  retry(): void;
}>({ snapshot: empty, retry() {} });

export function InstanceExtensionHost({
  instanceId,
  sessionId,
  children,
}: {
  instanceId?: string;
  sessionId?: string;
  children: ReactNode;
}) {
  const { api } = useSession(),
    [attempt, setAttempt] = useState(0),
    [state, setState] = useState<{
      instanceId: string;
      api: typeof api;
      runtime: WebExtensionRuntime;
    }>(),
    [error, setError] = useState<unknown>();
  const runtime =
    state && state.instanceId === instanceId && state.api === api
      ? state.runtime
      : undefined;
  useEffect(() => {
    if (!instanceId) {
      setState(undefined);
      return;
    }
    const controller = new AbortController(),
      hosts = new Set<WebExtensionRuntime>();
    let current: { id: string; runtime: WebExtensionRuntime } | undefined,
      unsubscribe: (() => void) | undefined,
      checking = false;
    const visible = () =>
      document.visibilityState !== "hidden" && navigator.onLine;
    const discover = async () => {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const host = result(
          await api.client.GET("/v1/instances/{id}/ui", {
            signal: controller.signal,
            params: { path: { id: instanceId } },
          }),
        );
        if (controller.signal.aborted || current?.id === host.id) return;
        unsubscribe?.();
        if (current) {
          const previous = current.runtime;
          void previous
            .close()
            .then(() => hosts.delete(previous))
            .catch(() => undefined);
        }
        const next = new WebExtensionRuntime(
          { apiKey: "", baseUrl: "", fetch: api.transport },
          instanceId,
          {
            basePath: host.basePath,
            configurePath: `${host.basePath}/configure`,
          },
        );
        hosts.add(next);
        current = { id: host.id, runtime: next };
        let connected = false;
        unsubscribe = next.subscribe(() => {
          const snapshot = next.getSnapshot();
          if (snapshot.connected) connected = true;
          else if (connected && visible()) {
            connected = false;
            void discover();
          }
        });
        setError(undefined);
        setState({ instanceId, api, runtime: next });
        next.setLiveUpdates(visible());
        next.start();
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(error);
          setState(undefined);
          if (current) void current.runtime.close().catch(() => undefined);
        }
      } finally {
        checking = false;
      }
    };
    const visibility = () => current?.runtime.setLiveUpdates(visible());
    setError(undefined);
    setState(undefined);
    void discover();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", visibility);
    window.addEventListener("offline", visibility);
    return () => {
      controller.abort();
      unsubscribe?.();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", visibility);
      window.removeEventListener("offline", visibility);
      for (const host of hosts) void host.close().catch(() => undefined);
    };
  }, [api, instanceId, attempt]);
  useEffect(() => runtime?.setProjection({ sessionId }), [runtime, sessionId]);
  const snapshot = useSyncExternalStore(
    runtime?.subscribe ?? emptySubscribe,
    runtime?.getSnapshot ?? emptySnapshot,
    emptySnapshot,
  );
  return (
    <Context.Provider
      value={{
        runtime,
        snapshot,
        sessionId,
        error,
        retry: () => setAttempt((v) => v + 1),
      }}
    >
      {children}
    </Context.Provider>
  );
}
function ExtensionContent({
  contribution,
  projection,
  fallback,
}: {
  contribution: WebUiContribution;
  projection?: UiProjection;
  fallback?: ReactNode;
}) {
  const { runtime, sessionId } = useContext(Context),
    element = useRef<HTMLDivElement>(null),
    mount = useRef<WebMount | undefined>(undefined),
    latest = useRef<UiProjection>({});
  const [failed, setFailed] = useState(false),
    sessionKey = contribution.item.scope === "session" ? sessionId : undefined;
  latest.current = { sessionId, ...projection };
  useEffect(() => {
    if (!runtime || !element.current) return;
    let disposed = false;
    const root = document.createElement("div"),
      lifetime = new AbortController();
    element.current.append(root);
    setFailed(false);
    void runtime
      .mount(
        contribution,
        root,
        latest.current,
        () => {
          if (!disposed) setFailed(true);
        },
        lifetime.signal,
      )
      .then((value) => {
        if (disposed) {
          void Promise.resolve(value.dispose()).catch(() => undefined);
          return;
        }
        mount.current = value;
        void Promise.resolve(value.update?.(latest.current)).catch(() => {
          if (!disposed) setFailed(true);
        });
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      lifetime.abort();
      root.remove();
      const value = mount.current;
      mount.current = undefined;
      if (value) void Promise.resolve(value.dispose()).catch(() => undefined);
    };
  }, [runtime, contribution, sessionKey]);
  useEffect(() => {
    const value = mount.current;
    if (value)
      void Promise.resolve(value.update?.(latest.current)).catch(() =>
        setFailed(true),
      );
  }, [projection, sessionId]);
  return (
    <>
      <div ref={element} hidden={failed} data-extension={contribution.key} />
      {failed && fallback}
    </>
  );
}
export function ExtensionRenderer({
  kind,
  match,
  projection,
  fallback,
}: {
  kind: "message" | "tool";
  match: string;
  projection: UiProjection;
  fallback: ReactNode;
}) {
  const { snapshot, sessionId } = useContext(Context);
  const contribution = snapshot.connected
    ? snapshot.items.find(
        (candidate) =>
          candidate.item.kind === kind &&
          "match" in candidate.item &&
          candidate.item.match === match &&
          (candidate.item.scope !== "session" ||
            (!!sessionId && projection.sessionId === sessionId)),
      )
    : undefined;
  return contribution ? (
    <ExtensionContent
      contribution={contribution}
      projection={projection}
      fallback={fallback}
    />
  ) : (
    fallback
  );
}
export function ExtensionAreas({
  kind,
}: {
  kind: "view" | "panel" | "settings";
}) {
  const { t } = useLanguage();
  const { snapshot, sessionId } = useContext(Context);
  return (
    <>
      {snapshot.connected &&
        snapshot.items
          .filter(
            (item) =>
              item.item.kind === kind &&
              (item.item.scope !== "session" || sessionId),
          )
          .map((item) => (
            <section className="card extension-area" key={item.key}>
              <h2>{item.item.title}</h2>
              <ExtensionContent
                contribution={item}
                fallback={
                  <p role="alert">{t("extension.unavailable")}</p>
                }
              />
            </section>
          ))}
    </>
  );
}
export function ExtensionControls() {
  const { t } = useLanguage();
  const { snapshot, runtime, error, retry } = useContext(Context);
  if (
    !error &&
    !snapshot.items.length &&
    !snapshot.commands.length &&
    !snapshot.diagnostics.length
  )
    return null;
  return (
    <details className="extension-controls">
      <summary>{t("extension.title")}{snapshot.connected ? "" : t("extension.disconnected")}</summary>
      <ErrorNotice error={error} />
      {!snapshot.connected && (
        <Button className="button" onClick={retry}>
          {t("extension.reconnect")}
        </Button>
      )}
      {snapshot.commands.map((command) => (
        <Command
          key={`${command.owner}/${command.contributionId}/${command.generation}`}
          runtime={runtime}
          command={command}
          connected={snapshot.connected}
        />
      ))}
      {snapshot.diagnostics.map((diagnostic, index) => (
        <p role="status" key={index}>
          {diagnostic.owner}：{diagnostic.message}
        </p>
      ))}
      <ExtensionAreas kind="settings" />
    </details>
  );
}
function Command({
  runtime,
  command,
  connected,
}: {
  runtime?: WebExtensionRuntime;
  command: WebUiSnapshot["commands"][number];
  connected: boolean;
}) {
  const { t } = useLanguage();
  const [args, setArgs] = useState(""),
    active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), [runtime]);
  return (
    <div className="command-row">
      <Field label={t("extension.parameters", { name: command.name })} hint={command.description}>
        <Input
          value={args}
          maxLength={8192}
          onChange={(e) => setArgs(e.target.value)}
        />
      </Field>
      <Action
        disabled={!connected}
        onClick={async () => {
          if (!runtime) throw new LocalizedError("error.extensionDisconnected");
          const controller = new AbortController();
          active.current = controller;
          try {
            await runtime.command(command, args, controller.signal);
          } finally {
            if (active.current === controller) active.current = undefined;
          }
        }}
      >
        {command.name}
      </Action>
    </div>
  );
}
