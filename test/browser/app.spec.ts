// Loads the built app in Chromium, signs in, and screenshots each view at
// the project's width (playwright.config.ts) into dist/screenshots/, failing
// on any console error or uncaught exception. Run it, and attach the
// screenshots to the PR, for every UI change:
//
//   npx playwright install chromium   # once
//   npm run test:browser
//
// By default the GitHub API answers from the fixtures (test/e2e/
// fixture-api.ts) and nothing leaves the machine; BROWSER_DATA picks one
// of its FIXTURE_DATA (default `group`). With REVIEW_LIVE_TOKEN set, it
// is a dry run against live data read with that token instead: reads go
// to api.github.com, and any write, which an approval or answer would be,
// is aborted and fails the test. Its screenshots (live-*.png) show what
// the token reads, so they stay off public PRs. Either way it also writes
// [live-]report-<project>.md, the page's status phrases and problem counts
// (test/e2e/live-report.ts), which .github/workflows/live.yml posts for agents.

import { type Dialog, expect, type Page, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { CHAT_CONFIG } from "../../src/github/chatconfig.ts";
import { DECISION, FIXTURE_DATA, type FixtureData, FIXTURE_TOKEN, fixtureResponse, isWrite, SESSION_DOMAIN, SESSION_ENDPOINT } from "../e2e/fixture-api.ts";
import { countProblems, DIAGNOSTICS, diagnosticTexts, liveReport, type ViewReport } from "../e2e/live-report.ts";

const API = "https://api.github.com";
const SCREENSHOT_DIR = "dist/screenshots";
const SETTLE_MS = 500;
const LIVE_TOKEN = process.env.REVIEW_LIVE_TOKEN;
const DATA = (process.env.BROWSER_DATA ?? "group") as FixtureData;
if (!FIXTURE_DATA.includes(DATA)) throw new Error(`BROWSER_DATA=${DATA}: not one of ${FIXTURE_DATA.join(", ")}`);

test("configured chat attaches to an existing conversation and ends without retry", async ({ page }) => {
  test.skip(!process.env.BROWSER_HOSTED || !!LIVE_TOKEN, "hosted fixture only");
  problems = await serve(page);
  await page.route("**/api/v1/state", (route) => route.fulfill({ json: { schema: "review-service/v1" } }));
  await page.route("**/api/acp", (route) => route.fulfill({ json: [{ id: "fixture-one", label: "Provider A" }, { id: "fixture-two", label: "Provider B" }] }));
  let requests: string[] = [];
  let end = () => {};
  let clients = 0;
  await page.routeWebSocket("**/api/acp/*", (socket) => {
    expect(socket.url()).toContain("/api/acp/fixture-two");
    if (++clients > 1) { socket.close(); return; }
    end = () => socket.close();
    socket.onMessage((wire) => {
      const m = JSON.parse(String(wire)); requests.push(m.method);
      if (m.id) socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: 1 } : { sessionId: "session" } }));
    });
  });
  await page.goto("#inbox");
  await page.getByRole("button", { name: "Configured chat", exact: true }).click();
  expect(requests).toEqual([]);
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("fixture-two");
  const pane = page.getByRole("region", { name: "Session chat" });
  await expect(pane.locator(".chat-state")).toHaveText("connected");
  await expect(pane.getByRole("button", { name: "New session", exact: true })).toHaveCount(0);
  await expect(pane.locator(".chat-status")).toContainText("existing conversation");
  expect(requests.filter((m) => m === "session/new")).toHaveLength(1);
  end();
  await expect(pane.locator(".chat-status")).toContainText("Session ended");
  await expect(pane.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(pane.locator(".chat-status")).toContainText("session server restarted");
  await expect(pane.getByRole("button", { name: "Start fresh", exact: true })).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "Attach", exact: true })).toBeHidden();
  await pane.getByRole("combobox", { name: "Provider", exact: true }).selectOption("");
  await pane.getByRole("combobox", { name: "Provider", exact: true }).selectOption("fixture-two");
  await expect(pane.getByRole("button", { name: "Attach", exact: true })).toBeHidden();
  expect(clients).toBe(1);
  await screenshot(page, "configured-chat-ended");
  expect(problems).toEqual([]);
});

