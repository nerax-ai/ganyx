// Invoked by Playwright CLI against an isolated, real Ganyx server. No API mocks.
export async function runBrowserFlows(page, config) {
  const { samples } = config;
  const check = (value, message) => {
    if (!value) throw new Error(message);
  };
  page.setDefaultTimeout(8000);
  const crashes = [];
  page.on("pageerror", (error) => crashes.push(error.message));
  const observed = new Set();
  page.on("response", (response) => {
    if (response.url().includes("/v1/"))
      observed.add(
        `${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`,
      );
  });
  const confirmed = async (method, path, action) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === method &&
          new URL(response.url()).pathname === path,
      ),
      action(),
    ]);
    if (!response.ok())
      throw new Error(
        `${method} ${path} failed: ${response.status()} ${await response.text()}`,
      );
    return response.status() === 204 ? undefined : response.json();
  };
  const confirmDialog = () =>
    page
      .getByRole("dialog")
      .getByRole("button", { name: "Confirm", exact: true })
      .click();
  const textbox = (name) =>
    page.getByRole("textbox", { name, exact: typeof name === "string" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const nav = async (name) => {
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name, exact: true })
      .click();
  };
  const register = async (username) => {
    await button("Create account").click();
    await textbox("Username").fill(username);
    await textbox(/^Password/).fill("synthetic-browser-password");
    await button("Register and sign in").click();
    await page
      .getByRole("heading", { name: "Sessions", exact: true })
      .waitFor();
  };
  const login = async (username) => {
    await textbox("Username").fill(username);
    await textbox("Password").fill("synthetic-browser-password");
    await button("Sign in").click();
    await page.getByRole("navigation", { name: "Main navigation" }).waitFor();
  };
  const connect = async (name) => {
    await nav("Connections");
    await textbox("Connection name").fill(name);
    await page
      .getByRole("combobox", { name: "Protocol", exact: true })
      .selectOption("anthropic");
    await textbox(/^Base URL/).fill(config.toolBaseURL);
    await textbox("Model identifier").fill("browser-model");
    await textbox("API key").fill(config.syntheticApiKey);
    await page.getByRole("checkbox", { name: "tools", exact: true }).check();
    await button("Create connection").click();
    await page
      .getByRole("heading", { name: "Edit connection", exact: true })
      .waitFor();
    check(
      (await textbox("New API key (leave blank to keep unchanged)").inputValue()) === "",
      "saved key must not be returned",
    );
  };
  const connectTool = async (name) => {
    await nav("Connections");
    await page.getByRole("tab", { name: "Tool credentials", exact: true }).click();
    await textbox("Tool connection name").fill(name);
    await textbox(/^Exact origin/).fill(config.toolBaseURL);
    await textbox(/^Credential headers JSON/).fill(
      '{"Authorization":"Bearer synthetic-tool-key"}',
    );
    const connection = await confirmed("POST", "/v1/tool-connections", () =>
      button("Create tool connection").click(),
    );
    await textbox(/^New credential headers JSON/).waitFor();
    check(
      (await textbox(/^New credential headers JSON/).inputValue()) === "",
      "tool secret must not be returned",
    );
    await confirmed("PATCH", `/v1/tool-connections/${connection.id}`, () =>
      button("Save tool connection").click(),
    );
    return connection.id;
  };
  const publishResource = async () => {
    const id = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1));
    await page.getByRole("tab", { name: "Versions and grants" }).click();
    await page
      .getByRole("combobox", { name: "Resource publication visibility", exact: true })
      .selectOption("public");
    await button("Publish resource version").click();
    await page.getByRole("button", { name: "View version", exact: true }).waitFor();
    return id;
  };
  const addResource = async (name, kind) => {
    await nav("Resources");
    await button("New resource").click();
    await textbox("Resource name").fill(name);
    await page
      .getByRole("combobox", { name: "Resource type", exact: true })
      .selectOption(kind);
  };
  const createInstance = async (connection, name = "default") => {
    await page.getByRole("tab", { name: "My instances", exact: true }).click();
    const form = page.locator("section.card").filter({
      has: page.getByRole("heading", { name: "Create my instance", exact: true }),
    });
    await form
      .getByRole("textbox", { name: "Instance name", exact: true })
      .fill(name);
    await form
      .getByRole("combobox", { name: "Model connection", exact: true })
      .selectOption({ label: `${connection} · browser-model` });
    await form
      .getByRole("combobox", { name: "http-status credentials", exact: true })
      .selectOption({
        label: `${connection.replace("-model", "-tools")} · ${config.toolBaseURL}`,
      });
    await form.getByRole("button", { name: "Create instance", exact: true }).click();
    await page
      .getByRole("link", { name: "Open session", exact: true })
      .last()
      .waitFor();
  };
  await button("Sign in").waitFor();
  check(await page.locator("html").getAttribute("lang") === "en", "sign-in must default to English");
  await page.screenshot({path:config.artifactRoot+'/sign-in.png'});
  const selectLanguage = page.locator('select[name=language]');
  await textbox("Username").fill('browser-operator');
  await selectLanguage.focus();
  await page.keyboard.press('c');
  await page.keyboard.press('Tab');
  await page.locator('html[lang="zh-CN"]').waitFor();
  check(await page.locator('input[autocomplete="username"]').inputValue() === 'browser-operator', 'locale switch must preserve auth input');
  await selectLanguage.selectOption('en');
  await login("browser-operator");
  check(await page.locator("html").getAttribute("lang") === "en", "workspace must default to English");
  await button("Account menu").click();
  await selectLanguage.selectOption('zh-CN');
  await page.locator('html[lang="zh-CN"]').waitFor();
  await page.reload();
  await page.locator('html[lang="zh-CN"] .account-trigger').waitFor();
  await page.locator('.account-trigger').click();
  check(await selectLanguage.inputValue() === 'zh-CN', 'persist selection across reload');
  await selectLanguage.selectOption('en');
  await page.locator('html[lang="en"]').waitFor();
  await page.getByRole('link',{name:"Platform administration",exact:true}).waitFor();
  await page.getByText("No sessions yet. A session is created automatically when you send a message.",{exact:true}).waitFor();
  await page.screenshot({path:config.artifactRoot+'/account.png'});
  await page.getByRole('link',{name:"Platform administration",exact:true}).click();
  await page.getByRole('heading',{name:"Platform overview",exact:true}).waitFor();
  await page.getByText("Enabled users",{exact:true}).waitFor();
  const fits = async () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  check(await page.getByRole('heading', {name:"Recent administrative actions"}).count()===1,'overview must surface recent admin actions');
  await page.getByText("Initialize administrator",{exact:true}).waitFor();
  await page.screenshot({path:config.artifactRoot+'/platform.png'});
  await button("Collapse sidebar").click();
  await page.getByRole('link',{name:"Enabled applications",exact:false}).click();
  check(await page.getByRole('combobox',{name:"Directory"}).inputValue()==='application','active applications open the correct inventory');
  await button("Expand sidebar").click();
  await nav("User administration");
  await button("New user").click();
  await textbox("Username").fill('browser-member');
  await page.getByLabel("Initial password").fill('synthetic-browser-password');
  const member=await confirmed('POST','/v1/admin/users',()=>button("Create user").click());
  const memberRow=page.locator('.admin-row').filter({hasText:'browser-member'});
  await memberRow.getByRole('button',{name:"Disable account"}).click();
  await confirmed('PATCH','/v1/admin/users/'+member.id,confirmDialog);
  await confirmed('PATCH','/v1/admin/users/'+member.id,()=>memberRow.getByRole('button',{name:"Enable account"}).click());
  await page.screenshot({path:config.artifactRoot+'/users.png'});
  await nav("Platform models");
  await button("New provider").click();
  await textbox("Provider ID").fill('fixture');
  await textbox("Upstream base URL").fill(config.modelBaseURL);
  await page.locator('input[type=password]').fill(config.syntheticApiKey);
  const configured=await confirmed('POST','/v1/admin/models',()=>button("Create provider").click());
  check(!JSON.stringify(configured).includes(config.syntheticApiKey),'upstream credential returned');
  await button("New model group").click();
  await textbox("Model group ID").fill('browser-group');
  await textbox("Upstream model ID").fill('browser-model');
  await page.getByRole('checkbox',{name:"Tool calls"}).check();
  const group=(await confirmed('POST','/v1/admin/models',()=>button("Create model group").click())).groups[0];
  await button("Configure and grant access").waitFor();
  await page.screenshot({path:config.artifactRoot+'/models.png'});
  const search = page.getByRole('searchbox',{name:"Search platform models"});
  await search.fill('absent');
  await page.getByText("No matching model groups").waitFor();
  await search.fill('BROWSER-MODEL');
  await page.getByText("No matching providers").waitFor();
  await button("Configure and grant access").waitFor();
  await search.clear();
  await button("Configure and grant access").click();
  const editor = page.getByRole('dialog',{name:/browser-group/});
  await editor.waitFor();
  await textbox("Upstream model ID").fill('unsaved-test');
  await button("Access grants").click();
  await button("Member configuration").click();
  check(await textbox("Upstream model ID").inputValue()==='unsaved-test','model tab switch preserves draft');
  await textbox("Upstream model ID").fill('browser-model');
  await page.screenshot({path:config.artifactRoot+'/model-editor.png'});
  await button("Access grants").click();
  await page.getByRole('combobox',{name:"Select user"}).selectOption(member.id);
  await confirmed('PUT','/v1/admin/models/'+group.ref+'/grants',()=>button("Grant access").click());
  await button("Revoke access").waitFor();
  await page.screenshot({path:config.artifactRoot+'/model-groups.png'});
  await button("Revoke access").click();
  const confirmation = page.getByRole('dialog',{name:/Revoke access for browser-member/});
  await confirmation.getByRole('button',{name:"Back"}).click();
  await button("Revoke access").waitFor();
  await page.setViewportSize({width:375,height:812});
  check(await editor.locator('.editor-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'grant editor fits mobile');
  await button("Member configuration").click();
  check(await editor.locator('.editor-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'member editor fits mobile');
  await page.screenshot({path:config.artifactRoot+'/model-mobile.png'});
  await page.keyboard.press('Escape');
  await editor.waitFor({state:'hidden'});
  check(await fits(),'model directory fits mobile');
  await page.setViewportSize({width:1360,height:850});
  await nav("System settings");
  await page.getByRole('combobox',{name:/Default model group/}).selectOption(group.ref);
  await confirmed('PATCH','/v1/admin/settings',()=>button("Save system settings").click());
  await nav("Resources and applications");
  await page.getByText("There are no items in this directory.").waitFor();
  await nav("Administration audit");
  await page.getByText('models.grant',{exact:true}).waitFor();
  await nav("Back to workspace");
  await button("Account menu").click();
  await button("Sign out").click();
  await register("browser-bob");
  await button("Account menu").click();
  check(await page.getByRole('link',{name:"Platform administration",exact:true}).count()===0,'ordinary account must not see admin navigation');
  await page.keyboard.press('Escape');
  await nav("Settings");
  const bobUserId = await page
    .locator("dt")
    .filter({ hasText: /^User ID$/ })
    .evaluate((element) => element.nextElementSibling.textContent);
  await button("Account menu").click();
  await button("Sign out").click();
  await register("browser-alice");
  const homeUrl = page.url();
  const inbox = page.getByRole('complementary',{name:"Sessions"});
  const filter = name => inbox.getByRole('button',{name,exact:true});
  await confirmed('GET','/v1/activity',()=>filter("Pending").click());
  check(await filter("Pending").getAttribute('aria-pressed')==='true','active filter must be visible and accessible');
  await filter("All").click();
  await page.getByText("No sessions yet. A session is created automatically when you send a message.").waitFor();
  check(await button("Account menu").evaluate(el=>el.getBoundingClientRect().bottom <= innerHeight),'account must fit short desktop viewports');
  await page.screenshot({path:config.artifactRoot+'/welcome.png'});
  await page.getByRole("link", { name: "Skip to content", exact: true }).focus();
  await page.keyboard.press("Enter");
  check(
    page.url() === homeUrl &&
      (await page
        .locator("main")
        .evaluate((element) => element === document.activeElement)),
    "keyboard skip link must focus content without changing the application route",
  );
  await connect("alice-model");
  await button("Save connection").click();
  await page
    .getByText("Connection saved. The secret was not returned or stored in persistent browser storage.", {
      exact: true,
    })
    .waitFor();
  const aliceToolConnectionId = await connectTool("alice-tools");
  await addResource("http-status", "http");
  await button("Advanced: edit full configuration").click();
  await textbox(/^Full resource configuration/).fill(
    JSON.stringify({
      kind: "http",
      name: "service_status",
      baseURL: config.toolBaseURL,
      path: "status",
      method: "GET",
      credentialRequired: true,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    }),
  );
  await button("Return to guided form").click();
  await button("Create resource").click();
  await page
    .getByRole("heading", { name: "http-status", exact: true })
    .waitFor();
  const httpId = await publishResource();
  await page.getByRole("tab", { name: "Definition", exact: true }).click();
  await textbox("Resource description").fill("Verified HTTP status tool");
  await confirmed("PATCH", `/v1/resources/${httpId}`, () =>
    button("Save resource draft").click(),
  );
  await page.getByRole("tab", { name: "Versions and grants", exact: true }).click();
  await confirmed("POST", `/v1/resources/${httpId}/validate`, () =>
    button("Validate saved draft").click(),
  );
  await page.getByText(/^Validation passed\./).waitFor();
  await page
    .getByRole("combobox", { name: "Resource publication visibility", exact: true })
    .selectOption("public");
  await confirmed("POST", `/v1/resources/${httpId}/publish`, () =>
    button("Publish resource version").click(),
  );
  const resourceVersions = page.locator("section.card").filter({
    has: page.getByRole("heading", { name: "Resource versions", exact: true }),
  });
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v2/ })
    .waitFor();
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v1/ })
    .getByRole("button", { name: "View version", exact: true })
    .click();
  await resourceVersions
    .locator("pre")
    .filter({ hasText: "credentialRequired" })
    .waitFor();
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v1/ })
    .getByRole("button", { name: "Roll back as new version", exact: true })
    .click();
  await confirmed("POST", `/v1/resources/${httpId}/rollback`, confirmDialog);
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v3/ })
    .waitFor();
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v2/ })
    .getByRole("button", { name: "Revoke version", exact: true })
    .click();
  await confirmed(
    "POST",
    `/v1/resources/${httpId}/revisions/2/revoke`,
    confirmDialog,
  );
  await resourceVersions
    .locator(".list-row")
    .filter({ hasText: /^v2 · Revoked/ })
    .waitFor();
  await textbox(/^User ID/).fill(bobUserId);
  await confirmed("PUT", `/v1/resources/${httpId}/grants`, () =>
    button("Grant access").click(),
  );
  await addResource("native-ui", "extension");
  await page
    .getByRole("combobox", { name: "Installed Extension version", exact: true })
    .selectOption({ label: "Browser example · @example/browser@1.0.0" });
  await button("Create resource").click();
  await page.getByRole("heading", { name: "native-ui", exact: true }).waitFor();
  const extensionId = await publishResource();
  await addResource("standard-plugin", "plugin");
  await page
    .getByRole("textbox", { name: "Native Plugin name", exact: true })
    .fill("browser-skills");
  await page.getByText("Raw file mapping", { exact: true }).click();
  await textbox("Plugin files JSON").fill(
    JSON.stringify({
      "plugin.json": '{"name":"browser-skills","version":"1.0.0"}',
      "skills/status/SKILL.md":
        "---\ndescription: Read status safely\n---\nRead the current status.",
    }),
  );
  await button("Inspect native Plugin").click();
  await page
    .getByRole("checkbox", {
      name: "browser-skills:skill:status · skill",
      exact: true,
    })
    .check();
  await button("Create resource").click();
  await page
    .getByRole("heading", { name: "standard-plugin", exact: true })
    .waitFor();
  const pluginId = await publishResource();
  await nav("My agents");
  await button("New agent").click();
  await textbox(/^Name For named invocation/).fill("browser-agent");
  await textbox("Description").fill("Browser verified Agent");
  for (const name of ["http-status", "native-ui", "standard-plugin"])
    await page
      .getByRole("checkbox", { name: new RegExp(`^${name} ·`) })
      .check();
  await page.getByText("Input, output, and model capabilities", { exact: true }).click();
  await page.getByRole("checkbox", { name: "tools", exact: true }).check();
  await button("Create agent").click();
  await page
    .getByRole("heading", { name: "browser-agent", exact: true })
    .waitFor();
  const agentUrl = page.url(),
    agentId = decodeURIComponent(new URL(agentUrl).hash.split("/").at(-1));
  await page.getByRole("tab", { name: "Versions and sharing" }).click();
  await page
    .getByRole("combobox", { name: "Publication visibility", exact: true })
    .selectOption("public");
  await button("Publish new version").click();
  await page.getByText("Published v1", { exact: true }).waitFor();
  check(
    (await page
      .getByRole("tab", { name: "Versions and sharing" })
      .getAttribute("aria-selected")) === "true",
    "publishing must preserve the selected tab",
  );
  await textbox("Recipient username").fill("browser-bob");
  await confirmed("PUT", `/v1/agents/${agentId}/grants`, () =>
    button("Update grant").click(),
  );
  await page.getByRole("tab", { name: "Definition", exact: true }).click();
  await textbox("Description").fill("Edited draft does not change revision one");
  await confirmed("PATCH", `/v1/agents/${agentId}`, () =>
    button("Save draft").click(),
  );
  await createInstance("alice-model");
  await page
    .getByRole("link", { name: "Open session", exact: true })
    .last()
    .click();
  const instanceId = new URLSearchParams(
    new URL(page.url()).hash.split("?")[1],
  ).get("instance");
  await page
    .getByRole("heading", { name: "Native view:Shared", exact: true })
    .waitFor();
  await textbox("Task content").fill(samples.task);
  await button("Send message").click();
  await page
    .locator(".assistant-message")
    .filter({ hasText: samples.firstChunk })
    .waitFor();
  check(
    (await page.locator(".status-running").count()) === 1,
    "first increment must precede completion",
  );
  check(!(await button("Send message").isEnabled()), "running conversation must disable submission");
  check(
    !(await page.locator(".assistant-message").innerText()).includes(samples.secondChunkMarker),
    "SSE must not be buffered until EOF",
  );
  await page.context().setOffline(true);
  await page.locator(".run-card").getByRole("alert").waitFor();
  await page.context().setOffline(false);
  await page.locator(".status-succeeded").waitFor();
  check(
    (await page.locator(".assistant-message").innerText()).match(new RegExp(samples.firstChunkMarker, "g"))
      ?.length === 1,
    "reconnected SSE must not duplicate prior increments",
  );
  await page.locator(".thinking").waitFor();
  check(
    (await page.locator(".thinking").getAttribute("open")) === null,
    "completed thinking must be collapsed",
  );
  await page.locator(".thinking > summary").click();
  check(
    (await page.locator(".thinking").innerText()).includes(
      samples.reasoningMarker,
    ),
    "thinking must remain readable",
  );
  check(
    (await page.locator(".tool-events").count()) === 1,
    "real tool events must remain available",
  );
  await page.locator(".tool-events > summary").click();
  await page.getByText("Native tool: tool_use", { exact: true }).waitFor();
  await page.getByText("Native tool: tool_result", { exact: true }).waitFor();
  check(
    (await page.locator(".tool-events").innerText()).includes("healthy"),
    "the bound HTTP tool must return its actual authenticated response",
  );
  await page
    .getByRole("heading", { name: "Native panel", exact: true })
    .waitFor();
  const firstSessionUrl = page.url(),
    firstRunId = await page.locator(".run-card").getAttribute("data-run-id");
  await page.getByText("Input options",{exact:true}).click();
  await page.getByRole('checkbox', { name: "Enable limited decision guidance (optional)", exact: true }).check();
  await page.locator('.input-options summary').click();
  await textbox("Task content").fill(samples.pendingTask);
  await textbox("Task content").press('Enter');
  await textbox(/^Context sent to the decision service/).waitFor();
  check(await page.locator('.run-card').count()===1,'missing context must reveal the field without submitting');
  await textbox(/^Context sent to the decision service/).fill(samples.decisionContext);
  await page.getByRole('spinbutton', { name: "Business tool limit (0 means no narrowing)", exact: true }).fill('1');
  await page.getByRole('spinbutton', { name: "Skill limit (0 means no narrowing)", exact: true }).fill('1');
  await page.getByRole('checkbox', { name: "Consent to data destinations for this decision", exact: true }).check();
  await page.getByRole('checkbox', { name: "Consent to separate charges for this decision", exact: true }).check();
  await textbox("Task content").fill(samples.continueTask);
  await textbox("Task content").press("Shift+Enter");
  check((await textbox("Task content").inputValue()).endsWith("\n"), "Shift+Enter must insert a newline");
  check((await page.locator(".run-card").count()) === 1, "Shift+Enter must not submit");
  const guidedRun = await confirmed('POST', '/v1/runs', () => textbox("Task content").press("Enter"));
  await page.waitForFunction(
    () => document.querySelectorAll(".status-succeeded").length === 2,
    {},
    { timeout: 10000 },
  );
  const guidanceCard = page.locator(`[data-run-id="${guidedRun.id}"]`);
  check(page.url() === firstSessionUrl, "Enter must continue the same session");
  check((await textbox("Task content").inputValue()) === "", "successful send must clear the draft");
  check((await guidanceCard.getByText("Run facts / structured result", { exact: true }).count()) === 0, "technical details must not auto-expand after sending");
  await guidanceCard.getByText(/^Decision guidance ·/).click();
  check((await guidanceCard.innerText()).includes('clarify'), 'native finite guidance must leave readable persistent decision events');
  await page.locator(".extension-controls > summary").click();
  await button("browser_status").click();
  await button("Save personal extension configuration").click();
  await page
    .getByRole("heading", { name: "Native view:Personal", exact: true })
    .waitFor();
  check(
    !(await page.locator("body").innerText()).includes("Configuration failed"),
    "native configure must reconnect using replacement host",
  );
  await page.getByRole("link", { name: "New session", exact: true }).click();
  await page.getByRole("heading", { name: "New session", exact: true }).waitFor();
  await textbox("Task content").fill("slow cancellation");
  await button("Send message").click();
  await button("Cancel this run").waitFor();
  await button("Cancel this run").click();
  await page.locator(".status-cancelled").waitFor();
  check(await button("Send message").isEnabled(), "cancellation must unlock conversation submission");
  check(
    !(await page.locator(".run-card").last().innerText()).includes("Live connection"),
    "cancelled Run must not claim a live subscription",
  );
  await page
    .locator(".conversation-heading")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await page.waitForFunction(() => !location.hash.includes("session="));
  await page.goto(firstSessionUrl);
  await page.locator(".run-card").first().waitFor();
  await button("View events and details").first().click();
  await page.locator(".thinking").first().waitFor();
  await page.reload();
  await page.locator(".run-card").first().waitFor();
  check(
    (await page.getByRole("button", { name: "Account menu" }).count()) === 1,
    "cookie login must survive refresh",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Toggle navigation").click();
  check(
    await page.getByRole("navigation", { name: "Main navigation" }).isVisible(),
    "mobile navigation must open",
  );
  await nav("Sessions");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .waitFor({ state: "hidden" });
  await page.goto(firstSessionUrl);
  await page.locator(".run-card").first().waitFor();
  check(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
    "mobile viewport must not horizontally overflow",
  );
  await page.screenshot({
    path: config.artifactRoot + "/mobile.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.locator(".run-card").first().waitFor();
  await page
    .getByRole("heading", { name: "Native view:Personal", exact: true })
    .waitFor();
  check(
    await page.evaluate(() =>
      [".workspace", ".sidebar", ".topbar"].every(
        (selector) => document.querySelectorAll(selector).length === 1,
      ),
    ),
    "the workspace must have one shell after viewport changes",
  );
  await page.screenshot({
    path: config.artifactRoot + "/desktop.png",
    fullPage: false,
  });
  await button("Account menu").click();
  await button("Sign out").click();
  await login("browser-bob");
  await nav("Sessions");
  await page
    .getByText("No sessions yet. A session is created automatically when you send a message.", {
      exact: true,
    })
    .waitFor();
  check(
    (await page.locator(".run-card").count()) === 0,
    "user switch must not retain private runs",
  );
  const denied = await page.evaluate(
    async (id) => (await fetch("/v1/runs/" + encodeURIComponent(id))).status,
    firstRunId,
  );
  check(denied === 404, "another user must not read the author run");
  await connect("bob-model");
  await connectTool("bob-tools");
  await nav("Discover");
  await page
    .getByRole("link")
    .filter({
      has: page.getByRole("heading", { name: "browser-agent", exact: true }),
    })
    .click();
  check(
    (await button("Save draft").count()) === 0,
    "public discovery must not grant edit",
  );
  await createInstance("bob-model");
  await page.getByRole("link", { name: "Open session", exact: true }).click();
  await page
    .getByRole("heading", { name: "Native view:Shared", exact: true })
    .waitFor();
  await textbox("Task content").fill(samples.bobTask);
  await button("Send message").click();
  await page.locator(".status-succeeded").waitFor();
  const bobSessionUrl = page.url();
  await nav("Access");
  await textbox("Name").fill("company-client");
  await page
    .getByRole("checkbox", { name: "browser-agent", exact: true })
    .check();
  await button("Create token").click();
  await page.locator(".secret-input").waitFor();
  await button("Saved, close display").click();
  check(
    (await page.locator(".secret-input").count()) === 0,
    "one-time Token display must be dismissible",
  );
  await button("Revoke token").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await page.getByText("Revoked", { exact: true }).waitFor();
  await button("Account menu").click();
  await button("Sign out").click();
  await login("browser-alice");
  await page.goto(firstSessionUrl);
  await page.locator(".run-card").first().waitFor();
  check(
    (await page.locator(".run-card").count()) === 2,
    "author must retain only own history",
  );
  const bobSession = new URLSearchParams(
    new URL(bobSessionUrl).hash.split("?")[1],
  ).get("session");
  check(
    (await page.evaluate(
      async (id) =>
        (await fetch("/v1/sessions/" + encodeURIComponent(id))).status,
      bobSession,
    )) === 404,
    "author must not gain access to user history",
  );
  await page.goto(agentUrl);
  await page.getByRole("tab", { name: "My instances", exact: true }).click();
  const instanceCard = page
    .locator("section.card")
    .filter({ has: page.getByRole("heading", { name: /^default Default$/ }) });
  await instanceCard
    .getByRole("textbox", { name: "Instance name", exact: true })
    .fill("personal");
  await instanceCard
    .getByRole("option", { name: "alice-model · browser-model", exact: true })
    .waitFor({ state: "attached" });
  await confirmed("PATCH", `/v1/instances/${instanceId}`, () =>
    instanceCard
      .getByRole("button", { name: "Save instance configuration", exact: true })
      .click(),
  );
  await page.getByRole("heading", { name: /^personal Default$/ }).waitFor();
  await page.getByRole("tab", { name: "Versions and sharing", exact: true }).click();
  await button("View definition").click();
  await textbox("Copy name").fill("browser-copy");
  await button("Copy to my agents").click();
  await page
    .getByRole("heading", { name: "browser-copy", exact: true })
    .waitFor();
  await nav("Access");
  await page.getByRole("tab", { name: "Channels and personal bindings", exact: true }).click();
  await textbox("Channel name").fill("browser-channel");
  const channelSecret = "synthetic-browser-channel-signing-key-123456";
  await page.getByLabel("Signing secret", { exact: true }).fill(channelSecret);
  const channel = await confirmed("POST", "/v1/channels", () =>
    button("Create channel").click(),
  );
  await page.getByRole("heading", { name: "Edit channel", exact: true }).waitFor();
  check(
    (await page
      .getByLabel("New signing secret (leave blank to keep current)", { exact: true })
      .inputValue()) === "",
    "channel secret must not be returned",
  );
  await textbox("Channel name").fill("browser-channel-renamed");
  await confirmed("PATCH", `/v1/channels/${channel.id}`, () =>
    button("Save channel").click(),
  );
  await textbox("Channel ID to bind").fill(channel.id);
  await page
    .getByRole("combobox", { name: "Personal instance", exact: true })
    .selectOption(instanceId);
  const pairing = await confirmed("POST", "/v1/channel-pairings", () =>
    button("Generate one-time pairing code").click(),
  );
  await page.getByText(pairing.code, { exact: true }).waitFor();
  const sendWebhook = async (
    event,
    adapter = "generic",
    channelId = channel.id,
  ) => {
    const body = JSON.stringify(event),
      timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await page.evaluate(
      async ({ body, timestamp, secret, adapter }) => {
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey(
          "raw",
          encoder.encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        );
        const signature = await crypto.subtle.sign(
          "HMAC",
          key,
          encoder.encode(
            adapter === "slack"
              ? `v0:${timestamp}:${body}`
              : `${timestamp}.${body}`,
          ),
        );
        return (
          (adapter === "slack" ? "v0=" : "sha256=") +
          [...new Uint8Array(signature)]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("")
        );
      },
      { body, timestamp, secret: channelSecret, adapter },
    );
    const response = await page.request.post(
      `${new URL(page.url()).origin}/webhooks/${adapter === "slack" ? "slack" : "channels"}/${channelId}`,
      {
        data: body,
        headers: {
          "content-type": "application/json",
          ...(adapter === "slack"
            ? {
                "x-slack-request-timestamp": timestamp,
                "x-slack-signature": signature,
              }
            : {
                "x-ganyx-timestamp": timestamp,
                "x-ganyx-signature": signature,
              }),
        },
      },
    );
    check(
      response.status() === (adapter === "slack" ? 200 : 202),
      `external signed event failed: ${await response.text()}`,
    );
    return response.json();
  };
  await sendWebhook({
    id: "browser-pair",
    type: "pair",
    actor: "external-alice",
    conversation: "company-room",
    code: pairing.code,
  });
  await button("Refresh personal bindings").click();
  await page
    .getByText("external-alice · company-room", { exact: true })
    .waitFor();
  const binding = await page
    .locator("[data-binding-id]")
    .getAttribute("data-binding-id");
  check(!!binding, "the paired chat identity must be visible to its owner");
  await button("I saved the pairing code; close").click();
  check(
    (await page.getByText(pairing.code, { exact: true }).count()) === 0,
    "pairing code must be dismissible",
  );
  await page.screenshot({
    path: `${config.artifactRoot}/channels.png`,
    fullPage: true,
  });
  await button("Revoke chat binding").click();
  await confirmed("DELETE", `/v1/channel-bindings/${binding}`, confirmDialog);
  await page.getByText("Revoked", { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "Enable channel", exact: true }).uncheck();
  await confirmed("PATCH", `/v1/channels/${channel.id}`, () =>
    button("Save channel").click(),
  );
  await button("Add channel").click();
  await page
    .getByRole("combobox", { name: "Channel type", exact: true })
    .selectOption("slack");
  await textbox("Channel name").fill("browser-slack");
  await page.getByLabel("Signing secret", { exact: true }).fill(channelSecret);
  await textbox("Slack workspace ID").fill("T123456");
  await textbox("Slack Bot user ID").fill("U999999");
  await page
    .getByLabel("Slack Bot Token", { exact: true })
    .fill("synthetic-browser-slack-token");
  const slack = await confirmed("POST", "/v1/channels", () =>
    button("Create channel").click(),
  );
  await page
    .getByRole("heading", { name: "Slack Events API", exact: true })
    .waitFor();
  check(
    !JSON.stringify(slack).includes("synthetic-browser-slack-token"),
    "Slack credentials must not be returned",
  );
  const challenge = await sendWebhook(
    { type: "url_verification", challenge: "browser-slack-challenge" },
    "slack",
    slack.id,
  );
  check(
    challenge.challenge === "browser-slack-challenge",
    "Slack URL verification must use the actual signature protocol",
  );
  await textbox("Channel ID to bind").fill(slack.id);
  const slackPairing = await confirmed("POST", "/v1/channel-pairings", () =>
    button("Generate one-time pairing code").click(),
  );
  const slackEvent = (id, text) => ({
    type: "event_callback",
    team_id: "T123456",
    event_id: id,
    event: {
      type: "message",
      channel: "D123456",
      user: "U123456",
      ts: "100.001",
      text,
    },
  });
  await sendWebhook(
    slackEvent("browser-slack-pair", `pair ${slackPairing.code}`),
    "slack",
    slack.id,
  );
  await sendWebhook(
    slackEvent("browser-slack-message", "hello from slack"),
    "slack",
    slack.id,
  );
  let replies = [];
  const replyDeadline = Date.now() + 8000;
  while (Date.now() < replyDeadline) {
    const response = await page.request.get(
      `${config.toolBaseURL}/slack-replies`,
      { headers: { authorization: "Bearer synthetic-browser-slack-token" } },
    );
    replies = await response.json();
    if (replies.some((reply) => reply.text?.includes(samples.successMarker))) break;
    await page.waitForTimeout(100);
  }
  check(
    replies.some((reply) => reply.text?.includes(samples.successMarker)),
    "Slack must receive the actual Cortx Run result",
  );
  await confirmed("GET", "/v1/channel-bindings", () =>
    button("Refresh personal bindings").click(),
  );
  await page.getByText("Latest reply: Sent", { exact: true }).waitFor();
  await page.screenshot({
    path: `${config.artifactRoot}/slack.png`,
    fullPage: true,
  });
  await nav("My agents");
  await button("New agent").click();
  await textbox(/^Name For named invocation/).fill('browser-gitea-events');
  await textbox("Instructions").fill('Describe this repository event without writing to it.');
  await page.getByText("Input, output, and model capabilities", { exact: true }).click();
  await textbox("Input schema").fill('{"type":"object"}');
  const giteaAgent = await confirmed('POST', '/v1/agents', () => button("Create agent").click());
  await page.getByRole('tab', { name: "Versions and sharing", exact: true }).click();
  await button("Publish new version").click();
  await page.getByText('Published v1', { exact: true }).waitFor();
  await page.getByRole('tab', { name: "My instances", exact: true }).click();
  const giteaInstanceForm = page.locator('section.card').filter({ has: page.getByRole('heading', { name: "Create my instance", exact: true }) });
  await giteaInstanceForm.getByRole('textbox', { name: "Instance name", exact: true }).fill('repository-events');
  await giteaInstanceForm.getByRole('combobox', { name: "Model connection", exact: true }).selectOption({ label: 'alice-model · browser-model' });
  const giteaInstance = await confirmed('POST', '/v1/instances', () => giteaInstanceForm.getByRole('button', { name: "Create instance", exact: true }).click());
  check(giteaInstance.agentId === giteaAgent.id, 'Gitea must bind the actual user-created event Agent');
  await nav("Access");
  await page.getByRole('tab', { name: "Channels and personal bindings", exact: true }).click();
  await button("Add channel").click();
  await page.getByRole('combobox', { name: "Channel type", exact: true }).selectOption('gitea');
  await textbox("Channel name").fill('browser-gitea');
  await page.getByLabel("Signing secret", { exact: true }).fill(channelSecret);
  await textbox("Gitea origin").fill(config.toolBaseURL);
  await page.getByLabel("Gitea repository ID", { exact: true }).fill('42');
  await textbox("Gitea full repository name").fill('team/service');
  const gitea = await confirmed('POST', '/v1/channels', () => button("Create channel").click());
  await page.getByRole('heading', { name: 'Gitea Webhook', exact: true }).waitFor();
  await page.getByRole('combobox', { name: "Binding method", exact: true }).selectOption('gitea');
  await textbox("Channel ID to bind").fill(gitea.id);
  await textbox("Gitea personal tool connection ID").fill(aliceToolConnectionId);
  await page.getByRole('combobox', { name: "Personal instance", exact: true }).selectOption(giteaInstance.id);
  const giteaBinding = await confirmed('POST', `/v1/channels/${gitea.id}/gitea-binding`, () => button("Verify and bind Gitea identity").click());
  check(giteaBinding.actor === '202', 'Gitea numeric identity must come from authenticated /user, not a form');
  const giteaBody = JSON.stringify({ repository: { id: 42, full_name: 'team/service' }, sender: { id: 202, login: 'browser-user' }, action: 'opened', pull_request: { number: 7 } });
  const giteaSignature = await page.evaluate(async ({ body, secret }) => {
    const encoder = new TextEncoder(), key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)))).map(value => value.toString(16).padStart(2, '0')).join('');
  }, { body: giteaBody, secret: channelSecret });
  const giteaResponse = await page.request.post(`${new URL(page.url()).origin}/webhooks/gitea/${gitea.id}`, { data: giteaBody,
    headers: { 'content-type': 'application/json', 'x-gitea-event': 'pull_request', 'x-gitea-signature': giteaSignature } });
  check(giteaResponse.status() === 202, 'Gitea raw event must enter the existing invocation service');
  const giteaRun = await giteaResponse.json();
  check(giteaRun.disposition === 'accepted', 'Gitea receipt must contain an actual Run');
  await button("Refresh personal bindings").click();
  const giteaBindingRow = page.locator(`[data-binding-id="${giteaBinding.id}"]`);
  await giteaBindingRow.getByRole('link', { name: "View my session", exact: true }).click();
  await page.locator('.status-succeeded').waitFor();
  await page.screenshot({ path: `${config.artifactRoot}/gitea.png`, fullPage: true });
  await addResource("approval-write", "http");
  await button("Advanced: edit full configuration").click();
  await textbox(/^Full resource configuration/).fill(
    JSON.stringify({
      kind: "http",
      name: "service_status",
      baseURL: config.toolBaseURL,
      path: "write-status",
      method: "POST",
      sideEffects: "write",
      credentialRequired: true,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    }),
  );
  await button("Create resource").click();
  await page
    .getByRole("heading", { name: "approval-write", exact: true })
    .waitFor();
  const approvalResourceId = await publishResource();
  await nav("My agents");
  await button("New agent").click();
  await textbox(/^Name For named invocation/).fill("approval-agent");
  await page.getByRole("checkbox", { name: /^approval-write ·/ }).check();
  await page.getByText("Input, output, and model capabilities", { exact: true }).click();
  await page.getByRole("checkbox", { name: "tools", exact: true }).check();
  await button("Create agent").click();
  await page
    .getByRole("heading", { name: "approval-agent", exact: true })
    .waitFor();
  await page.getByRole("tab", { name: "Versions and sharing", exact: true }).click();
  await button("Publish new version").click();
  await page.getByText("Published v1", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "My instances", exact: true }).click();
  const approvalForm = page.locator("section.card").filter({
    has: page.getByRole("heading", { name: "Create my instance", exact: true }),
  });
  await approvalForm
    .getByRole("textbox", { name: "Instance name", exact: true })
    .fill("approval");
  await approvalForm
    .getByRole("combobox", { name: "Model connection", exact: true })
    .selectOption({ label: "alice-model · browser-model" });
  await approvalForm
    .getByRole("combobox", { name: "approval-write credentials", exact: true })
    .selectOption({ label: `alice-tools · ${config.toolBaseURL}` });
  await approvalForm
    .getByRole("button", { name: "Create instance", exact: true })
    .click();
  await page
    .getByRole("link", { name: "Open session", exact: true })
    .last()
    .click();
  const writeCount = async () =>
    (
      await (
        await page.request.get(`${config.toolBaseURL}/approval-writes`, {
          headers: { authorization: "Bearer synthetic-tool-key" },
        })
      ).json()
    ).count;
  for (const decision of ["approve", "deny", "cancel"]) {
    if (decision !== "approve")
      await page.getByRole("link", { name: "New session", exact: true }).click();
    await page
      .getByRole("heading", { name: "New session", exact: true })
      .waitFor();
    await textbox("Task content").fill("perform reviewed operation");
    await page.getByText("Execution limits", { exact: true }).click();
    await page
      .getByRole("checkbox", {
        name: "Allow waiting for my approval and responses",
        exact: true,
      })
      .check();
    const approvalRun = await confirmed("POST", "/v1/runs", () =>
      button("Send message").click(),
    );
    check(
      approvalRun.approvalMode === "interactive",
      `interactive mode must be submitted: ${JSON.stringify(approvalRun)}`,
    );
    await page.waitForURL(
      (url) =>
        new URLSearchParams(url.hash.split("?")[1]).get("session") ===
        approvalRun.sessionId,
    );
    const approvalCard = page.locator(`[data-run-id="${approvalRun.id}"]`);
    try {
      await approvalCard
        .getByRole("heading", { name: "Your approval is required for this tool invocation", exact: true })
        .waitFor();
    } catch (error) {
      const actual = await (
        await page.request.get(
          `${new URL(page.url()).origin}/v1/runs/${approvalRun.id}`,
        )
      ).json();
      throw new Error(
        `approval ${decision} did not render: ${JSON.stringify(actual)}; ${error}`,
      );
    }
    check(
      (await writeCount()) === (decision === "approve" ? 0 : 1),
      "native write must wait for this exact approval",
    );
    if (decision === "approve") {
      await page.reload();
      await approvalCard
        .getByRole("heading", { name: "Your approval is required for this tool invocation", exact: true })
        .waitFor();
      await page.screenshot({
        path: `${config.artifactRoot}/approval.png`,
        fullPage: true,
      });
      await approvalCard
        .getByRole("button", { name: "Approve this invocation", exact: true })
        .click();
    } else if (decision === "deny")
      await approvalCard
        .getByRole("button", { name: "Deny this invocation", exact: true })
        .click();
    else
      await approvalCard
        .getByRole("button", { name: "Cancel this run", exact: true })
        .click();
    await approvalCard
      .locator(
        decision === "cancel" ? ".status-cancelled" : ".status-succeeded",
      )
      .waitFor();
    check(
      (await writeCount()) === 1,
      "denial/cancellation must not add external writes",
    );
    check(
      (await page
        .getByRole("button", { name: "Approve this invocation", exact: true })
        .count()) === 0,
      "finished request must not remain approvable",
    );
  }
  await textbox("Task content").fill('private unsent draft');
  const draftUrl = page.url();
  await nav("Applications");
  await button("New application").click();
  await textbox("Application name").fill(samples.applicationName);
  await page.getByRole('checkbox',{name:/^approval · /}).check();
  const app = await confirmed('POST','/v1/applications',()=>button("Create application").click());
  const tab = name=>page.getByRole('navigation',{name:"Application management"}).getByRole('link',{name,exact:true}).click();
  await tab("Application settings");
  await textbox("Application description").fill(samples.applicationDescription);
  await confirmed('PUT',`/v1/applications/${app.id}`,()=>button("Save application").click());
  await tab("Access keys");
  await textbox("Name").fill('sample-backend');
  await page.getByRole('checkbox',{name:/^approval · Agent /}).check();
  const issued=await confirmed('POST','/v1/tokens',()=>button("Create token").click());
  check(issued.item.applicationId===app.id,'issued key bound to application');
  await button("Saved, close display").click();
  const external=await page.evaluate(async ({token,instanceId})=>{
    const headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const response=await fetch('/v1/runs',{method:'POST',credentials:'omit',headers,
      body:JSON.stringify({instanceId,externalUserId:'user-42',externalSessionId:'session-7',input:{prompt:'perform reviewed operation'},approvalMode:'interactive'})});
    if(!response.ok)throw Error('external run '+response.status);
    const run=await response.json();
    const history=await fetch('/v1/sessions',{headers:{...headers,'x-ganyx-user':'user-42'},credentials:'omit'});
    if((await history.json()).items[0]?.id!==run.sessionId)throw Error('user history mismatch');
    return run;
  },{token:issued.token,instanceId:app.instanceIds[0]});
  await tab("Pending review");
  const externalRow=page.locator('.session-row a').filter({hasText:'user-42'});
  for (let attempt=0;attempt<8 && !await externalRow.count();attempt++) { await button("Refresh records").click(); await page.waitForTimeout(200); }
  await externalRow.click();
  const externalCard=page.locator(`[data-run-id="${external.id}"]`);
  await externalCard.locator('.run-interaction').waitFor();
  check(!await button("Send message").count(),'owner cannot send messages as external user');
  await nav("Sessions");
  await externalRow.click();
  await externalCard.locator('.run-interaction').waitFor();
  const facts=page.locator('.conversation-heading .app-facts');
  await facts.getByText('user-42',{exact:true}).waitFor();
  await facts.getByText('approval',{exact:true}).waitFor();
  await page.screenshot({path:config.artifactRoot+'/application-review.png'});
  await page.setViewportSize({width:390,height:844});
  await button("Deny this invocation").scrollIntoViewIfNeeded();
  check(await facts.evaluate(el=>el.getBoundingClientRect().top>=0),'review identity must stay in view at the decision buttons');
  check(await page.locator('.thread-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'mobile review content must fit');
  await page.screenshot({path:config.artifactRoot+'/mobile-review.png'});
  await confirmed('POST',`/v1/runs/${external.id}/answer`,()=>button("Deny this invocation").click());
  await externalCard.locator('.status-succeeded').waitFor();
  check(await writeCount()===1,'external denial cannot trigger a write');
  await page.setViewportSize({width:1280,height:720});
  await textbox("User or session ID").fill('user-42');
  await button("Search").click();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('link',{name:"← Back to sessions"}).waitFor();
  check(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'application mobile must fit');
  await confirmed('PATCH',`/v1/sessions/${external.sessionId}`,()=>button("Archive session").click());
  await page.setViewportSize({width:1440,height:1000});
  await tab("Archived");
  await externalRow.click();
  await confirmed('PATCH',`/v1/sessions/${external.sessionId}`,()=>button("Restore session").click());
  await tab("Pending review");
  await page.getByText("No requests pending review",{exact:true}).waitFor();
  await nav("Run history");
  await button("More filters").click();
  await textbox("Application ID").fill(app.id);
  await button("Hide filters").click();
  await textbox("Run ID").fill(external.id);
  await confirmed('GET','/v1/runs',()=>button("Search runs").click());
  await button("View details").waitFor();
  await page.screenshot({path:config.artifactRoot+'/history.png'});
  await button("View details").click();
  await externalCard.getByText(/Decision submitted/).first().waitFor();
  await page.goto(`${new URL(page.url()).origin}/#/runs?instance=${external.instanceId}&session=${external.sessionId}`);
  await page.getByText("This session does not belong to the current entry point or instance. Select it again from the session list.").waitFor();
  check(!await button("Send message").count(),'wrong entry cannot offer application impersonation');
  await page.goto(draftUrl);
  await textbox("Task content").waitFor();
  check(await textbox("Task content").inputValue()==='private unsent draft','draft must survive application review');
  await nav("My agents");
  await button("New agent").click();
  await textbox(/^Name For named invocation/).fill('bounded-agent');
  await page.getByRole('checkbox', { name: /^http-status ·/ }).check();
  await page.getByText("Bounded sub-agents", { exact: true }).click();
  await page.getByRole('checkbox', { name: "Allow native sub-agent delegation", exact: true }).check();
  await page.getByRole('spinbutton', { name: "Maximum delegations per run", exact: true }).fill('2');
  await page.getByRole('spinbutton', { name: "Maximum concurrent sub-agents", exact: true }).fill('1');
  const boundedAgent = await confirmed('POST', '/v1/agents', () => button("Create agent").click());
  check(boundedAgent.definition.subAgents.maxCalls === 2 && boundedAgent.definition.subAgents.maxConcurrent === 1, 'guided authoring must persist actual bounded delegation, not only a local toggle');
  await page.getByRole('heading', { name: 'bounded-agent', exact: true }).waitFor();
  await page.getByRole('tab', { name: "Versions and sharing", exact: true }).click();
  await button("Publish new version").click();
  await page.getByText('Published v1', { exact: true }).waitFor();
  await page.getByRole('tab', { name: "My instances", exact: true }).click();
  const childForm = page.locator('section.card').filter({ has: page.getByRole('heading', { name: "Create my instance", exact: true }) });
  await childForm.getByRole('textbox', { name: "Instance name", exact: true }).fill('bounded');
  await childForm.getByRole('combobox', { name: "Model connection", exact: true }).selectOption({ label: 'alice-model · browser-model' });
  await childForm.getByRole('combobox', { name: 'http-status credentials', exact: true }).selectOption({ label: `alice-tools · ${config.toolBaseURL}` });
  await childForm.getByRole('button', { name: "Create instance", exact: true }).click();
  await page.getByRole('link', { name: "Open session", exact: true }).last().click();
  await page.getByRole('heading', { name: "New session", exact: true }).waitFor();
  await textbox("Task content").fill('delegate and summarize the actual service result');
  await page.getByText("Execution limits", { exact: true }).click();
  await page.getByRole('spinbutton', { name: "Maximum total tokens", exact: true }).fill('32000');
  const childRun = await confirmed('POST', '/v1/runs', () => button("Send message").click());
  const childCard = page.locator(`[data-run-id="${childRun.id}"]`);
  await childCard.locator('.status-succeeded').waitFor();
  await page.reload();
  await childCard.getByRole('button', { name: "View events and details", exact: true }).click();
  const childRegion = childCard.getByRole('region', { name: "Sub-agent execution", exact: true });
  await childRegion.getByRole('heading', { name: 'Sub-agents · 1', exact: true }).waitFor();
  await childRegion.locator('details > summary').first().click();
  await childRegion.getByText(/^Text, reasoning summaries, and tool events ·/).click();
  check((await childRegion.textContent()).includes('tool_use') && (await childRegion.textContent()).includes('tool_result'), 'child tool events must survive a page reload');
  await page.screenshot({ path: `${config.artifactRoot}/sub-agents.png`, fullPage: true });
  await addResource('artifact-storage', 'extension');
  await button("Advanced: edit full configuration").click();
  await textbox(/^Full resource configuration/).fill(JSON.stringify({ kind: 'extension', pluginId: '@ganyx-artifacts/storage', version: '0.1.0', contributions: [{ use: '@ganyx-artifacts/storage/save_artifact', options: {} }, { use: '@ganyx-artifacts/storage/save_project', options: {} }] }));
  await button("Create resource").click();
  await page.getByRole('heading', { name: 'artifact-storage', exact: true }).waitFor();
  await publishResource();
  await nav("My agents"); await button("New agent").click();
  await textbox(/^Name For named invocation/).fill('artifact-agent');
  await page.getByRole('checkbox', { name: /^artifact-storage ·/ }).check();
  await page.getByText("Input, output, and model capabilities", { exact: true }).click();
  await page.getByRole('checkbox', { name: 'tools', exact: true }).check();
  await button("Create agent").click();
  await page.getByRole('heading', { name: 'artifact-agent', exact: true }).waitFor();
  await page.getByRole('tab', { name: "Versions and sharing", exact: true }).click(); await button("Publish new version").click();
  await page.getByText('Published v1', { exact: true }).waitFor();
  await page.getByRole('tab', { name: "My instances", exact: true }).click();
  const reportForm = page.locator('section.card').filter({ has: page.getByRole('heading', { name: "Create my instance", exact: true }) });
  await reportForm.getByRole('textbox', { name: "Instance name", exact: true }).fill('reports');
  await reportForm.getByRole('combobox', { name: "Model connection", exact: true }).selectOption({ label: 'alice-model · browser-model' });
  await reportForm.getByRole('button', { name: "Create instance", exact: true }).click();
  await page.getByRole('link', { name: "Open session", exact: true }).last().click();
  await page.getByRole('heading', { name: "New session", exact: true }).waitFor();
  await textbox("Task content").fill('save a private HTML report');
  await page.getByText("Execution limits", { exact: true }).click();
  await button("Long-code preset").click();
  check(await page.getByRole('spinbutton', { name: "Maximum total tokens", exact: true }).inputValue() === '24576', 'explicit long output budget');
  check(await page.getByRole('spinbutton', { name: "Timeout (milliseconds)", exact: true }).inputValue() === '180000', 'long output timeout');
  const approveReport = page.getByRole('checkbox', { name: "Allow waiting for my approval and responses", exact: true });
  check(!await approveReport.isChecked(), 'changing the budget never enables write approval');
  await approveReport.check();
  const reportRun = await confirmed('POST', '/v1/runs', () => button("Send message").click());
  const reportCard = page.locator(`[data-run-id="${reportRun.id}"]`);
  const reportApproval = reportCard.getByRole('region', { name: "Human approval" });
  await reportApproval.getByText('browser-report.html', { exact: true }).waitFor();
  check(!await page.evaluate(() => window.__artifactExecuted), 'approval source stays inert');
  await reportApproval.getByRole('button', { name: "Approve this invocation", exact: true }).click();
  await reportCard.locator('.status-succeeded').waitFor();
  await page.reload();
  const reports = reportCard.getByRole('region', { name: "Run artifacts", exact: true });
  await reports.getByRole('heading', { name: 'browser-report.html', exact: true }).waitFor();
  await reports.getByRole('button', { name: "View artifact information", exact: true }).click();
  await reports.getByText("Artifact information", { exact: true }).waitFor();
  await reports.getByRole('button', { name: "View text", exact: true }).click();
  await reports.locator('pre').filter({ hasText: 'private browser report' }).waitFor();
  check(!await reports.locator('pre').filter({ hasText: '__artifactExecuted' }).count(), 'text preview must strip active script');
  check(!await page.evaluate(() => window.__artifactExecuted), 'active artifact must never execute in the authenticated origin');
  const [download] = await Promise.all([page.waitForEvent('download'), reports.getByRole('button', { name: "Download artifact", exact: true }).click()]);
  check(download.suggestedFilename() === 'browser-report.html', 'download preserves the safe filename');
  await download.saveAs(`${config.artifactRoot}/downloaded-report.html`);
  await page.screenshot({ path: `${config.artifactRoot}/artifacts.png`, fullPage: true });
  const reportArtifactId = await reports.locator('[data-artifact-id]').getAttribute('data-artifact-id');
  await reports.getByRole('button', { name: "Delete artifact", exact: true }).click();
  await confirmed('DELETE', `/v1/runs/${reportRun.id}/artifacts/${reportArtifactId}`, confirmDialog);
  await reports.waitFor({ state: 'detached' });
  await page.reload();
  await reportCard.locator('.status-succeeded').waitFor();
  check(await reportCard.getByRole('region', { name: "Run artifacts", exact: true }).count() === 0, 'artifact deletion must persist after reload');
  await page.getByRole('link', { name: "New session", exact: true }).click();
  await page.getByRole('heading', { name: "New session", exact: true }).waitFor();
  await textbox("Task content").fill(samples.projectTask);
  await page.getByText("Execution limits", { exact: true }).click();
  await approveReport.check();
  const projectRun = await confirmed('POST', '/v1/runs', () => button("Send message").click());
  const projectCard = page.locator(`[data-run-id="${projectRun.id}"]`);
  const approval = projectCard.getByRole('region', { name: "Human approval" });
  const projectFiles = approval.getByRole('region', { name: "Project request files" });
  await projectFiles.getByText('todo.zip · 3 files', { exact: true }).waitFor();
  check(!/Approve write tool|This run has no bound tool connections|not complete JSON/.test(await approval.innerText()), 'project approval has no misleading generic fallback');
  await page.reload();
  await projectFiles.getByText('src/app.js', { exact: true }).click();
  await projectFiles.locator('pre').filter({ hasText: 'const KEY="today";' }).waitFor();
  await page.screenshot({ path: config.artifactRoot+'/project-approval.png' });
  await projectFiles.getByText('README.md', { exact: true }).click();
  await projectFiles.getByText(samples.projectReadme, { exact: true }).waitFor();
  check(!(await projectCard.getByRole('button', { name: "Download ZIP" }).count()), 'no ZIP before approval');
  await projectCard.getByRole('button', { name: "Approve this invocation", exact: true }).click();
  await projectCard.locator('.status-succeeded').waitFor();
  await page.reload();
  await projectCard.locator('.assistant-message').filter({ hasText: samples.secondChunkMarker }).waitFor();
  const [archive] = await Promise.all([page.waitForEvent('download'), projectCard.getByRole('button', { name: "Download ZIP" }).click()]);
  check(archive.suggestedFilename() === 'todo.zip', 'ZIP filename');
  await archive.saveAs(config.artifactRoot+'/project.zip');
  await addResource('failure-notifier', 'openapi');
  await button("Advanced: edit full configuration").click();
  await textbox(/^Full resource configuration/).fill(JSON.stringify({ kind: 'openapi', name: 'notify', baseURL: config.toolBaseURL, credentialRequired: true,
    operations: [{ operationId: 'notify' }], document: { openapi: '3.0.3', info: { title: 'Failure notifications', version: '1.0.0' }, paths: {
      '/notifications': { post: { operationId: 'notify', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title', 'body'], properties: { title: { type: 'string' }, body: { type: 'string' }, data: { type: 'object', additionalProperties: true } }, additionalProperties: false } } } }, responses: { '204': { description: 'Accepted' } } } },
    } } }));
  await button("Create resource").click();
  await page.getByRole('heading', { name: 'failure-notifier', exact: true }).waitFor();
  const notificationResourceId = await publishResource();
  await nav("My agents"); await button("New agent").click();
  await textbox(/^Name For named invocation/).fill('failure-notification-agent');
  await textbox("Instructions").fill('Return a result.');
  await page.getByText("Input, output, and model capabilities", { exact: true }).click();
  await textbox(/^Output schema \(optional\)/).fill('{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}');
  await button("Create agent").click();
  await page.getByRole('heading', { name: 'failure-notification-agent', exact: true }).waitFor();
  await page.getByRole('tab', { name: "Versions and sharing", exact: true }).click(); await button("Publish new version").click();
  await page.getByText('Published v1', { exact: true }).waitFor();
  await page.getByRole('tab', { name: "My instances", exact: true }).click();
  const notificationForm = page.locator('section.card').filter({ has: page.getByRole('heading', { name: "Create my instance", exact: true }) });
  await notificationForm.getByRole('textbox', { name: "Instance name", exact: true }).fill('notifications');
  await notificationForm.getByRole('combobox', { name: "Model connection", exact: true }).selectOption({ label: 'alice-model · browser-model' });
  await notificationForm.getByText("Automatic failure notification", { exact: true }).click();
  await notificationForm.getByRole('checkbox', { name: "Notify automatically on failure", exact: true }).check();
  await notificationForm.getByRole('textbox', { name: "Failure notification resource ID", exact: true }).fill(notificationResourceId);
  await notificationForm.getByRole('textbox', { name: "Personal tool connection ID for failure notifications (optional)", exact: true }).fill(aliceToolConnectionId);
  const notificationInstance = await confirmed('POST', '/v1/instances', () => notificationForm.getByRole('button', { name: "Create instance", exact: true }).click());
  check(notificationInstance.failureNotification.resource.id === notificationResourceId, 'failure notification must persist on the personal instance, not the shared Agent');
  await page.getByRole('link', { name: "Open session", exact: true }).last().click();
  await page.getByRole('heading', { name: "New session", exact: true }).waitFor();
  await textbox("Task content").fill('browser-private-notification-input');
  const failedRun = await confirmed('POST', '/v1/runs', () => button("Send message").click());
  const failedCard = page.locator(`[data-run-id="${failedRun.id}"]`);
  await failedCard.locator('.status-failed').waitFor();
  for (let attempt = 0; attempt < 20; attempt++) {
    await failedCard.getByRole('button', { name: "Refresh notification status", exact: true }).click();
    if (await failedCard.getByText('Failure notification: Sent', { exact: true }).count()) break;
    await page.waitForTimeout(250);
  }
  await failedCard.getByText('Failure notification: Sent', { exact: true }).waitFor();
  const notificationReply = await page.request.get(`${config.toolBaseURL}/notification-status`, { headers: { authorization: 'Bearer synthetic-tool-key' } });
  const notifications = await notificationReply.json();
  check(notifications.length === 1 && notifications[0].data.runId === failedRun.id && notifications[0].body === 'invalid_output', 'actual Cortx output validation must trigger one host notification');
  check(!JSON.stringify(notifications).includes('browser-private-notification-input') && !JSON.stringify(notifications).includes('synthetic-'), 'host notification must not copy private task data or credentials');
  await page.reload();
  await failedCard.getByText('Failure notification: Sent', { exact: true }).waitFor();
  await page.screenshot({ path: `${config.artifactRoot}/failure-notifications.png`, fullPage: true });
  check(await button("Send message").isEnabled(), 'failed runs must unlock the next message');

  // Exercise the default renderer separately from the trusted native UI renderer.
  await nav("My agents");
  await button("New agent").click();
  await textbox(/^Name For named invocation/).fill('markdown-chat');
  await button("Create agent").click();
  await page.getByRole('heading', { name: 'markdown-chat', exact: true }).waitFor();
  await page.getByRole('tab', { name: "Versions and sharing", exact: true }).click();
  await button("Publish new version").click();
  await page.getByText('Published v1', { exact: true }).waitFor();
  await page.getByRole('tab', { name: "My instances", exact: true }).click();
  const chatForm = page.locator('section.card').filter({ has: page.getByRole('heading', { name: "Create my instance", exact: true }) });
  await chatForm.getByRole('textbox', { name: "Instance name", exact: true }).fill('markdown-chat');
  await chatForm.getByRole('combobox', { name: "Model connection", exact: true }).selectOption({ label: 'alice-model · browser-model' });
  await chatForm.getByRole('button', { name: "Create instance", exact: true }).click();
  await page.getByRole('link', { name: "Open session", exact: true }).last().click();
  await textbox("Task content").fill(samples.markdownTask);
  const chatFirst = await confirmed('POST', '/v1/runs', () => textbox("Task content").press('Enter'));
  await page.locator(`[data-run-id="${chatFirst.id}"] .status-succeeded`).waitFor();
  await page.locator('.user-message strong').filter({ hasText: samples.markdownEmphasis }).waitFor();
  await page.locator('.assistant-message strong').filter({ hasText: 'context-one' }).waitFor();
  await page.locator('.assistant-message table').waitFor();
  await page.locator('.assistant-message code').filter({ hasText: 'kubectl get pods' }).waitFor();
  const chatSessionUrl = page.url();
  await textbox("Task content").fill('[BROWSER-CONTINUE-2]');
  await textbox("Task content").press('Enter');
  await page.locator('.assistant-message strong').filter({ hasText: 'context-two' }).waitFor();
  check(page.url() === chatSessionUrl, 'second message must preserve its session');
  await page.reload();
  await page.locator('.assistant-message strong').filter({ hasText: 'context-two' }).waitFor();
  await button("Continue conversation").click();
  check(await textbox("Task content").evaluate(element => element === document.activeElement), 'continue action must focus the composer');
  await textbox("Task content").fill('[BROWSER-CONTINUE-3]');
  await textbox("Task content").press('Enter');
  await page.locator('.assistant-message strong').filter({ hasText: 'context-three' }).waitFor();
  check(page.url() === chatSessionUrl, 'reload must not create a different conversation');
  check((await page.locator('.status-succeeded').count()) === 3, 'all three turns must complete');
  check(await button("Send message").isEnabled(), 'completed conversation must remain usable');
  await page.screenshot({ path: `${config.artifactRoot}/markdown-conversation.png`, fullPage: true });
  await nav("Sessions");
  await inbox.locator('.session-row').first().waitFor();
  await inbox.locator('.session-row a').filter({ hasText:'BROWSER-CONTINUE-3' }).first().click();
  await page.locator('.assistant-message strong').filter({hasText:'context-three'}).waitFor();
  check(await button("Send message").evaluate(el=>el.getBoundingClientRect().bottom <= innerHeight),'desktop send action must fit the initial viewport');
  await page.screenshot({path:config.artifactRoot+'/workspace.png'});
  await page.setViewportSize({width:900,height:720});
  check(await page.getByRole('navigation',{name:"Main navigation"}).getByRole('link',{name:"Applications",exact:true}).isVisible(),'compact navigation must retain accessible links');
  check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'tablet conversation must fit');
  await page.reload();
  await page.locator('.assistant-message strong').filter({hasText:'context-three'}).waitFor();
  await page.screenshot({path:config.artifactRoot+'/tablet.png'});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('link',{name:"← Back to sessions"}).click();
  await inbox.locator('.session-row').first().waitFor();
  check(!await textbox("Task content").isVisible(),'narrow list should not compete with the conversation');
  await page.screenshot({path:config.artifactRoot+'/mobile-list.png',fullPage:true});
  await inbox.getByRole('combobox',{name:"My run instances"}).selectOption(chatFirst.instanceId);
  await inbox.locator('.session-row a').filter({hasText:'BROWSER-CONTINUE-3'}).click();
  await page.locator('.assistant-message strong').filter({hasText:'context-three'}).waitFor();
  check(await button("Send message").evaluate(el=>el.getBoundingClientRect().bottom <= innerHeight),'mobile send action must fit');
  await page.screenshot({path:config.artifactRoot+'/mobile-thread.png'});
  await textbox("Task content").fill('[BROWSER-WEB-REPLY]');
  await button("Send message").click();
  const source = page.locator('.assistant-message pre code').filter({hasText:samples.webReplyTitle});
  await source.waitFor();
  await button("Download HTML").waitFor();
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'HTML reply should fit on mobile');
  await page.reload();
  await source.waitFor();
  check(await source.evaluate(el => el.textContent.includes('<script>') && !el.querySelector('script') && !window.__artifactExecuted), 'restored HTML is inert source');
  const [webFile] = await Promise.all([page.waitForEvent('download'), button("Download HTML").click()]);
  check(webFile.suggestedFilename() === 'index.html', 'text reply has a fixed local filename');
  await webFile.saveAs(config.artifactRoot+'/reply.html');
  await page.setViewportSize({width:1440,height:1000});
  await nav("Connections");
  await page.getByRole('tab', {name:'Personal environments', exact:true}).click();
  await textbox("Environment name").fill('browser-environment');
  await textbox(/^Model-readable environment notes/).fill('Synthetic staging notes; no credentials.');
  await textbox(/^Tool-specific text configuration/).fill('{"REGION":"private-tool-region"}');
  const environment = await confirmed('POST', '/v1/environments', () => button("Create environment").click());
  await page.getByRole('heading', {name:'Environment browser-environment', exact:true}).waitFor();
  await textbox(/^Model-readable environment notes/).fill('Updated synthetic staging notes.');
  const changedEnvironment = await confirmed('PATCH', `/v1/environments/${environment.id}`, () => button("Save environment").click());
  check(changedEnvironment.revision === 2, 'environment update must advance its revision');
  await page.getByRole('button', {name:'browser-environment · v2', exact:true}).waitFor();
  await page.getByText("Recent environment and connection activity", {exact:true}).click();
  await confirmed('GET', '/v1/environment-audit', () => button("Refresh activity").click());
  await button("Delete environment").click();
  await confirmed('DELETE', `/v1/environments/${environment.id}`, confirmDialog);
  await page.getByRole('heading', {name:"New environment", exact:true}).waitFor();
  await page.getByRole('tab', {name:"Tool credentials", exact:true}).click();
  await textbox("Tool connection name").fill('disposable-browser-connection');
  await textbox(/^Exact origin/).fill(config.toolBaseURL);
  await textbox(/^Credential headers JSON/).fill('{"Authorization":"Bearer synthetic-tool-key"}');
  const disposable = await confirmed('POST', '/v1/tool-connections', () => button("Create tool connection").click());
  await page.getByRole('heading', {name:"Edit tool connection", exact:true}).waitFor();
  await button("Delete tool connection").click();
  await confirmed('DELETE', `/v1/tool-connections/${disposable.id}`, confirmDialog);
  await page.getByRole('heading', {name:"New tool connection", exact:true}).waitFor();
  await page.setViewportSize({width:1280,height:800});
  await button("Account menu").click();
  await button("Sign out").click();
  await login('browser-operator');
  await button("Account menu").click();
  await page.getByRole('link',{name:"Platform administration",exact:true}).click();
  await nav("Resources and applications");
  await page.getByRole('combobox',{name:"Directory"}).selectOption('application');
  await button("Disable application").first().click();
  await confirmDialog();
  await button("Enable application").first().waitFor();
  await button("Enable application").first().click();
  await button("Disable application").first().waitFor();
  await page.setViewportSize({width:1400,height:925});
  await nav("Platform overview");
  await page.getByText("Enabled users",{exact:true}).waitFor();
  await page.getByText("Enable application",{exact:true}).first().waitFor();
  await page.mouse.move(500,10);
  await page.screenshot({path:config.artifactRoot+'/overview-live.png'});
  await page.setViewportSize({width:375,height:812});
  check(await fits(),'populated overview fits mobile');
  check(await page.locator('.workspace').count()===1 && await page.locator('.stat-band').count()===1,'only one mobile dashboard');
  await page.mouse.move(2,2);
  await page.screenshot({path:config.artifactRoot+'/overview-mobile.png'});
  await page.locator('.audit-feed').scrollIntoViewIfNeeded();
  await page.screenshot({path:config.artifactRoot+'/overview-mobile-end.png'});
  const externalCoverage = ["receiveChannelWebhook", "receiveSlackWebhook", "receiveGiteaWebhook"];
  const coverage = config.operations
    .filter(
      (operation) =>
        !operation.external &&
        [...observed].some((entry) => {
          const [method, path, status] = entry.split(" ");
          const pattern =
            "^" +
            operation.path
              .split("/")
              .map((part) =>
                part.startsWith("{")
                  ? "[^/]+"
                  : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
              )
              .join("/") +
            "$";
          return (
            method === operation.method &&
            Number(status) >= 200 &&
            Number(status) < 300 &&
            new RegExp(pattern).test(path)
          );
        }),
    )
    .map((operation) => operation.id);
  const missing = config.operations
    .map((operation) => operation.id)
    .filter((id) => !coverage.includes(id) && !externalCoverage.includes(id));
  check(
    missing.length === 0,
    `uncovered successful operations: ${missing.join(", ")}`,
  );
  check(crashes.length === 0, `browser crashes: ${crashes.join("; ")}`);
  return {
    passed: true,
    agentId,
    instanceId,
    resources: [httpId, extensionId, pluginId, approvalResourceId],
    coverage,
    externalCoverage,
    operations: [...observed].sort(),
    assertions: [
      "advanced authoring from incomplete draft",
      "Agent/resource edits and grants",
      "revision validation/rollback/revocation",
      "own tool credential bindings",
      "authenticated HTTP result in native tool renderer",
      "offline SSE resume without duplicated increments",
      "keyboard skip link and mobile navigation",
      "JSON POST",
      "real tools",
      "incremental SSE",
      "persisted thinking",
      "second turn",
      "Enter send, Shift+Enter newline, busy/cancel/failure submission state and explicit continue focus",
      "default Markdown/GFM rendering with three real Cortx turns and history restored after reload",
      'opt-in finite guidance, explicit data/cost consent, per-Run limits and durable native decision events',
      "cancel",
      "delete",
      "Cookie reload",
      "native view/panel/settings/message/tool/command",
      "personal configuration replacement host",
      "platform navigation, real summary and audit feed, model search, draft-preserving editor, cancel revocation, keyboard close and narrow viewport",
      "two-user ownership",
      "public discovery",
      "own model bindings",
      "application Token revocation",
      "channel management, one-time pairing and binding revocation",
      "signed external webhook (protocol coverage, not a browser UI action)",
      "Slack channel configuration, signed pairing and real Run reply (local Slack protocol fixture)",
      "Gitea channel configuration, authenticated personal identity, raw signed event and actual Cortx Run (local Gitea protocol fixture)",
      "responsive layout",
      "application setup, scoped API session, one owner approval across two inboxes, archived history, narrow viewport, draft isolation and audit evidence",
      "native human approval survives reload, gates a real HTTP write, and rejects denial/cancellation writes",
      'native artifact approval, persisted owner-only report, inert preview, attachment download and permanent deletion after reload',
      "guided bounded delegation executes a real native background child, waits for its result, and restores grouped tool events after reload",
      'personal failure notification configuration, actual Cortx invalid output, one metadata-only host POST, persisted delivery state and page refresh',
    ],
  };
}
