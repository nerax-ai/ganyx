import React, {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  authResponseSchema,
  loginSchema,
  registerSchema,
  type User,
} from "@ganyx/contracts";
import { createApi, result, RequestError, type Api } from "./api";
import { Button, Field, Form, Input, ErrorNotice } from "./ui";
import { SessionContext } from "./session";
import { parseRoute } from "./run-state";
import { AgentsPage, AgentDetail } from "./agents";
import { ConnectionsPage, AccessPage, SettingsPage } from "./connections";
import { ResourcesPage, ResourceDetail } from "./resources";
import { Glyph, Mark, SignalArt, type GlyphName } from "./glyph";
import "virtual:uno.css";
import "./style.css";
import { LanguagePicker, LanguageProvider, useLanguage } from "./language";

const RunsPage = lazy(() =>
  import("./runs").then((module) => ({ default: module.RunsPage })),
);

const ApplicationsPage = lazy(() => import("./applications"));
const HistoryPage = lazy(() => import("./history"));

const AdministrationPage = lazy(() => import("./administration"));
function Brand() {
  return (
    <a href="#/runs" className="brand" aria-label="ganyx">
      <Mark />
      ganyx
    </a>
  );
}

function App() {
  const { t } = useLanguage();
  const [user, setUser] = useState<User>(),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<unknown>(),
    [attempt, setAttempt] = useState(0);
  const api = useMemo(() => createApi(() => setUser(undefined)), []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    void api.client
      .GET("/v1/auth/me", { signal: controller.signal })
      .then((value) => {
        const response = authResponseSchema.parse(result(value));
        if (!controller.signal.aborted) {
          api.setCsrf(response.csrfToken);
          document.title = response.platformTitle ?? "Ganyx";
          setUser(response.user);
        }
      })
      .catch((error) => {
        if (
          !controller.signal.aborted &&
          !(error instanceof RequestError && error.status === 401)
        )
          setError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, attempt]);
  if (loading)
    return (
      <main className="auth-page">
        <p role="status">{t("shell.restoringSession")}</p>
      </main>
    );
  if (!user)
    return (
      <LanguageProvider>
      <Auth
        api={api}
        error={error}
        retry={() => setAttempt((v) => v + 1)}
        onLogin={(value) => {
          window.location.hash = "#/runs";
          setUser(value);
        }}
      />
      </LanguageProvider>
    );
  return (
    <LanguageProvider key={user.id} userId={user.id}>
    <SessionContext.Provider value={{ api, user }}>
      <Workspace
        key={user.id}
        user={user}
        logout={async () => {
          result(await api.client.POST("/v1/auth/logout"));
          api.clear();
          setUser(undefined);
        }}
      />
    </SessionContext.Provider>
    </LanguageProvider>
  );
}

function Auth({
  api,
  error,
  retry,
  onLogin,
}: {
  api: Api;
  error?: unknown;
  retry(): void;
  onLogin(user: User): void;
}) {
  const { t } = useLanguage();
  const [register, setRegister] = useState(false),
    [username, setUsername] = useState(""),
    [password, setPassword] = useState("");
  return (
    <main className="auth-page sign-in">
      <aside className="auth-art" aria-hidden="true">
        <div className="brand">
          <Mark />
          ganyx
        </div>
        <SignalArt />
        <div className="art-caption">
          GANYX <span>/</span> AGENT WORKSPACE
        </div>
      </aside>
      <section className="auth-card">
        <Brand />
        <LanguagePicker />
        <h1>{register ? t("shell.createWorkspace") : t("shell.welcomeBack")}</h1>
        <p className="muted">
          {register
            ? t("shell.registerHelp")
            : t("shell.signInHelp")}
        </p>
        <ErrorNotice error={error} />
        {error ? (
          <Button className="button" onClick={retry}>
            {t("shell.reconnect")}
          </Button>
        ) : null}
        <Form
          key={String(register)}
          label={register ? t("shell.registerAndSignIn") : t("shell.signIn")}
          submit={async () => {
            try {
              if (register)
                result(
                  await api.client.POST("/v1/auth/register", {
                    body: registerSchema.parse({ username, password }),
                  }),
                );
              const response = authResponseSchema.parse(
                result(
                  await api.client.POST("/v1/auth/login", {
                    body: loginSchema.parse({
                      username,
                      password,
                      mode: "cookie",
                    }),
                  }),
                ),
              );
              api.setCsrf(response.csrfToken);
              document.title = response.platformTitle ?? "Ganyx";
              onLogin(response.user);
            } finally {
              setPassword("");
            }
          }}
        >
          <Field label={t("shell.username")}>
            <Input
              autoComplete="username"
              required
              pattern={"[a-zA-Z0-9][a-zA-Z0-9._\\-]{1,63}"}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          <Field
            label={t("shell.password")}
            hint={
              register ? t("shell.passwordHelp") : undefined
            }
          >
            <Input
              type="password"
              autoComplete={register ? "new-password" : "current-password"}
              required
              minLength={register ? 12 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        </Form>
        <Button
          className="link-button"
          onClick={() => {
            setRegister((v) => !v);
            setPassword("");
          }}
        >
          {register ? t("shell.alreadyHaveAccount") : t("shell.createAccount")}
        </Button>
      </section>
    </main>
  );
}

function Workspace({ user, logout }: { user: User; logout(): Promise<void> }) {
  const { t } = useLanguage();
  const adminNav: readonly {
    id: string;
    label: string;
    icon: GlyphName;
    group?: string;
  }[] = [
    { id: "overview", label: t("shell.platformOverview"), icon: "overview", group: t("shell.platformAdministration") },
    { id: "models", label: t("shell.platformModels"), icon: "layers" },
    { id: "users", label: t("shell.userAdministration"), icon: "team" },
    { id: "inventory", label: t("shell.resourcesAndApplications"), icon: "resources" },
    { id: "settings", label: t("shell.systemSettings"), icon: "settings", group: t("shell.system") },
    { id: "audit", label: t("shell.administrationAudit"), icon: "history" },
  ];
  const navigation = [
    ["runs", t("shell.sessions"), t("shell.workspace")],
    ["applications", t("shell.applications")],
    ["history", t("shell.runHistory")],
    ["agents", t("shell.myAgents"), t("shell.agents")],
    ["discover", t("shell.discover")],
    ["resources", t("shell.resources"), t("shell.integrations")],
    ["connections", t("shell.connections")],
    ["access", t("shell.access")],
    ["settings", t("shell.settings")],
  ] as const;

  const [hash, setHash] = useState(window.location.hash),
    [menuOpen, setMenuOpen] = useState(false),
    [compact, setCompact] = useState(false),
    [logoutError, setLogoutError] = useState<unknown>();
  useEffect(() => {
    const change = () => {
      setHash(window.location.hash);
      setMenuOpen(false);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const [drafts] = useState(() => new Map<string, import("./runs").Draft>());
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [menuOpen]);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRoot = useRef<HTMLDivElement>(null),
    accountTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!accountOpen) return;
    const click = (event: PointerEvent) => {
      if (!accountRoot.current?.contains(event.target as Node))
        setAccountOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAccountOpen(false);
        accountTrigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", click);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", click);
      document.removeEventListener("keydown", key);
    };
  }, [accountOpen]);
  useEffect(() => setAccountOpen(false), [hash]);
  const closeMenus = () => {
    setAccountOpen(false);
    setMenuOpen(false);
  };
  const route = parseRoute(hash);
  const isAdmin = user.role === "admin";
  const activeAdmin = route.page === "admin" && isAdmin;
  const adminTab =
    adminNav.find((item) => item.id === route.id) ?? adminNav[0]!;
  const links = activeAdmin
    ? adminNav.map((item) => ({ ...item, href: "#/admin/" + item.id }))
    : navigation.map(([id, label, group]) => ({
        id,
        label,
        group,
        href: "#/" + id,
        icon: id,
      }));
  const section = route.page === "resource" ? "resources" : route.page;
  let content;
  switch (route.page) {
    case "agents":
      content = route.id ? <AgentDetail id={route.id} /> : <AgentsPage />;
      break;
    case "discover":
      content = <AgentsPage discover />;
      break;
    case "resources":
      content = <ResourcesPage />;
      break;
    case "resource":
      content = route.id ? <ResourceDetail id={route.id} /> : <ResourcesPage />;
      break;
    case "connections":
      content = <ConnectionsPage />;
      break;
    case "access":
      content = <AccessPage />;
      break;
    case "profile":
      content = (
        <section className="profile">
          <span className="avatar">{user.username[0]?.toUpperCase()}</span>
          <h1>{user.username}</h1>
          <p>{isAdmin ? t("shell.platformAdministrator") : t("shell.regularUser")}</p>
          <dl>
            <dt>{t("shell.personalSpace")}</dt>
            <dd>
              <code>{user.spaceId}</code>
            </dd>
          </dl>
          <div className="actions">
            <a href="#/settings" className="button">
              <Glyph name="settings" />
              {t("shell.personalSettings")}
            </a>
            {isAdmin && (
              <a href="#/admin/overview" className="button primary">
                {t("shell.platformAdministration")}
                <Glyph name="arrow" />
              </a>
            )}
          </div>
        </section>
      );
      break;
    case "admin":
      content = isAdmin ? (
        <AdministrationPage tab={adminTab.id} query={route.query} />
      ) : (
        <section className="empty">
          <h1>{t("shell.adminRequired")}</h1>
          <a href="#/runs">{t("shell.backToWorkspace")}</a>
        </section>
      );
      break;
    case "settings":
      content = <SettingsPage />;
      break;
    case "applications":
      content = <ApplicationsPage id={route.id} query={route.query} />;
      break;
    case "history":
      content = <HistoryPage />;
      break;
    case "runs":
      content = <RunsPage query={route.query} drafts={drafts} />;
      break;
    default:
      content = (
        <section className="empty">
          <h1>{t("shell.pageNotFound")}</h1>
          <a href="#/agents">{t("shell.backToAgents")}</a>
        </section>
      );
  }
  return (
    <div
      className="workspace"
      data-page={section}
      data-compact={compact}
      data-admin={activeAdmin ? adminTab.id : undefined}
    >
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
      >
        {t("shell.skipToContent")}
      </a>
      {menuOpen && (
        <button
          aria-label={t("shell.closeNavigation")}
          className="menu-shade"
          onClick={() => setMenuOpen(false)}
        />
      )}
      <aside className={`sidebar ${menuOpen ? "is-open" : ""}`}>
        <div className="sidebar-head">
          <Brand />
          <Button
            className="fold-navigation"
            aria-label={compact ? t("shell.expandSidebar") : t("shell.collapseSidebar")}
            title={compact ? t("shell.expandSidebar") : t("shell.collapseSidebar")}
            aria-expanded={!compact}
            onClick={() => setCompact(!compact)}
          >
            <Glyph name="fold" size={17} />
          </Button>
        </div>
        <nav aria-label={t("shell.mainNavigation")} onClick={() => setMenuOpen(false)}>
          {activeAdmin && (
            <a href="#/runs" aria-label={t("shell.backToWorkspace")} title={t("shell.backToWorkspace")}>
              <Glyph name="back" />
              <span>{t("shell.backToWorkspace")}</span>
            </a>
          )}
          {links.map(({ id, label, group, href, icon }) => (
            <React.Fragment key={id}>
              {group && <small className="nav-section">{group}</small>}
              <a
                href={href}
                aria-current={
                  (activeAdmin ? adminTab.id : section) === id
                    ? "page"
                    : undefined
                }
                title={label}
                aria-label={label}
              >
                <Glyph name={icon} size={19} />
                <span>{label}</span>
              </a>
            </React.Fragment>
          ))}
        </nav>
        <a
          className="api-docs"
          href="/openapi.json"
          target="_blank"
          rel="noreferrer"
          aria-label={t("shell.apiContract")}
          title={t("shell.apiContract")}
        >
          <Glyph name="code" />
          <span>{t("shell.apiContract")}</span>
          <Glyph name="external" size={15} />
        </a>
        <footer>
          <div className="account-switch" ref={accountRoot}>
            <Button
              className="identity account-trigger"
              aria-label={t("shell.accountMenu")}
              aria-expanded={accountOpen}
              aria-controls="account-actions"
              ref={accountTrigger}
              onClick={() => setAccountOpen((value) => !value)}
            >
              <span className="avatar">{user.username[0]?.toUpperCase()}</span>
              <span>
                {user.username}
                <small>{activeAdmin ? t("shell.adminMode") : t("shell.personalSpace")}</small>
              </span>
              <span aria-hidden="true" className="account-caret">
                <Glyph name="switch" size={16} />
              </span>
            </Button>
            {accountOpen && (
              <div
                className="account-popover"
                id="account-actions"
                aria-label={t("shell.accountActions")}
              >
                <LanguagePicker />
                <a href="#/profile" onClick={closeMenus}>
                  <Glyph name="person" />
                  {t("shell.profile")}
                </a>
                <a href="#/settings" onClick={closeMenus}>
                  <Glyph name="settings" />
                  {t("shell.personalSettings")}
                </a>
                <a href="#/access" onClick={closeMenus}>
                  <Glyph name="key" />
                  {t("shell.tokensAndAccess")}
                </a>
                {isAdmin && (
                  <a
                    href={activeAdmin ? "#/runs" : "#/admin/overview"}
                    onClick={closeMenus}
                  >
                    <Glyph name="review" />
                    {activeAdmin ? t("shell.backToWorkspace") : t("shell.platformAdministration")}
                  </a>
                )}
                <Button
                  onClick={() => {
                    setLogoutError(undefined);
                    void logout().catch(setLogoutError);
                  }}
                >
                  <Glyph name="logout" />
                  {t("shell.signOut")}
                </Button>
              </div>
            )}
          </div>
          <ErrorNotice error={logoutError} />
        </footer>
      </aside>
      <div className="workspace-main">
        <header className="topbar">
          <Button
            className="button mobile-toggle"
            aria-expanded={menuOpen}
            aria-label={t("shell.toggleNavigation")}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Glyph name="menu" />
          </Button>
          <div className="breadcrumb">
            {section === "runs" ? (
              <Brand />
            ) : (
              <>
                <span>{activeAdmin ? t("shell.platformAdministration") : t("shell.personalWorkspace")}</span>
                <span>/</span>
                <strong>
                  {activeAdmin
                    ? adminTab.label
                    : section === "profile"
                      ? t("shell.profile")
                      : navigation.find(([page]) => page === section)?.[1]}
                </strong>
              </>
            )}
          </div>
          <a className="top-account" href="#/profile" aria-label={t("shell.viewProfile")}>
            <Glyph name={activeAdmin ? "review" : "person"} size={15} />
            {activeAdmin ? t("shell.platformAdministrator") : user.username}
          </a>
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className={
            route.page === "runs" ? "main-content run-content" : "main-content"
          }
          key={`${route.page}/${route.id ?? ""}`}
        >
          <Suspense fallback={<p role="status" className="empty">{t("shell.loadingPage")}</p>}>
            {content}
          </Suspense>
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