test("a local control-app's start link signs in without a token, and a refused one changes nothing", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "fixture only");
  const first = "0123456789abcdef".repeat(4);
  const second = "fedcba9876543210".repeat(4);
  const third = "0f1e2d3c4b5a6978".repeat(4);
  const stale = "00112233aabbccdd".repeat(4);
  // The first session secret for each link in this fixture.
  const bought = (link: string) => link.slice(1) + link[0];
  const local = { link: first, held: new Set<string>(), checked: [] as string[], authorizations: new Set<string | undefined>(), revoked: [] as string[], issued: 0 };
  const restart = (link: string) => Object.assign(local, { link, held: new Set<string>(), issued: 0 });
  let enter!: () => void;
  const firstConfirmation = new Promise<void>((resolve) => { enter = resolve; });
  // The sign-ins the terminal would confirm: each ticket's link, in order.
  const waiting = new Map<string, string>();
  const tickets: string[] = [];
  const promptedCodes: string[] = [];
  // Writes that reached the proxy, which refuses them.
  const writes: string[] = [];
  const open = async (p: Page) => {
    const problems = await serve(p);
    // What a local control-app serves: the hosted build's marker and connect-src.
    await p.route("**/", async (route) => {
      const response = await route.fetch();
      const html = (await response.text())
        .replace("connect-src https://api.github.com", "connect-src 'self' https://api.github.com")
        .replace("</head>", '<meta name="local-session" content="enabled"></head>');
      await route.fulfill({ response, body: html });
    });
    await p.route("**/api/session", async (route) => {
      const secret = route.request().headers().authorization?.replace("Bearer ", "") ?? "";
      local.checked.push(secret);
      const headers = { "x-control-app-session": "1" };
      if (route.request().method() === "DELETE") {
        if (!local.held.delete(secret)) return route.fulfill({ status: 401, headers });
        local.revoked.push(secret);
        return route.fulfill({ status: 204, headers });
      }
      if (local.held.has(secret)) return route.fulfill({ status: 204, headers });
      if (secret !== local.link) return route.fulfill({ status: 401, headers });
      const ticket = route.request().headers()["x-control-app-sign-in"];
      if (ticket === undefined) {
        const code = (promptedCodes.length + 1).toString(16).padStart(12, "0");
        promptedCodes.push(code);
        tickets.push(code.repeat(6).slice(0, 64));
        waiting.set(tickets.at(-1)!, secret);
        return route.fulfill({ status: 202, json: { code, ticket: tickets.at(-1) }, headers });
      }
      expect(waiting.get(ticket)).toBe(secret);
      // Of the first link's sign-ins, the terminal confirms only the first browser's.
      if (secret === first) await (ticket === tickets[0] ? firstConfirmation : new Promise<void>(() => {}));
      const session = local.issued++ === 0 ? bought(secret) : local.issued.toString(16).padStart(64, "0");
      waiting.delete(ticket);
      local.held.add(session);
      return route.fulfill({ json: { session }, headers });
    });
    await p.route("**/api/github/**", (route) => {
      const req = route.request();
      local.authorizations.add(req.headers().authorization);
      const path = new URL(req.url()).pathname.slice("/api/github".length);
      const headers = { "x-control-app-session": "1" };
      if (isWrite(req.method(), path, req.postData() ?? undefined)) {
        writes.push(`${req.method()} ${path}`);
        return route.fulfill({ status: 403, json: { message: "control-app: a local session only reads; sign out and paste a token to write" }, headers });
      }
      if (path === "/repos/cgwalters-forge/tracker") return route.fulfill({ json: { default_branch: "main", permissions: { push: true } }, headers });
      return route.fulfill({ json: fixtureResponse(DATA, req.method(), path, req.postData() ?? undefined), headers });
    });
    return problems;
  };
  const signedIn = async (p: Page) => {
    await expect(p.locator(".published")).not.toHaveText(/^Reading/);
    await expect(p.locator(".signin")).toHaveCount(0);
    expect(new URL(p.url()).hash).toBe("");
  };
  // A link opened in a tab that already shows the app, which changes only the fragment.
  const openLink = async (secret: string) => {
    const loaded = page.waitForEvent("load");
    await page.evaluate((s) => { window.location.hash = `#session=${s}`; }, secret);
    await loaded;
  };
  const kept = (p: Page) => p.evaluate(() => [localStorage.getItem("review.local-session"), localStorage.getItem("review.token")]);
  problems = await open(page);
  const direct: string[] = [];
  page.on("request", (req) => { if (req.url().startsWith(`${API}/`)) direct.push(req.url()); });

  const started = page.waitForResponse("**/api/session");
  await page.goto(`/#session=${first}`);
  const { code } = await (await started).json() as { code: string };
  await expect(page.locator("#notice")).toContainText(code);
  await expect(page.locator("#notice")).toContainText("press Enter");
  // The open exchange deliberately keeps the page from becoming network-idle.
  await page.screenshot({ path: `dist/screenshots/local-session-confirm-${test.info().project.name}.png` });
  // Another browser waiting at the same time gets its own code.
  const busy = await page.context().newPage();
  const busyProblems = await open(busy);
  const busyStarted = busy.waitForResponse("**/api/session");
  await busy.goto(`/#session=${first}`);
  const { code: busyCode } = await (await busyStarted).json() as { code: string };
  expect(busyCode).not.toBe(code);
  await expect(busy.locator("#notice")).toContainText(busyCode);
  await busy.close();
  expect(busyProblems).toEqual([]);
  enter();
  await signedIn(page);
  await expect(page.locator("#writes")).toHaveText("Read-only · Enable writes");
  expect(await kept(page)).toEqual([bought(first), null]);
  await screenshot(page, "local-session");
  // A local session stays read-only, and says how to write instead.
  const dialogs: string[] = [];
  const noted = (d: Dialog) => { dialogs.push(d.message()); void d.dismiss(); };
  page.on("dialog", noted);
  await page.locator("#menu-toggle").click();
  await page.locator("#writes").click();
  await expect(page.locator("#notice")).toContainText("sign out and paste a token");
  await expect(page.locator("#writes")).toHaveText("Read-only · Enable writes");
  await page.locator("#menu-toggle").click();
  page.off("dialog", noted);
  expect(dialogs).toEqual([]);
  // Another tab at the plain address is signed in too.
  const tab = await page.context().newPage();
  const tabProblems = await open(tab);
  await tab.goto("/");
  await signedIn(tab);
  await tab.close();
  expect(tabProblems).toEqual([]);
  // Reopening the link while signed in checks the session without trading.
  const checkedBeforeReopen = local.checked.length;
  await openLink(first);
  await signedIn(page);
  expect(local.checked.slice(checkedBeforeReopen)).toEqual([bought(first)]);
  expect(await kept(page)).toEqual([bought(first), null]);
  // The service restarted, and its new link is opened in this tab.
  restart(second);
  await openLink(second);
  await signedIn(page);
  expect(await kept(page)).toEqual([bought(second), null]);
  expect(local.authorizations).toContain(`Bearer ${bought(second)}`);
  // Only session secrets reach the proxy, never a link's.
  expect([...local.authorizations].every((a) => a === `Bearer ${bought(first)}` || a === `Bearer ${bought(second)}`)).toBe(true);
  expect(direct).toEqual([]);

  // A remembered token, then a link the service doesn't hold: the token and its cache stay.
  await page.locator("#menu-toggle").click();
  const signedOut = page.waitForEvent("load");
  await page.locator("#signout").click();
  await signedOut;
  expect(local.revoked).toEqual([bought(second)]);
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator("#remember").check();
  await page.locator(".signin button[type=submit]").click();
  await signedIn(page);
  const databases = () => page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  const cached = await databases();
  expect(cached.length).toBeGreaterThan(0);
  // A new run's link: its session leaves the remembered token's cache alone, also on sign-out.
  restart(third);
  await openLink(third);
  await signedIn(page);
  expect(await kept(page)).toEqual([bought(third), FIXTURE_TOKEN]);
  expect(await databases()).toEqual(cached);
  await page.locator("#menu-toggle").click();
  const localSignedOut = page.waitForEvent("load");
  await page.locator("#signout").click();
  await localSignedOut;
  await signedIn(page);
  expect(await kept(page)).toEqual([null, FIXTURE_TOKEN]);
  expect(await databases()).toEqual(cached);
  await openLink(stale);
  await signedIn(page);
  expect(local.checked.at(-1)).toBe(stale);
  expect(await kept(page)).toEqual([null, FIXTURE_TOKEN]);
  expect(await databases()).toEqual(cached);
  expect(local.authorizations).not.toContain(`Bearer ${stale}`);
  // Without a saved token, the sign-in page points at the printed link.
  await page.evaluate(() => localStorage.removeItem("review.token"));
  await openLink(stale);
  await expect(page.locator(".signin .warn")).toContainText("Open the link it printed when it started");
  // The same link can sign in again after Sign out.
  await openLink(third);
  await signedIn(page);
  expect(local.revoked).toEqual([bought(second), bought(third)]);
  expect((await kept(page))[0]).not.toBe(bought(third));
  expect(promptedCodes).toHaveLength(5);
  expect(writes).toEqual([]);
  // The refused checks' 401s are expected here; anything else is not.
  expect(problems.filter((p) => !/status of 401/.test(p))).toEqual([]);
});

/** Answers or passes the app's requests, and collects what went wrong. */
async function serve(page: Page, data: FixtureData = DATA): Promise<string[]> {
  const problems: string[] = [];
  await page.route("**/api/acp", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/state", (route) => route.fulfill({ json: { schema: "review-service/v1" } }));
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  page.on("pageerror", (e) => problems.push(`uncaught: ${e.message}`));
  // Anything but the app and the API, which the CSP forbids anyway.
  await page.route((url) => url.origin !== API && !url.href.startsWith(test.info().project.use.baseURL!), (route) => {
    problems.push(`unexpected request: ${route.request().url()}`);
    return route.abort();
  });
  await page.route(`${API}/**`, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ?? undefined;
    if (isWrite(req.method(), path, body)) {
      problems.push(`refused write: ${req.method()} ${path}`);
      return route.abort();
    }
    if (LIVE_TOKEN) return route.continue();
    return route.fulfill({ json: fixtureResponse(data, req.method(), path, body) });
  });
  return problems;
}

// The live report's views and problems, written after the test however it ends.
const views: ViewReport[] = [];
let problems: string[] = [];

test.beforeEach(() => {
  views.length = 0;
  problems = [];
});

test.afterEach(async ({ page }) => {
  const info = test.info();
  // The spec's line from the stack, not the message, which quotes the page.
  const spec = relative(process.cwd(), info.file);
  const line = info.errors.map((e) => e.stack?.split(`${info.file}:`)[1]?.match(/^\d+/)?.[0]).find(Boolean);
  // Where it stopped, when a failure cut the views short; the page may be gone.
  if (info.errors.length) views.push(await pageText(page, "at failure").catch(() => ({ view: "at failure (page unreadable)", texts: [] })));
  const failedAt = info.errors.length ? (line ? `${spec}:${line}` : spec) : null;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const prefix = LIVE_TOKEN ? "live-" : "";
  writeFileSync(`${SCREENSHOT_DIR}/${prefix}report-${info.project.name}.md`, liveReport(info.project.name, views, countProblems(problems, failedAt)));
});

/** The page's diagnostics, for the report. */
async function pageText(page: Page, view: string): Promise<ViewReport> {
  return { view, texts: await page.evaluate(diagnosticTexts, DIAGNOSTICS) };
}

async function screenshot(page: Page, view: string) {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(SETTLE_MS);
  await page.evaluate(() => window.scrollTo(0, 0));
  const prefix = LIVE_TOKEN ? "live-" : "";
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${prefix}${view}-${test.info().project.name}.png`, fullPage: true });
  views.push(await pageText(page, view));
}

test("Needs you and Status render without errors", async ({ page }) => {
  problems = await serve(page);
  await page.goto("#inbox");
  await expect(page).toHaveTitle("Control app");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Control app");
  await page.locator(".signin input[type=password]").fill(LIVE_TOKEN ?? FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  await expect(page.locator(".published")).toBeVisible();
  await expect(page.locator(".published")).not.toHaveText(/^Reading/);
  // No service is configured: publications, their ages and live run lists
  // must load using only GitHub (serve refuses every other origin).
  await expect(page.locator("#writes")).toHaveText("Read-only · Enable writes");
  await expect(page.locator("body")).not.toContainText("server unavailable");
  if (!LIVE_TOKEN) {
    const run = page.getByRole("button", { name: "Run a pass now", exact: true });
    await expect(run).toBeDisabled();
    await page.getByRole("button", { name: "Check pass availability", exact: true }).click();
    await expect(run).toBeEnabled();
    await expect(page.locator(".run-pass-control [role=status]")).toContainText("No active pass found");
    // Keyboard cancellation must leave the write untouched (serve refuses writes).
    page.once("dialog", (dialog) => dialog.dismiss());
    await run.focus();
    await page.keyboard.press("Enter");
    await expect(run).toBeEnabled();
    // Live agents from the Actions API: one row per run, each with Cancel, within the page's width.
    const live = page.locator(".live-run");
    await expect(live).toHaveCount(3);
    await expect(live.first()).toContainText("bootc-dev/cgwalters-devspace-sandbox#36");
    await expect(live.getByRole("button", { name: "Cancel" })).toHaveCount(3);
    await expect(page.locator(".live-agents")).not.toContainText("Incomplete:");
    await expect(page.locator(".live-agents")).not.toContainText("39698121265");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator(".live-agents").screenshot({ path: `${SCREENSHOT_DIR}/agents-${test.info().project.name}.png` });
  }
  await screenshot(page, "inbox");
  if (!LIVE_TOKEN && DATA !== "259") {
    const focus = page.getByRole("region", { name: "Focus", exact: true });
    await expect(focus).toBeVisible();
    const card = focus.locator(".focus-card").first();
    const openChild = card.getByRole("link", { name: "Issue 3", exact: true });
    const doneChild = card.getByRole("link", { name: "Issue 4", exact: true });
    await expect(card).not.toHaveAttribute("open");
    await expect(openChild).toBeHidden();
    await focus.screenshot({ path: `${SCREENSHOT_DIR}/focus-${test.info().project.name}.png` });
    await card.locator(":scope > summary").click();
    await expect(openChild).toBeVisible();
    await expect(doneChild).toBeHidden();
    const epicRun = card.locator(".focus-runs li").filter({ has: page.getByRole("link", { name: "o/runner/42", exact: true }) });
    await expect(epicRun.getByRole("link", { name: "o/runner/42", exact: true })).toHaveAttribute("href", "https://github.com/o/runner/actions/runs/42");
    await expect(epicRun.getByRole("link", { name: "o/t#1", exact: true })).toHaveAttribute("href", "https://github.com/o/t/issues/1");
    await focus.screenshot({ path: `${SCREENSHOT_DIR}/focus-expanded-${test.info().project.name}.png` });
    await card.locator(".focus-done > summary").click();
    await expect(doneChild).toBeVisible();
    await card.locator(".focus-done > summary").click();
    await expect(doneChild).toBeHidden();
    await page.reload();
    await expect(page.locator(".published")).not.toHaveText(/^Reading/);
    await expect(focus.locator(".focus-card").first()).toHaveAttribute("open");
    await expect(focus.getByRole("link", { name: "Issue 3", exact: true })).toBeVisible();
    await expect(focus.getByRole("link", { name: "Issue 4", exact: true })).toBeHidden();
    await expect(focus.getByRole("link", { name: "o/runner/41" })).toHaveAttribute("href", "https://github.com/o/runner/actions/runs/41");
    await focus.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const today = page.getByRole("region", { name: "Today", exact: true });
    await expect(today).toBeVisible();
    await expect(today.getByText("3", { exact: true })).toBeVisible();
    await expect(today).toContainText("Incomplete pass history");
    await expect(today).toContainText("By pool: claude 2 · unknown 1");
    await expect(today.locator(".today-cost")).toContainText("$3.00 at list prices");
    await today.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await today.screenshot({ path: `${SCREENSHOT_DIR}/today-${test.info().project.name}.png` });
  }

  await page.goto("#status");
  // Scheduler passes where agent-board publishes holds.passes, else the pass view's Poller passes.
  await expect(page.getByRole("heading", { name: /^(Scheduler|Poller) passes$/ })).toBeVisible();
  if (!LIVE_TOKEN) {
    const board = page.getByRole("region", { name: "Repositories", exact: true });
    await expect(board.getByRole("table")).toHaveCount(DATA === "259" ? 2 : 3);
    await expect(board.getByRole("cell", { name: "3", exact: true })).toBeVisible();
    await expect(board.getByText(/1 items omitted/)).toBeVisible();
    const entry = board.getByRole("link", { name: "Run a pass now" });
    await entry.focus();
    await expect(entry).toBeFocused();
    if (DATA !== "259") {
      const observations = board.getByText("Maintainer observations", { exact: true });
      await expect(observations).toHaveCount(2);
      for (const summary of await observations.all()) await summary.click();
      await expect(board.getByText("Merge-queue depth: 2.", { exact: true })).toBeVisible();
      await expect(board.getByText("Merge-queue depth: unknown (repository undecided this pass).", { exact: true })).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await screenshot(page, "status");

  expect(problems).toEqual([]);
});

test("expired browser token returns to sign-in and forgets it", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "offline authentication regression");
  problems = await serve(page);
  // A real HTTP 401 logs a browser console error; it is expected here only.
  await page.route(`${API}/user`, (route) => route.fulfill({ status: 401, json: { message: "Bad credentials" } }));
  await page.goto("#inbox");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  await expect(page.locator(".signin .warn")).toContainText("expired or was revoked");
  await expect(page.locator("#writes")).toBeHidden();
  expect(await page.evaluate(() => [sessionStorage.getItem("review.token"), localStorage.getItem("review.token")])).toEqual([null, null]);
  expect(problems.filter((p) => !p.includes("401"))).toEqual([]);
});

test("writes require session opt-in and reload returns to read-only", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "offline write policy regression");
  problems = await serve(page);
  await page.route(`${API}/repos/cgwalters-forge/tracker`, (route) => route.fulfill({ json: { default_branch: "main", permissions: { push: true } } }));
  await page.goto("#inbox");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  await expect(page.locator(".published")).toBeVisible();
  await page.getByRole("button", { name: "Check pass availability", exact: true }).click();
  const run = page.getByRole("button", { name: "Run a pass now", exact: true });
  await expect(run).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await run.click();
  await expect(page.locator(".run-pass-control [role=status]")).toContainText("Read-only session");
  // serve would record any attempted dispatch as a refused write.
  expect(problems).toEqual([]);
  await page.getByRole("button", { name: "More", exact: true }).click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.locator("#writes").click();
  await expect(page.locator("#writes")).toHaveText("Read-only · Enable writes");
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#writes").click();
  await expect(page.locator("#writes")).toHaveText("Writes enabled · Make read-only");
  await screenshot(page, "write-policy");
  await page.getByRole("button", { name: "More", exact: true }).click();
  let dispatches = 0;
  await page.route(`${API}/repos/cgwalters-forge/tracker/actions/workflows/poll.yml/dispatches`, (route) => {
    dispatches++;
    return route.fulfill({ status: 422, json: { message: "Workflow refused the dispatch" } });
  });
  await page.getByRole("button", { name: "Check pass availability", exact: true }).click();
  await expect(run).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await run.click();
  await expect(page.locator(".run-pass-control [role=status]")).toContainText("Workflow refused the dispatch");
  expect(dispatches).toBe(1);
  await page.reload();
  await expect(page.locator("#writes")).toHaveText("Read-only · Enable writes");
  expect(problems.filter((p) => !p.includes("422"))).toEqual([]);
});

test("an open item offers the operator a read-only-guarded agent dispatch", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "offline item fixture");
  problems = await serve(page);
  const issue = { __typename: "Issue", id: "I_5", title: "Fix the flaky poll", body: "The poll times out about once a day.", url: "https://github.com/cgwalters-forge/tracker/issues/5", state: "OPEN", projectItems: { nodes: [], pageInfo: { hasNextPage: false } } };
  await page.route(`${API}/graphql`, (route) => route.request().postData()?.includes("issue(number:$number)")
    ? route.fulfill({ json: { data: { repository: { issue } } } }) : route.fallback());
  await page.goto("#issue/cgwalters-forge/tracker/5");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  const form = page.locator("form.item-dispatch");
  await expect(form).toBeVisible();
  await form.getByLabel("Brief").fill("Find why the poll times out.");
  page.once("dialog", (dialog) => dialog.accept());
  await form.getByRole("button", { name: "Dispatch" }).click();
  await expect(form.getByRole("status")).toContainText("Read-only session");
  await screenshot(page, "item-dispatch");
  expect(problems).toEqual([]);
});

test("Act now's decisions come first, with labelled needs-human issues read-only", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "the decisions fixture is synthetic");
  problems = await serve(page, "decisions");
  await page.goto("#inbox");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  const actNow = page.getByRole("region", { name: "Act now", exact: true });
  await expect(actNow).toBeVisible();
  await expect(actNow.locator(".act-now-gap")).toContainText("incomplete: Act now may be missing decisions");
  const first = actNow.locator("ol > li").first();
  await expect(first).toContainText("Which promotion posture? · unblocks 12");
  await expect(first.getByRole("link", { name: DECISION })).toHaveAttribute("href", `https://github.com/${DECISION.replace("#", "/issues/")}`);
  // agent-board#308 is published, so only tracker#1401 is listed from the label.
  const labelled = actNow.locator(".act-now-labelled li");
  await expect(labelled).toHaveCount(1);
  await expect(labelled.getByRole("link", { name: "cgwalters-forge/tracker#1401" })).toHaveAttribute("href", "https://github.com/cgwalters-forge/tracker/issues/1401");
  await expect(labelled).toContainText("unblocks unknown");
  await expect(actNow.locator(".act-now-labelled").locator("button, input, form")).toHaveCount(0);
  const focus = page.getByRole("region", { name: "Focus", exact: true });
  await expect(focus).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  const top = (await actNow.boundingBox())!.y;
  expect(top).toBeLessThan((await focus.boundingBox())!.y);
  expect(top).toBeLessThan(page.viewportSize()!.height / 2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const activity = page.getByRole("region", { name: "Published activity", exact: true });
  await expect(activity).toBeVisible();
  await expect(activity).toContainText("Pass failure");
  await expect(activity).toContainText("global fact; not a run receipt");
  expect(await actNow.evaluate((el) => el.parentElement!.nextElementSibling!.querySelector(".published-activity") !== null)).toBe(true);
  expect(await activity.locator(".activity-row").evaluateAll((rows) => rows.every((r) => r.querySelector("a[href^='https://github.com/']")))).toBe(true);
  await activity.screenshot({ path: `${SCREENSHOT_DIR}/activity-${test.info().project.name}.png` });
  await screenshot(page, "decisions");
  await page.screenshot({ path: `${SCREENSHOT_DIR}/decisions-top-${test.info().project.name}.png` });
  expect(problems).toEqual([]);
});

/** The agent's reply in the chat test: one proposal the app can show, one of a kind the schema lacks. */
const PROPOSALS = [
  "I can't write, but here is what I'd do:",
  "```agent-board-action",
  JSON.stringify({ schema: "agent-board/operator-action/v1", title: "Close the finished chat issue", why: "Its pull request merged and nothing is left to do.", actions: [
    { type: "close_issue", repo: "cgwalters-forge/review", number: 275, reason: "Done in the merged pull request; closing." },
    { type: "add_label", repo: "cgwalters-forge/review", number: 275, label: "shipped" },
  ] }, null, 2),
  "```",
  "And a follow-up comment:",
  "```agent-board-action",
  JSON.stringify({ schema: "agent-board/operator-action/v1", title: "Thank the reviewer", why: "Courtesy.", actions: [{ type: "comment_issue", repo: "cgwalters-forge/review", number: 275, body: "Thanks!" }] }),
  "```",
].join("\n");

test("Chat shows an agent's proposals as preview cards", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "the session socket is answered here, from fixtures only");
  problems = await serve(page);
  // Swap the deployment domain for the fixture domain in both config and CSP.
  await page.route((url) => url.href === test.info().project.use.baseURL || url.href === `${test.info().project.use.baseURL}app.js`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll(CHAT_CONFIG!.tailnetDomain, SESSION_DOMAIN) });
  });
  // The session bridge: ACP over the socket, answering a prompt with the proposals.
  let running = true;
  await page.routeWebSocket(SESSION_ENDPOINT, (ws) => ws.onMessage((text) => {
    const m = JSON.parse(String(text));
    const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    const update = (cursor: number, text: string) => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "session", _meta: { botHarness: { cursor } }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
    if (m.method === "initialize") reply({ protocolVersion: 1 });
    else if (m.method === "session/new") {
      update(1, "x".repeat(512 * 1024)); // Frame overhead puts the replay above the browser limit.
      reply({ sessionId: "session", _meta: { botHarness: { cursor: 1 } } });
    } else if (m.method === "_session/status" && m.params.sessionId === "session") reply({ running });
    else if (m.method === "session/prompt") {
      update(2, PROPOSALS);
      reply({ stopReason: "end_turn" });
    }
  }));
  await page.goto("#inbox");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  await page.getByRole("button", { name: "Start a chat", exact: true }).first().click();
  const chat = page.getByRole("region", { name: "Session chat" });
  await expect(chat.getByText("This chat is public.", { exact: false })).toBeVisible();
  await chat.getByRole("button", { name: "Attach", exact: true }).click();
  await expect(chat.getByText("Attached; waiting for the agent's turn to finish…")).toBeVisible();
  await expect(chat.getByRole("button", { name: "Leave", exact: true })).toBeEnabled();
  await expect(chat.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(chat.getByRole("button", { name: "Cancel turn", exact: true })).toBeEnabled();
  await expect(chat.getByRole("button", { name: "End session", exact: true })).toBeEnabled();
  running = false;
  await expect(chat.locator(".chat-state")).toHaveText("connected");
  await expect(chat.getByText("Some session output is unavailable here.", { exact: false })).toBeVisible();
  await chat.getByRole("textbox", { name: "Prompt" }).fill("Anything to close?");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const cards = chat.locator(".chat-proposal");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Close the finished chat issue");
  await expect(cards.nth(1)).toContainText("is not in the operator action schema");
  await expect(chat.locator(".chat-proposal button")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await chat.getByRole("button", { name: "Full screen" }).click();
  // The log scrolls on its own: show the cards, not the message above them.
  await cards.first().evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(SETTLE_MS);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chat-${test.info().project.name}.png` });
  expect(problems).toEqual([]);

  const draft = chat.getByRole("textbox", { name: "Prompt" });
  await draft.fill("Unsent draft");
  await chat.getByRole("button", { name: "Leave", exact: true }).click();
  await page.route(/\/actions\/workflows\/supervisor\.yml\/runs\?/, (route) => route.fulfill({ status: 401, json: { message: "Bad credentials" } }), { times: 1 });
  await chat.getByRole("button", { name: "Check", exact: true }).click();
  await expect(page.locator(".signin .warn")).toContainText("expired or was revoked");
  await page.route(`${API}/user`, (route) => route.fulfill({ status: 401, json: { message: "Bad credentials" } }), { times: 1 });
  const rejectedForm = await page.locator(".signin").elementHandle();
  await page.locator(".signin input[type=password]").fill(`${FIXTURE_TOKEN}invalid`);
  await page.locator(".signin button[type=submit]").click();
  await rejectedForm.waitForElementState("hidden");
  await expect(page.locator(".signin .warn")).toContainText("expired or was revoked");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue("Unsent draft");
  await expect(cards).toHaveCount(0);
  expect(problems.filter((p) => !p.includes("401"))).toEqual([]);
});

test("Chat warns before Start and lets the operator retry a declined session", async ({ page }) => {
  test.skip(!!LIVE_TOKEN, "dispatch is answered here, from fixtures only");
  problems = await serve(page);
  let dispatches = 0;
  const actions = `${API}/repos/cgwalters-forge/tracker/actions`;
  await page.route(`${actions}/workflows/supervisor.yml/runs?**`, (route) => route.fulfill({ json: { workflow_runs: [] } }));
  await page.route(`${actions}/workflows/supervisor.yml/dispatches`, (route) => route.fulfill({ json: { workflow_run_id: 100 + ++dispatches } }));
  const run = { run_attempt: 1, event: "workflow_dispatch", display_title: "supervisor" };
  await page.route(`${actions}/runs/101`, (route) => route.fulfill({ json: { ...run, id: 101, status: "completed", conclusion: "failure" } }));
  await page.route(`${actions}/runs/101/attempts/1/jobs?**`, (route) => route.fulfill({ json: { jobs: [{ name: "health", steps: [{ name: "Fail a manual prompt the trigger declined", conclusion: "failure" }] }] } }));
  await page.goto("#inbox");
  await page.locator(".signin input[type=password]").fill(FIXTURE_TOKEN);
  await page.locator(".signin button[type=submit]").click();
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#writes").click();
  await expect(page.locator("#writes")).toHaveText("Writes enabled · Make read-only");
  await more.click();
  await page.getByRole("button", { name: "Start a chat", exact: true }).first().click();
  const chat = page.getByRole("region", { name: "Session chat" });
  await expect(chat.getByText("This chat is public.", { exact: false })).toBeVisible();
  await chat.getByRole("button", { name: "Start session", exact: true }).click();
  await expect(chat.locator(".chat-status")).toContainText("The supervisor declined this chat", { timeout: 10_000 });
  await screenshot(page, "chat-declined");
  await chat.getByRole("button", { name: "Start again", exact: true }).click();
  await expect.poll(() => dispatches).toBe(2);
  expect(problems).toEqual([]);
});
