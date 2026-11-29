import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { AcpClient, TAILNET_STEP, chatPanel, derivedEndpoint, findLiveRuns, stageText, type ChatTiming, type RunStage } from "../src/github/chat.ts";
import { CHAT_CONFIG, chatEndpoint, parseChatConfig, type ChatConfig } from "../src/github/chatconfig.ts";
import { GitHub } from "../src/github/api.ts";
import { MaybeSentError } from "../src/github/backend.ts";
import { chatButton, chatItem, sessionInputs, startChatButton, type ChatAnswer, type ChatItem } from "../src/github/chatitem.ts";
import { parseNeedsYou } from "../src/github/holds.ts";
import { publishedCards } from "../src/github/inbox.ts";
import { rawAsk, rawNeedsYou, realNeedsYouSnapshot, scriptedFetch } from "./helpers.ts";

// The app's page, so the real main.ts hooks can be imported for the chat's Answer.
const win = new JSDOM(readFileSync(new URL("../static/index.html", import.meta.url), "utf8"), { url: "https://review.example/" }).window;
Object.assign(globalThis, { window: win, document: win.document, Node: win.Node, HTMLElement: win.HTMLElement,
  ResizeObserver: class { observe() {} disconnect() {} }, fetch: async () => { throw new Error("network forbidden"); } });
const { inboxHooks } = await import("../src/github/main.ts");
const config = { tailnetDomain: "example.ts.net", sources: [{ repo: "owner/repo", workflow: "session.yml", issue: 1, publisher: "publisher" }] };
// The shipped configuration's shape, with the session wrapper's real status comment.
const live: ChatConfig = { tailnetDomain: "tailf2eb8.ts.net", sources: [{ repo: "cgwalters-forge/tracker", workflow: "session.yml", issue: 728, publisher: "cgwalters-bot" }] };
const RUN = 39062677132;
const ITEM: ChatItem = { ref: "public/project#157", title: "An item title", pool: "openai" };
const endpointComment = (id: number) => ({
  user: { login: "cgwalters-bot" },
   body: `⏳ [session](https://github.com/cgwalters-forge/tracker/actions/runs/${id}) is running. Session: after the task's turn the operator attaches at \`wss://agentic-job-${id}-1.tailf2eb8.ts.net/\`, once the agent job's summary shows it served.\n\n<!-- agentic-job-run: ${id} -->\n\n<!-- agentic-job-status -->`,
 });
// A publisher may name the item itself; the deployed wrapper currently doesn't.
const statusComment = (id: number) => ({ ...endpointComment(id), body: `Context: ${ITEM.ref}. ${endpointComment(id).body}` });
const itemPublication = (id = RUN, ref = ITEM.ref) => ({ user: { login: "cgwalters" }, body: `Context: ${ref}.\n\nSession: https://github.com/cgwalters-forge/tracker/actions/runs/${id}` });
const published = `wss://agentic-job-${RUN}-1.tailf2eb8.ts.net/`;
const ATTACH_TIMEOUT = 300;
const FAST: Partial<ChatTiming> = { pollMs: 1, pollMaxMs: 2, startLimitMs: 5_000, appearLimitMs: 5_000, openTimeoutMs: 1_000, attachTimeoutMs: ATTACH_TIMEOUT, startupRetryMs: 1, startupRetryMaxMs: 4, reattachMs: 1, statusMs: 1 };

/**
 * The bridge's side: `latest` is the cursor session/new reports, `offer` a
 * cursor it refuses any other `since` for, and `status` the turn states
 * _session/status reports in turn, then idle.
 */
class MockServer extends EventTarget {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code?: number | undefined }) => void) | null = null;
  sent: any[] = [];
  sessionId = "session";
  latest: number | undefined = 0;
  offer: number | undefined;
  status: boolean[] = [];
  replay: (() => void) | undefined;
  close(code?: number) { this.onclose?.({ code }); }
  send(text: string) {
    const m = JSON.parse(text); this.sent.push(m);
    if (!m.id) return;
    if (m.method === "_session/status" && (this.latest === undefined || m.params.sessionId !== this.sessionId)) {
      queueMicrotask(() => this.emit({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Unknown method" } }));
      return;
    }
    if (m.method === "session/new" && this.offer !== undefined && m.params._meta.botHarness.since !== this.offer) {
      queueMicrotask(() => this.emit({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "cursor not kept", data: { since: this.offer } } }));
      return;
    }
    queueMicrotask(() => {
      if (m.method === "session/new") this.replay?.();
      this.emit({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: 1 }
        : m.method === "session/new" ? { sessionId: this.sessionId, ...(this.latest === undefined ? {} : { _meta: { botHarness: { cursor: this.latest } } }) }
        : m.method === "_session/status" ? { running: this.status.shift() ?? false } : { stopReason: "end_turn" } });
    });
  }
  emit(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
  /** A numbered agent message, as the bridge sends it. */
  say(cursor: number, text: string, sessionId = this.sessionId) {
    this.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, _meta: { botHarness: { cursor } }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
}

/**
 * ok: opens and answers ACP like the bridge. fail: never opens. hang: opens
 * and never answers. drop: opens, then the bridge closes it unanswered (as
 * when another client is attached).
 */
type Mode = "ok" | "fail" | "hang" | "drop";

class MockSocket extends MockServer {
  onopen: (() => Promise<void>) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  /** Refuse prompts, as the bridge does while a turn runs. */
  busy = false;
  ignore = "";
  silent = false;
  readonly url: string;
  readonly mode: Mode;
  constructor(url: string, mode: Mode) {
    super();
    this.url = url;
    this.mode = mode;
    queueMicrotask(() => {
      if (mode === "fail") { this.onerror?.(); this.close(); return; }
      void this.onopen?.();
      if (mode === "drop") queueMicrotask(() => this.close());
    });
  }
  closeCode: number | undefined;
  override close(code?: number) { if (this.closed) return; this.closed = true; this.closeCode = code; if (!this.silent) super.close(code); }
  override send(text: string) {
    const m = JSON.parse(text);
    if (this.mode === "hang" || m.method === this.ignore) { this.sent.push(m); return; }
    if (this.busy && m.method === "session/prompt") { this.sent.push(m); queueMicrotask(() => this.emit({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "a turn is running" } })); return; }
    super.send(text);
  }
}

/** Pinned bridge: one client per destination; session/new always returns "session". */
function configuredListener() {
  const sockets: MockSocket[] = [];
  const admitted = new Set<string>();
  const socketFactory = (url: string) => {
    const socket = new MockSocket(url, admitted.has(url) ? "drop" : "ok");
    admitted.add(url); sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  return { sockets, socketFactory };
}

it("the configured listener reuses its session ID and refuses a second client", async () => {
  const { sockets, socketFactory } = configuredListener();
  const client = new AcpClient(socketFactory("wss://review.example/api/acp/one"), () => {}, () => {});
  await client.attach();
  const again = await client.request("session/new", { cwd: "/", mcpServers: [] });
  assert.equal(again.sessionId, client.sessionId);
  client.socket.close();
  socketFactory("wss://review.example/api/acp/one");
  await until("second client refused", () => sockets[1]!.closed);
});

it("configured providers attach only on choice without claiming a fresh conversation or retrying", async () => {
  const { sockets, socketFactory } = configuredListener();
  const gh = new GitHub(async () => { throw new Error("no GitHub access"); });
  const panel = chatPanel(gh, { sessions: [{ id: "one", label: "Provider A" }, { id: "two", label: "Provider B" }],
    socketFactory })!;
  const slot = document.createElement("div"); document.body.append(slot);
  panel.mount(slot); panel.open();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
  assert.equal(sockets.length, 0);
  const picker = slot.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!;
  assert.match(picker.textContent!, /Provider A/);
  picker.value = "two"; picker.dispatchEvent(new win.Event("change"));
  await tick();
  assert.equal(sockets[0]!.url, "wss://review.example/api/acp/two");
  const button = (text: string) => [...slot.querySelectorAll("button")].find((b) => b.textContent === text)!;
  assert.equal(button("New session"), undefined);
  assert.equal(sockets[0]!.sent.filter((m) => m.method === "session/new").length, 1);
  assert.deepEqual(sockets[0]!.sent.find((m) => m.method === "session/new").params, { cwd: "/", mcpServers: [] }, "no replay through the service bridge");
  assert.match(slot.textContent!, /existing conversation/);
  const unload = () => win.dispatchEvent(new win.Event("beforeunload", { cancelable: true }));
  assert.equal(unload(), false, "warn before dropping a non-reattachable session");
  sockets[0]!.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Retain this transcript" } } } });
  sockets[0]!.onerror?.(); await tick();
  assert.equal(unload(), true);
  assert.match(slot.textContent!, /Session ended.*session server restarted/);
  assert.match(slot.querySelector(".chat-log")!.textContent!, /Retain this transcript/);
  assert.equal(slot.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled, true);
  assert.equal(sockets.length, 1, "no replay means no automatic reconnect");
  assert.equal(button("Start fresh"), undefined);
  assert.equal(button("Attach").hidden, true);
  button("Attach").click(); await tick();
  picker.value = ""; picker.dispatchEvent(new win.Event("change"));
  picker.value = "two"; picker.dispatchEvent(new win.Event("change")); await tick();
  assert.equal(sockets.length, 1, "reselecting a consumed listener must not retry it");
  assert.match(slot.querySelector(".chat-log")!.textContent!, /Retain this transcript/);
  const input = slot.querySelector<HTMLTextAreaElement>("textarea")!;
  input.value = "Draft for Provider B";
  picker.value = "one"; picker.dispatchEvent(new win.Event("change")); await tick();
  assert.equal(picker.value, "two");
  assert.equal(input.value, "Draft for Provider B");
  assert.equal(sockets.length, 1);
  assert.match(slot.querySelector(".chat-status")!.textContent!, /Clear or copy the unsent draft/);
  input.value = "";
  picker.value = "one"; picker.dispatchEvent(new win.Event("change")); await tick();
  assert.equal(sockets.length, 2);
  assert.match(slot.querySelector(".chat-log")!.textContent!, /Provider: Provider B.*Retain this transcript.*Session ended.*Provider: Provider A/);
  sockets[1]!.close(); await tick();
  assert.match(slot.textContent!, /Session ended.*session server restarted/);
  assert.equal(button("Attach").hidden, true);
  panel.dispose(); slot.remove();
});

it("a failed configured provider switch retains the ended transcript", async () => {
  const sockets: MockSocket[] = [];
  const panel = chatPanel(new GitHub(async () => { throw new Error("no GitHub access"); }), {
    sessions: [{ id: "one", label: "Provider A" }, { id: "two", label: "Provider B" }],
    socketFactory(url) { const socket = new MockSocket(url, sockets.length ? "fail" : "ok"); sockets.push(socket); return socket as unknown as WebSocket; },
  })!;
  const slot = document.createElement("div"); document.body.append(slot);
  panel.mount(slot); panel.open();
  const picker = slot.querySelector<HTMLSelectElement>('select[aria-label="Provider"]')!;
  picker.value = "one"; picker.dispatchEvent(new win.Event("change"));
  await until("attached", () => panel.attached());
  sockets[0]!.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Keep A's text" } } } });
  sockets[0]!.close();
  picker.value = "two"; picker.dispatchEvent(new win.Event("change"));
  await until("failed B", () => sockets[1]!.closed);
  assert.match(slot.querySelector(".chat-log")!.textContent!, /Provider: Provider A.*Keep A's text.*Session ended.*Provider: Provider B.*Session ended/);
  assert.match(slot.querySelector(".chat-status")!.textContent!, /Session ended/);
  panel.dispose(); slot.remove();
});

interface Run { id: number; run_attempt: number; status: string; display_title: string; created_at: string; run_started_at?: string; actor: { login: string } }
const run = (status: string, id = RUN, run_attempt = 1): Run => ({ id, run_attempt, status, display_title: "Operator session (claude)", created_at: new Date().toISOString(), actor: { login: "cgwalters" } });

type Answer = { status: number; body?: unknown };

/**
 * The agent job's tailnet step: done, still running, failed, done but the
 * job has since finished, or not listed (no job started yet, or renamed).
 */
type Joined = "yes" | "no" | "failed" | "left" | "unlisted";
const TURN_STARTED = "2026-10-22T15:16:57Z";
const TURN_CLOCK = new Date(TURN_STARTED).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const jobsBody = (joined: Joined) => ({
  jobs: [
    { name: "profile", status: "completed", steps: [{ name: "Set up job", status: "completed", conclusion: "success" }] },
    ...(joined === "unlisted" ? [] : [{
      name: "run / agent",
      status: joined === "left" ? "completed" : "in_progress",
      steps: [
        { name: TAILNET_STEP, status: joined === "no" ? "in_progress" : "completed", conclusion: joined === "no" ? null : joined === "failed" ? "failure" : "success" },
        // The task's first turn, after which the run serves the session.
        { name: "Run ./.agentic-job-source/run", status: joined === "yes" ? "in_progress" : "queued", conclusion: null, started_at: joined === "yes" ? TURN_STARTED : null },
      ],
    }]),
  ],
});

/**
 * GitHub with a mutable tracker: its session runs, #728's comments, the
 * dispatch answers in turn, and whether the runs' agent jobs joined the tailnet.
 */
type Publication = { user: { login: string } | null; body: string; created_at?: string; updated_at?: string };

function tracker(runs: Run[] = [], comments: Publication[] = [], dispatch: Answer[] = [{ status: 204 }]) {
  const world = { runs, unlisted: [] as Run[], comments, dispatch, onDispatch: () => {}, failRuns: 0, failComments: false, joined: "yes" as Joined, private: false, cancelStatus: 202 };
  let posts = 0;
  const { fetchImpl, calls } = scriptedFetch((method, url) => {
    if (method === "POST" && url.endsWith("/actions/workflows/session.yml/dispatches")) {
      const answer = world.dispatch[Math.min(posts++, world.dispatch.length - 1)]!;
      if (answer.status < 300) world.onDispatch();
      return answer;
    }
    if (method === "POST" && url.endsWith("/issues/728/comments")) {
      world.comments.push({ user: { login: "cgwalters" }, body: (calls.at(-1)!.body as { body: string }).body });
      return { status: 201, body: {} };
    }
    if (method === "POST" && url.endsWith("/cancel")) return { status: world.cancelStatus, body: { message: "Cancel denied" } };
    if (method !== "GET") return undefined;
    if (url.endsWith("/repos/public/project")) return { body: { private: world.private } };
    const pinned = url.match(/\/actions\/runs\/(\d+)$/);
    if (pinned && world.failRuns > 0) { world.failRuns--; return { status: 500, body: { message: "Server Error" } }; }
    const byId = (id: string) => [...world.runs, ...world.unlisted].find((r) => r.id === Number(id));
    if (pinned) return { body: byId(pinned[1]!) ?? run("completed", Number(pinned[1])) };
    if (url.includes("/actions/workflows/session.yml/runs?")) return { body: { workflow_runs: world.runs } };
    if (url.endsWith("/issues/728")) return { body: { comments: world.comments.length } };
    if (url.includes("/issues/728/comments?")) return world.failComments ? { status: 503 } : { body: world.comments };
    const jobs = url.match(/\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?\/jobs\?/);
    // A run that hasn't started has no agent job yet.
    if (jobs) return { body: jobsBody(byId(jobs[1]!)?.status === "in_progress" ? world.joined : "unlisted") };
    return undefined;
  });
  const gh = new GitHub(async () => "secret-token", fetchImpl);
  return { world, calls, gh, dispatches: () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/dispatches")) };
}

function mount(gh: GitHub, modes: Mode[] = [], timing: Partial<ChatTiming> = {}, prepare: (s: MockSocket, i: number) => void = () => {}) {
  const sockets: MockSocket[] = [];
  const opened: number[] = [];
  const socketFactory = (url: string) => { const s = new MockSocket(url, modes[sockets.length] ?? "ok"); prepare(s, sockets.length); sockets.push(s); opened.push(performance.now()); return s as unknown as WebSocket; };
  const panel = chatPanel(gh, { config: live, socketFactory, timing: { ...FAST, ...timing } })!;
  const slot = document.createElement("div");
  document.body.append(slot);
  panel.mount(slot);
  assert.equal(slot.hidden, true, "no global chat box");
  panel.open(ITEM);
  const pane = () => slot.querySelector<HTMLElement>(".chat-panel")!;
  const button = (name: RegExp) => [...slot.querySelectorAll("button")].find((b) => name.test(b.textContent ?? ""))!;
  const status = () => slot.querySelector(".chat-status")?.textContent ?? "";
  return { slot, panel, sockets, opened, pane, button, status, state: () => pane().dataset.state };
}

async function until(what: string, ok: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

it("is off with an empty configuration and confines endpoints to the configured tailnet", () => {
  assert.equal(parseChatConfig({ tailnetDomain: "", sources: [] }), undefined);
  assert.equal(chatPanel(new GitHub(async () => "token"), { config: parseChatConfig({ tailnetDomain: "", sources: [] }) }), undefined);
  // The session's status comment is written as cgwalters-bot, and only it is trusted.
  assert.deepEqual(CHAT_CONFIG, live);
  assert.deepEqual(parseChatConfig(config), config);
  for (const url of ["ws://runner.example.ts.net/", "wss://example.ts.net/", "wss://runner.example.ts.net.evil/", "wss://u@runner.example.ts.net/", "wss://runner.example.ts.net:444/", "wss://runner.example.ts.net/?token=x"]) assert.equal(chatEndpoint(url, config.tailnetDomain), undefined);
  assert.equal(chatEndpoint("wss://runner.example.ts.net/acp", config.tailnetDomain), "wss://runner.example.ts.net/acp");
  assert.throws(() => parseChatConfig({ ...config, tailnetDomain: "x; connect-src *" }));
  assert.equal(parseChatConfig({ ...config, sources: [{ ...config.sources[0], ref: "release/1" }] })?.sources[0]?.ref, "release/1");
  assert.throws(() => parseChatConfig({ ...config, sources: [{ ...config.sources[0], ref: "../x y" }] }));
  assert.equal(derivedEndpoint(7, 2, "example.ts.net"), "wss://agentic-job-7-2.example.ts.net/");
});

it("finds live runs and their endpoints from the publisher, or the agent job's name, once it joined the tailnet", async () => {
  const cases: { name: string; runs: Run[]; comments?: { user: { login: string } | null; body: string }[]; joined?: Joined; want: { id: number; endpoint?: string }[] }[] = [
    { name: "no runs", runs: [], want: [] },
    { name: "only completed runs", runs: [run("completed")], want: [] },
    { name: "the wrapper's status comment", runs: [run("in_progress")], comments: [statusComment(RUN)], want: [{ id: RUN, endpoint: published }] },
    { name: "the published path wins over the derived root", runs: [run("in_progress")], comments: [{ ...statusComment(RUN), body: statusComment(RUN).body.replace(published, `${published}acp`) }], want: [{ id: RUN, endpoint: `${published}acp` }] },
    { name: "queued, nothing published", runs: [run("queued")], want: [{ id: RUN }] },
    { name: "held as waiting, published, the jobs don't say", runs: [run("waiting")], comments: [statusComment(RUN)], want: [{ id: RUN, endpoint: published }] },
    { name: "starting statuses count as live", runs: ["waiting", "pending", "requested"].map((s, i) => run(s, i + 1)), want: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    { name: "in progress, nothing published: derived from the attempt", runs: [run("in_progress", RUN, 2)], want: [{ id: RUN, endpoint: `wss://agentic-job-${RUN}-2.tailf2eb8.ts.net/` }] },
    // Its name doesn't resolve yet: dialing it would only teach resolvers that it doesn't exist.
    { name: "published, still joining the tailnet", runs: [run("in_progress")], comments: [statusComment(RUN)], joined: "no", want: [{ id: RUN }] },
    { name: "published, failed to join the tailnet", runs: [run("in_progress")], comments: [statusComment(RUN)], joined: "failed", want: [{ id: RUN }] },
    // The run lingers (applying, concluding) after its agent job, and bridge, are gone.
    { name: "published, the agent job has finished", runs: [run("in_progress")], comments: [statusComment(RUN)], joined: "left", want: [{ id: RUN }] },
    { name: "published, the jobs don't say", runs: [run("in_progress")], comments: [statusComment(RUN)], joined: "unlisted", want: [{ id: RUN, endpoint: published }] },
    { name: "nothing published, the jobs don't say: no guess", runs: [run("in_progress")], joined: "unlisted", want: [{ id: RUN }] },
    // #728 still carries a supervisor comment from before the publisher became cgwalters-bot.
    { name: "the stale github-actions[bot] comment", runs: [run("in_progress")], comments: [{ user: { login: "github-actions[bot]" }, body: statusComment(RUN).body }], joined: "unlisted", want: [{ id: RUN }] },
    {
      name: "other publishers, other runs and outside endpoints are ignored",
      runs: [run("queued")],
      comments: [
        { user: null, body: statusComment(RUN).body },
        { user: { login: "someone" }, body: statusComment(RUN).body },
        { ...statusComment(RUN), body: statusComment(RUN).body.replaceAll("tailf2eb8.ts.net", "evil.example") },
        statusComment(RUN + 1),
      ],
      want: [{ id: RUN }],
    },
  ];
  for (const c of cases) {
    const { gh, world } = tracker(c.runs, c.comments ?? []);
    world.joined = c.joined ?? "yes";
    const found = await findLiveRuns(gh, live);
    assert.deepEqual(found.map((r) => ({ id: r.id, ...(r.endpoint ? { endpoint: r.endpoint } : {}) })), c.want, c.name);
  }
  // Only the last page of publications is read.
  const { gh, calls } = tracker([run("queued")], Array.from({ length: 201 }, () => ({ user: null, body: "" })));
  await findLiveRuns(gh, live);
  assert.ok(calls.some((c) => c.url.endsWith("/issues/728/comments?per_page=100&page=3")));
});

it("uses only endpoint publications bound to the rerun even without the standard join step", async () => {
  const rerun = { ...run("in_progress", RUN, 2), created_at: "2026-11-01T12:00:00Z", run_started_at: "2026-11-02T12:00:00Z" };
  const current = { ...statusComment(RUN), body: statusComment(RUN).body.replace(published, "wss://custom.tailf2eb8.ts.net/"), created_at: "2026-11-02T12:00:01Z" };
  const stale = { ...statusComment(RUN), body: statusComment(RUN).body.replace(published, `${published}old-acp`), created_at: rerun.created_at, updated_at: current.created_at };
  const rerunEndpoint = `wss://agentic-job-${RUN}-2.tailf2eb8.ts.net/acp`;
  const previous = { ...current, body: current.body.replace(`/runs/${RUN}`, `/runs/${RUN}/attempts/1`) };
  const explicit = { user: current.user, body: current.body.replace(`/runs/${RUN}`, `/runs/${RUN}/attempts/2`) };
  // The original run-link comment, edited during the rerun to name its endpoint.
  const edited = { ...current, created_at: rerun.created_at, updated_at: current.created_at };
  const untouched = { ...current, created_at: rerun.created_at, updated_at: rerun.created_at };
  for (const [comments, want] of [
    [[stale, previous], undefined],
    [[untouched], undefined],
    [[edited], "wss://custom.tailf2eb8.ts.net/"],
    [[{ ...stale, body: `${stale.body} Now wss://custom.tailf2eb8.ts.net/` }], "wss://custom.tailf2eb8.ts.net/"],
    [[stale, current, previous], "wss://custom.tailf2eb8.ts.net/"],
    [[stale, explicit], "wss://custom.tailf2eb8.ts.net/"],
    [[{ ...edited, body: edited.body.replace("wss://custom.tailf2eb8.ts.net/", rerunEndpoint) }], rerunEndpoint],
  ] as const) {
    const { gh, world } = tracker([rerun], [...comments]);
    world.joined = "unlisted";
    const [found] = await findLiveRuns(gh, live);
    assert.equal(found?.endpoint, want);
    assert.deepEqual(found?.items, [ITEM.ref]);
  }
});

it("binds a published endpoint to both the run and the attempt in its hostname", async () => {
  const rerun = { ...run("in_progress", 100, 2), created_at: "2026-11-01T12:00:00Z", run_started_at: "2026-11-02T12:00:00Z" };
  const host = (id: number, attempt: number) => `wss://agentic-job-${id}-${attempt}.tailf2eb8.ts.net/`;
  const runLink = "https://github.com/cgwalters-forge/tracker/actions/runs/100/attempts/2";
  // A comment for run 100's second attempt listing runs 101 and 100, in that order.
  const listing = (...endpoints: string[]) => ({ user: { login: "cgwalters-bot" }, body: `Context: ${ITEM.ref}. [session](${runLink}) attaches at ${endpoints.join(" or ")}` });
  const custom = "wss://custom.tailf2eb8.ts.net/";
  for (const [comments, want] of [
    [[listing(host(101, 2), host(100, 2))], host(100, 2)],
    [[listing(host(101, 1), host(100, 2))], host(100, 2)],
    [[listing(host(100, 1), host(100, 2))], host(100, 2)],
    [[listing(host(101, 2), host(100, 1))], undefined],
    [[listing(host(100, 1), custom)], custom],
    [[listing(host(101, 2), custom)], undefined],
    [[listing(custom, "wss://other.tailf2eb8.ts.net/")], undefined],
    // An ambiguous newest publication doesn't fall back to an older one.
    [[listing(custom), listing(host(101, 2), custom)], undefined],
  ] as const) {
    const { gh, world } = tracker([rerun], [...comments]);
    world.joined = "unlisted";
    const [found] = await findLiveRuns(gh, live);
    assert.equal(found?.endpoint, want, comments.at(-1)!.body);
  }
});

it("says where a live run is from its jobs' steps", async () => {
  const cases: { status: string; joined: Joined; want: RunStage }[] = [
    { status: "queued", joined: "unlisted", want: { phase: "queued" } },
    { status: "in_progress", joined: "unlisted", want: { phase: "preparing" } },
    { status: "in_progress", joined: "no", want: { phase: "joining" } },
    { status: "in_progress", joined: "yes", want: { phase: "working", since: TURN_STARTED } },
    { status: "in_progress", joined: "failed", want: { phase: "left" } },
    { status: "in_progress", joined: "left", want: { phase: "left" } },
  ];
  for (const c of cases) {
    const { gh, world } = tracker([run(c.status)]);
    world.joined = c.joined;
    const [found] = await findLiveRuns(gh, live);
    assert.deepEqual(found?.stage, c.want, `${c.status} ${c.joined}`);
  }
  const working = stageText({ status: "in_progress", stage: { phase: "working", since: TURN_STARTED } });
  assert.match(working, /the agent job is on the tailnet/i);
  assert.ok(working.includes(`since ${TURN_CLOCK}`));
  assert.doesNotMatch(stageText({ status: "in_progress", stage: { phase: "working" } }), /since/);
  assert.match(stageText({ status: "queued", stage: { phase: "queued" } }), /queued/);
  assert.match(stageText({ status: "in_progress", stage: { phase: "joining" } }), /joining the tailnet/);
});

it("backs off while a legacy bridge starts, independent of the replay recovery budget", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["fail", "fail", "fail", "fail", "ok"], { startupRetryMs: 10, startupRetryMaxMs: 20, reattachTries: 1 }, (s) => { s.latest = undefined; });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  assert.match(m.status(), /on the tailnet/);
  m.button(/Attach/).click();
  await until("a failed attempt", () => m.sockets.length === 1 && /Not served yet/.test(m.status()));
  assert.equal(m.state(), "waiting");
  assert.match(m.status(), /Not served yet \(connection refused or not allowed\)/);
  await until("connected", () => m.state() === "connected");
  assert.equal(m.sockets.length, 5);
  // A timer may fire a millisecond early.
  const gaps = m.opened.slice(1).map((at, i) => at - m.opened[i]!);
  for (const [i, gap] of gaps.entries()) assert.ok(gap >= (i === 0 ? 8 : 18), `gap ${i}: ${gap} did not back off`);
  m.panel.dispose();
});

it("speaks ACP initialize/new/prompt/cancel and filters notifications", async () => {
  const server = new MockServer(); const updates: unknown[] = [];
  const client = new AcpClient(server as unknown as WebSocket, (u) => updates.push(u), () => {});
  await client.attach();
  await client.request("session/prompt", { sessionId: client.sessionId, prompt: [{ type: "text", text: "Hello" }] });
  client.cancel();
  server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "other", update: {} } });
  server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "plan" } } });
  assert.equal(updates.length, 1);
  assert.deepEqual(server.sent.map((m) => m.method), ["initialize", "session/new", "session/prompt", "session/cancel"]);
  assert.ok(server.sent.every((m) => !JSON.stringify(m).includes("token")));
  server.emit({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} });
  assert.equal(server.sent.at(-1).error.code, -32601);
  server.close();
});

it("shows no session when nothing runs, without connecting", async () => {
  const t = tracker([run("completed")]);
  const m = mount(t.gh);
  await until("the first look", () => !m.button(/Start session/).disabled);
  assert.equal(m.state(), "none");
  assert.equal(m.sockets.length, 0);
  assert.equal(t.dispatches().length, 0);
  m.panel.dispose();
});

const details = { ref: "main", inputs: sessionInputs(ITEM), return_run_details: true };
for (const c of [
  { answers: [{ status: 204 }], bodies: [details] },
  { answers: [{ status: 200, body: { workflow_run_id: RUN } }], bodies: [details] },
  { answers: [{ status: 422, body: { message: "Invalid request: return_run_details is not a permitted key" } }, { status: 204 }], bodies: [details, { ref: "main", inputs: sessionInputs(ITEM) }] },
]) {
  it(`Start dispatches once (HTTP ${c.answers.map((a) => a.status).join(" then ")}), waits for the run, then attaches`, async () => {
    const t = tracker([], [], c.answers);
    t.world.onDispatch = () => { t.world.runs = [run("queued")]; };
    const m = mount(t.gh);
    await until("the first look", () => !m.button(/Start session/).disabled);
    m.button(/Start session/).click();
    await until("starting", () => m.state() === "starting");
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 3));
    // Even if the button were enabled, a second Start while starting does nothing.
    m.button(/Start|Attach/).disabled = false;
    m.button(/Start|Attach/).click();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 3));
    assert.equal(m.state(), "starting");
    assert.equal(m.sockets.length, 0);
    assert.deepEqual(t.dispatches().map((d) => d.url), c.bodies.map(() => "https://api.github.com/repos/cgwalters-forge/tracker/actions/workflows/session.yml/dispatches"));
    assert.deepEqual(t.dispatches().map((d) => d.body), c.bodies);
    // A 204 names no run: the one that showed is only offered, never associated.
    const named = c.answers.at(-1)!.status === 200;
    if (!named) {
      assert.equal(m.button(/Attach existing/).hidden, false);
      m.button(/Attach existing/).click();
    }
    t.world.runs = [run("in_progress")];
    t.world.comments.push(endpointComment(RUN));
    await until("connected", () => m.state() === "connected");
    assert.deepEqual(m.sockets.map((s) => s.url), [published]);
    assert.deepEqual(m.sockets[0]!.sent.map((s) => s.method), ["initialize", "session/new", "_session/status"]);
    assert.equal(t.dispatches().length, c.bodies.length);
    const associations = t.calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues/728/comments"));
    assert.deepEqual(associations.map((c) => c.body), named ? [{ body: itemPublication().body }] : []);
    assert.equal(m.panel.attached(), true);
    m.panel.dispose();
    assert.equal(m.panel.attached(), false);
  });
}

it("never closes a socket that opened while attach is slow until the ACP timeout, then reattaches", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["hang"], { startupRetryMs: 50 });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  const attachedAt = Date.now();
  m.button(/Attach/).click();
  await until("initialize sent", () => m.sockets[0]?.sent.length === 1);
  await new Promise((r) => setTimeout(r, ATTACH_TIMEOUT / 2));
  assert.equal(m.sockets.length, 1);
  assert.equal(m.sockets[0]!.closed, false);
  assert.equal(m.state(), "waiting");
  await until("timed out", () => m.sockets[0]!.closed);
  assert.ok(Date.now() - attachedAt >= ATTACH_TIMEOUT);
  assert.match(m.status(), /Not served yet \(ACP response timed out\)/);
  assert.equal(m.sockets.length, 1);
  await until("reattached", () => m.state() === "connected");
  assert.equal(m.sockets.length, 2);
  m.panel.dispose();
});

it("reattaches when the bridge turns the client away unanswered, as while another holds its slot", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["drop", "drop", "ok"]);
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.sockets.length, 3);
  m.panel.dispose();
});

it("keeps polling a starting run through a failed GitHub read", async () => {
  const t = tracker([run("queued")], [{ user: { login: "cgwalters-bot" }, body: `public/project#157 https://github.com/cgwalters-forge/tracker/actions/runs/${RUN}` }]);
  const m = mount(t.gh);
  await until("the queued run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("starting", () => m.state() === "starting" && /waiting for its session endpoint/.test(m.status()));
  t.world.failRuns = 1;
  await until("the failed read", () => t.world.failRuns === 0 && /retrying/.test(m.status()));
  t.world.runs = [run("in_progress")];
  t.world.comments = [statusComment(RUN)];
  await until("connected", () => m.state() === "connected");
  m.panel.dispose();
});

it("attaches to a live run instead of starting another, by its publication or its job's name", async () => {
  for (const c of [{ comments: [statusComment(RUN)], attempt: 1 }, { comments: [{ user: { login: "cgwalters-bot" }, body: `public/project#157 https://github.com/cgwalters-forge/tracker/actions/runs/${RUN}` }], attempt: 3 }]) {
    const t = tracker([run("in_progress", RUN, c.attempt)], c.comments);
    const m = mount(t.gh);
    await until("the live run", () => m.state() === "waiting" && m.button(/Attach/)?.disabled === false);
    assert.equal(m.sockets.length, 0, "never connects on page load");
    assert.match(m.pane().querySelector(".chat-state")!.textContent!, /not attached/);
    m.button(/Attach/).click();
    await until("connected", () => m.state() === "connected");
    assert.deepEqual(m.sockets.map((s) => s.url), [`wss://agentic-job-${RUN}-${c.attempt}.tailf2eb8.ts.net/`]);
    assert.equal(t.dispatches().length, 0);
    assert.ok(m.sockets[0]!.sent.every((s) => !JSON.stringify(s).includes("secret-token")));
    m.panel.dispose();
  }
});

it("doesn't dial a published endpoint until its agent job has joined the tailnet", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  t.world.joined = "no";
  const m = mount(t.gh);
  await until("the live run", () => m.state() === "starting" && m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("polling", () => /waiting for its session endpoint/.test(m.status()));
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 3));
  assert.equal(m.sockets.length, 0);
  t.world.joined = "yes";
  await until("connected", () => m.state() === "connected");
  assert.deepEqual(m.sockets.map((s) => s.url), [published]);
  m.panel.dispose();
});

it("attaches to the running session, not one queued behind it", async () => {
  const t = tracker([run("queued", RUN + 1), run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  assert.deepEqual(m.sockets.map((s) => s.url), [published]);
  m.panel.dispose();
});

it("ends when the bridge closes normally, and offers to start again", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1000);
  assert.equal(m.state(), "ended");
  assert.match(m.status(), /session has ended/);
  assert.equal(m.button(/Start again/).disabled, false);
  // The ending run is still in progress for a while; Start must not attach to it again.
  t.world.onDispatch = () => {};
  m.button(/Start again/).click();
  await until("a new dispatch", () => t.dispatches().length === 1);
  assert.equal(m.sockets.length, 1);
  m.panel.dispose();
});

it("an unacknowledged End leaves the run attachable", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { openTimeoutMs: 50 });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.silent = true;
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^End session$/).click();
  assert.equal(m.sockets[0]!.closeCode, 1000);
  assert.match(m.status(), /Ending the session/);
  await until("close not acknowledged", () => /did not confirm/.test(m.status()));
  m.button(/^Attach$/).click();
  await until("attached to the same run", () => m.sockets.length === 2 && m.state() === "connected");
  assert.equal(t.dispatches().length, 0);
});

it("End session closes normally once confirmed; Leave only drops, and Attach resumes after its cursor", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], {}, (s, i) => { s.latest = i ? 3 : 2; if (i) s.status = [true]; });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  assert.deepEqual(m.sockets[0]!.sent[1].params._meta, { botHarness: { since: 0 } }, "the first attach replays the task's turn");
  m.sockets[0]!.say(3, "Kept across leaving");
  Object.assign(globalThis, { confirm: () => assert.fail("Leave doesn't ask") });
  m.button(/Leave/).click();
  assert.equal(m.sockets[0]!.closed, true);
  assert.equal(m.sockets[0]!.closeCode, undefined, "a drop, not a normal close");
  assert.equal(m.state(), "waiting");
  assert.equal(m.panel.attached(), false);
  m.button(/^Attach$/).click();
  await until("back", () => m.state() === "connected");
  assert.deepEqual(m.sockets[1]!.sent[1].params._meta, { botHarness: { since: 3 } });
  assert.equal(m.sockets[1]!.sent.filter((x) => x.method === "_session/status").length, 2, "back after Leave, Send waits for an idle agent");
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /Kept across leaving/);
  const input = m.slot.querySelector("textarea")!;
  input.value = "Keep this draft";
  assert.equal(win.dispatchEvent(new win.Event("beforeunload", { cancelable: true })), false);
  input.value = "";
  assert.equal(win.dispatchEvent(new win.Event("beforeunload", { cancelable: true })), true);
  for (const answer of [false, true]) {
    Object.assign(globalThis, { confirm: () => answer });
    m.button(/End session/).click();
    assert.equal(m.sockets[1]!.closeCode, answer ? 1000 : undefined);
  }
  assert.equal(m.state(), "ended");
  assert.equal(m.sockets.length, 2);
  assert.ok(!t.calls.some((c) => c.url.endsWith("/cancel")), "ending the session isn't cancelling the run");
  m.panel.dispose();
});

for (const disconnect of ["drop", "button"]) {
  it(`attaches to a pre-replay tailnet bridge and ends on ${disconnect}`, async (test) => {
    const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], { reattachMs: 20, reattachTries: 1 }, (s) => { s.latest = undefined; });
    test.after(() => m.panel.dispose());
    await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
    m.button(/^Attach$/).click();
    await until("legacy attached", () => m.state() === "connected", 500);
    const s = m.sockets[0]!;
    assert.deepEqual(s.sent.map((x) => x.method), ["initialize", "session/new"]);
    assert.equal(m.button(/^Send$/).disabled, false);
    assert.equal(win.dispatchEvent(new win.Event("beforeunload", { cancelable: true })), false);
    if (disconnect === "drop") s.close(1006);
    else {
      Object.assign(globalThis, { confirm: () => false });
      m.button(/^Disconnect$/).click();
      assert.equal(s.closed, false);
      Object.assign(globalThis, { confirm: () => true });
      m.button(/^Disconnect$/).click();
    }
    assert.equal(m.state(), "ended");
    assert.equal(m.sockets.length, 1);
  });
}

it("marks a missing prefix and draws the contiguous retained initial replay", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], {}, (s) => {
    s.latest = 11;
    s.replay = () => { s.say(10, "retained "); s.say(11, "suffix"); };
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /output is unavailable.*retained suffix/);
});

it("reattaches a dropped connection after its cursor, takes one the bridge offers, and enables Send once the turn is idle", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["ok", "fail", "ok", "ok"], { reattachMs: 5, statusMs: 5 }, (s, i) => {
    if (i === 2) s.offer = 2;
    if (i === 3) { s.latest = 4; s.status = [true, true]; s.replay = () => [3, 4].forEach((n) => s.say(n, `replayed ${n} `)); }
  });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.say(1, "Before the drop");
  m.sockets[0]!.close(1006);
  assert.match(m.status(), /Connecting again \(closed by the bridge; 1 of 30\)/);
  assert.equal(m.panel.attached(), true);
  const send = m.slot.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await until("a status poll", () => m.sockets[3]?.sent.some((x) => x.method === "_session/status") ?? false);
  assert.equal(send.disabled, true, "no Send while a turn may run");
  await until("reattached", () => m.state() === "connected");
  assert.deepEqual(m.sockets.map((s) => s.sent.find((x) => x.method === "session/new")?.params._meta.botHarness.since), [0, undefined, 1, 2]);
  assert.equal(m.sockets[3]!.sent.filter((x) => x.method === "_session/status").length, 3);
  assert.equal(send.disabled, false);
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /Before the drop/);
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /output is unavailable.*replayed 3 replayed 4/);
  m.panel.dispose();
});

for (const [name, missing, retained] of [
  ["an oversized frame", ["Older reply", "x".repeat(513 * 1024)], ["Recent ", "reply"]],
  ["a frame larger than the replay budget", ["Older reply", "x".repeat(129 * 1024)], ["Recent ", "reply"]],
  ["too much history in small frames", ["Older reply", "x".repeat(40_000)], [...Array(3).fill("y".repeat(40_000)), "Recent reply"]],
  ["too many notifications", ["Older reply", "Another old reply"], [...Array(248).fill("y"), "Recent reply"]],
] as const) {
  it(`keeps the newest replay after ${name} without consuming the live transcript budget or retrying`, async (test) => {
    const chunks = [...missing, ...retained];
    const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], { statusMs: 20 }, (s) => {
      s.latest = chunks.length; s.status = [true];
      s.replay = () => chunks.forEach((text, i) => s.say(i + 1, text));
    });
    test.after(() => m.panel.dispose());
    await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
    m.button(/^Attach$/).click();
    await until("initial busy status", () => /waiting for the agent/.test(m.status()));
    assert.equal(m.button(/^Send$/).disabled, true);
    await until("connected", () => m.state() === "connected");
    const log = m.slot.querySelector(".chat-log")!;
    assert.match(log.textContent!, /output is unavailable.*Recent reply/);
    assert.doesNotMatch(log.textContent!, /Older reply/);
    assert.ok(log.textContent!.endsWith(retained.join("")));
    m.sockets[0]!.say(chunks.length + 1, "Live reply");
    assert.match(log.textContent!, /Live reply/);
    assert.equal(m.sockets.length, 1);
    assert.equal(win.dispatchEvent(new win.Event("beforeunload", { cancelable: true })), true);
  });
}

it("requires confirmation before replacing an ACP session and resets replay on a new run attempt", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], {}, (s, i) => {
    if (i === 1) { s.sessionId = "new-session"; s.latest = 1; }
    if (i === 2) {
      s.sessionId = "new-session"; s.latest = 1;
      s.replay = () => s.say(1, "wrong replay", "another-session");
    }
    if (i === 3) { s.latest = 1; s.replay = () => s.say(1, "second attempt"); }
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const log = m.slot.querySelector(".chat-log")!;
  const input = m.slot.querySelector("textarea")!;
  input.value = "Keep this draft";
  m.sockets[0]!.say(1, "first session");
  m.sockets[0]!.close(1006);
  await until("different session offered", () => m.button(/^Attach new session$/)?.disabled === false);
  assert.equal(m.sockets.length, 2, "never attach to a different conversation automatically");
  assert.equal(log.textContent, "first session");
  assert.equal(input.value, "Keep this draft");
  Object.assign(globalThis, { confirm: () => false });
  m.button(/^Attach new session$/).click();
  await until("confirmation declined", () => /previous transcript and draft are kept/.test(m.status()));
  assert.equal(m.sockets.length, 2);
  assert.equal(log.textContent, "first session");
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^Attach new session$/).click();
  await until("connected to changed session", () => m.state() === "connected");
  assert.equal(input.value, "Keep this draft");
  assert.deepEqual(m.sockets.map((s) => s.sent[1].params._meta.botHarness.since), [0, 1, 0]);
  assert.doesNotMatch(log.textContent!, /first session|wrong replay/);
  assert.match(log.textContent!, /output is unavailable/);
  m.sockets[2]!.say(2, "current session");
  m.button(/^Leave$/).click();
  t.world.runs = [run("in_progress", RUN, 2)];
  m.button(/^Attach$/).click();
  await until("connected to new attempt", () => m.state() === "connected");
  assert.equal(m.sockets[3]!.url, derivedEndpoint(RUN, 2, live.tailnetDomain));
  assert.equal(m.sockets[3]!.sent[1].params._meta.botHarness.since, 0);
  assert.equal(log.textContent, "second attempt");
});

it("preserves a split proposal across replay and labels an interrupted prompt", async (test) => {
  const extension = (s: MockSocket, cursor: number) => s.emit({ jsonrpc: "2.0", method: "_agent/progress", params: { _meta: { botHarness: { cursor } } } });
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], {}, (s, i) => {
    if (i) {
      s.latest = 5;
      s.replay = () => { s.say(3, '\n{"invalid": true}'); extension(s, 4); s.say(5, "\n```\n"); };
    }
    else s.ignore = "session/prompt";
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const input = m.slot.querySelector("textarea")!;
  input.value = "Check the proposal";
  m.slot.querySelector("form")!.dispatchEvent(new win.Event("submit", { cancelable: true }));
  m.sockets[0]!.say(1, "\n```agent-board-action");
  extension(m.sockets[0]!, 2);
  m.sockets[0]!.close(1006);
  await until("reattached", () => m.state() === "connected");
  assert.equal(m.sockets[1]!.sent[1].params._meta.botHarness.since, 2);
  assert.ok(m.slot.querySelector(".chat-proposal"), "proposal spans the transport drop");
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /Prompt delivery unknown\. Not resent\./);
  assert.equal(input.value, "Check the proposal");
  assert.ok(!m.sockets[1]!.sent.some((x) => x.method === "session/prompt"));
  m.button(/^Send$/).click();
  await until("explicit resend completed", () => input.value === "");
  assert.equal(m.sockets[1]!.sent.filter((x) => x.method === "session/prompt").length, 1);
});

it("records refused live frames as one gap without dropping a pending prompt", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], {}, (s) => { s.ignore = "session/prompt"; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const s = m.sockets[0]!;
  m.slot.querySelector("textarea")!.value = "Prompt";
  m.button(/^Send$/).click();
  const prompt = s.sent.at(-1);
  s.say(1, '\n```agent-board-action\n{"invalid": true}\n```\n');
  s.say(2, "あ".repeat(180_000));  // Over 512 KiB in UTF-8, but not in UTF-16 code units: still read.
  s.onmessage?.({ data: "not JSON" });
  s.say(4, "Visible reply");
  s.emit({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
  await until("prompt answered", () => !m.button(/^Send$/).disabled);
  assert.equal(m.slot.querySelectorAll(".chat-gap").length, 1);
  assert.equal(m.slot.querySelectorAll(".chat-proposal").length, 1, "a complete proposal before the gap keeps its card");
  const text = m.slot.querySelector(".chat-log")!.textContent!;
  assert.match(text, /Visible reply/);
  assert.ok(text.includes("あ".repeat(180_000)), "a wide frame within the code-unit bound is drawn");
  assert.doesNotMatch(text, /Prompt delivery unknown/);
  assert.equal(s.closed, false);
  assert.equal(m.sockets.length, 1);
});

it("recovers a missing prompt reply after the bridge reports idle", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], { heartbeatMs: 15 }, (s) => { s.ignore = "session/prompt"; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const input = m.slot.querySelector("textarea")!;
  input.value = "Prompt";
  m.button(/^Send$/).click();
  m.sockets[0]!.onmessage?.({ data: " ".repeat(513 * 1024) });
  await until("idle and reattached", () => m.sockets.length === 2 && m.state() === "connected");
  assert.equal(input.value, "Prompt");
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /Prompt delivery unknown/);
  assert.ok(!m.sockets[1]!.sent.some((x) => x.method === "session/prompt"));
});

it("does not wait for the full prompt timeout on a bridge without status support", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], { openTimeoutMs: 20 }, (s) => {
    s.latest = undefined;
    s.ignore = "session/prompt";
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const input = m.slot.querySelector("textarea")!;
  input.value = "Prompt";
  m.button(/^Send$/).click();
  m.sockets[0]!.onmessage?.({ data: "not JSON" });
  await until("legacy session ended", () => m.state() === "ended");
  assert.equal(input.value, "Prompt");
  assert.match(m.slot.querySelector(".chat-log")!.textContent!, /Prompt delivery unknown/);
  assert.equal(m.sockets.length, 1);
});

it("recovers a half-open socket without a close or error and ignores unrelated cursor offers", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], { heartbeatMs: 15, openTimeoutMs: 50 }, (s, i) => {
    if (i === 1) s.ignore = "initialize";
    if (i) s.latest = 1;
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const s = m.sockets[0]!;
  s.say(1, "keep my cursor");
  s.ignore = "session/prompt";
  m.slot.querySelector("textarea")!.value = "Prompt";
  m.slot.querySelector("form")!.dispatchEvent(new win.Event("submit", { cancelable: true }));
  s.emit({ jsonrpc: "2.0", id: s.sent.at(-1).id, error: { code: -32602, data: { since: 99 } } });
  s.silent = true;
  s.ignore = "_session/status";
  await until("retry is initializing", () => m.sockets[1]?.sent.length === 1);
  const retry = m.sockets[1]!;
  retry.emit({ jsonrpc: "2.0", id: retry.sent[0].id, error: { code: -32602, data: { since: 100 } } });
  await until("reattached", () => m.sockets.length === 3 && m.state() === "connected");
  assert.equal(m.sockets[2]!.sent[1].params._meta.botHarness.since, 1);
});

it("ends when the bridge closes normally while reattaching, no longer counting as attached", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { statusMs: 1_000 }, (s, i) => { if (i) s.status = [true]; });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.button(/End session/).hidden, false);
  m.sockets[0]!.close(1006);
  await until("a status poll", () => m.sockets[1]?.sent.some((x) => x.method === "_session/status") ?? false);
  assert.equal(m.button(/^End session$/).hidden, false, "End session is available while the agent is busy");
  m.sockets[1]!.close(1000);
  assert.equal(m.state(), "ended");
  assert.equal(m.panel.attached(), false);
  m.panel.dispose();
});

it("End run before reattaching cancels the run and stops reattaching", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { reattachMs: 1_000 });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1006);
  Object.assign(globalThis, { confirm: () => true });
  m.button(/End run/).click();
  await until("cancel requested", () => /Cancellation requested/.test(m.status()));
  await new Promise((r) => setTimeout(r, 20));
  assert.match(m.status(), /Cancellation requested/);
  assert.equal(m.sockets.length, 1);
  assert.equal(m.panel.attached(), false);
  m.panel.dispose();
});

it("restores retry controls if GitHub rejects End run before reattaching", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  t.world.cancelStatus = 403;
  const m = mount(t.gh, [], { reattachMs: 1_000 });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1006);
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^End run$/).click();
  await until("cancel denied", () => /Cancel denied/.test(m.status()));
  assert.equal(m.button(/^Check$/).disabled, false);
  m.button(/^Attach$/).click();
  await until("attached on retry", () => m.state() === "connected");
});

it("can cancel the turn and close normally while Send waits for idle", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { statusMs: 1_000 }, (s) => { s.status = [true]; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("waiting on a busy turn", () => /waiting for the agent/.test(m.status()));
  assert.equal(m.button(/^Send$/).disabled, true);
  assert.equal(m.button(/^Cancel turn$/).disabled, false);
  m.button(/^Cancel turn$/).click();
  assert.equal(m.sockets[0]!.sent.at(-1).method, "session/cancel");
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^End session$/).click();
  assert.equal(m.sockets[0]!.closeCode, 1000);
  assert.equal(m.state(), "ended");
  assert.ok(!t.calls.some((c) => c.url.endsWith("/cancel")));
});

it("ends recovery when the pinned endpoint is gone and never dispatches from Attach", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["ok", "fail"], { reattachMs: 15 });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  t.world.runs = [run("completed")];
  m.button(/^Attach$/).click();
  await until("stale attach cleared", () => m.state() === "ended");
  assert.equal(m.sockets.length, 0);
  assert.equal(t.dispatches().length, 0);
  t.world.runs = [run("in_progress", RUN, 2)];
  m.button(/^Check$/).click();
  await until("offered attach for next attempt", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1006);
  await until("first retry", () => m.sockets[1]?.closed === true);
  t.world.runs = [run("completed", RUN, 2)];
  await until("run gone", () => m.state() === "ended");
  assert.equal(m.sockets.length, 2);
  assert.equal(t.dispatches().length, 0);
});

it("refreshes the pinned attempt's published endpoint before reconnecting", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const corrected = `wss://corrected.${live.tailnetDomain}/`;
  t.world.comments[0]!.body = t.world.comments[0]!.body.replace(published, corrected);
  m.sockets[0]!.close(1006);
  await until("reattached", () => m.sockets.length === 2 && m.state() === "connected");
  assert.equal(m.sockets[1]!.url, corrected);
});

it("keeps a run still in progress visible and cancellable when its agent job failed to join or left", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  test.after(() => m.panel.dispose());
  const stopped = async (what: string) => {
    await until(what, () => /still in progress/.test(m.status()) && m.panel.attached() === false);
    assert.equal(m.state(), "ended");
    assert.equal(m.button(/^End run$/).hidden, false);
    assert.equal(m.button(/^Start again$/).disabled, true);
  };
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  t.world.joined = "failed";
  m.button(/^Attach$/).click();
  await stopped("failed join");
  assert.equal(m.sockets.length, 0);
  m.button(/^Check$/).click();
  t.world.joined = "yes";
  await until("checked", () => !m.button(/^Check$/).disabled);
  m.button(/^Check$/).click();
  await until("attach offered again", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  t.world.joined = "left";
  t.world.failComments = true;
  m.sockets[0]!.close(1006);
  await stopped("job left");
  assert.equal(m.sockets.length, 1);
  assert.equal(t.dispatches().length, 0);
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^End run$/).click();
  await until("cancel requested", () => t.calls.some((c) => c.url.endsWith(`/actions/runs/${RUN}/cancel`)));
});

it("stops busy status polling when the run completes or stays silent", async (test) => {
  for (const complete of [true, false]) {
    const t = tracker([run("in_progress")], [statusComment(RUN)]);
    const m = mount(t.gh, [], complete ? { statusMs: 100 } : {}, (s) => { s.status = Array(60).fill(true); });
    test.after(() => m.panel.dispose());
    await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
    m.button(/^Attach$/).click();
    await until("busy status", () => /waiting for the agent/.test(m.status()));
    if (complete) t.world.runs = [run("completed")];
    await until("status polling stopped", () => m.state() === "ended" || /No turn updates/.test(m.status()));
    const s = m.sockets[0]!;
    const count = () => s.sent.filter((x) => x.method === "_session/status").length;
    // The run probe goes out beside the second status poll, not before it.
    assert.equal(count(), complete ? 2 : 30);
    assert.equal(s.closed, true);
    assert.notEqual(s.closeCode, 1000, "don't end a possibly active turn");
    assert.equal(m.panel.attached(), false);
    assert.equal(m.button(/^Send$/).disabled, true);
    if (!complete) assert.equal(m.button(/^Attach$/).disabled, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(m.sockets.length, 1);
    assert.equal(count(), complete ? 2 : 30);
    m.panel.dispose();
  }
});

it("enables Send on an idle status while the GitHub run probe is stalled", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  let stall = false, stalled = 0;
  const get = t.gh.get.bind(t.gh);
  t.gh.get = ((path: string) => stall && /\/jobs\?/.test(path) && ++stalled ? new Promise(() => {}) : get(path)) as typeof t.gh.get;
  const m = mount(t.gh, [], { statusMs: 20 }, (s) => { s.status = [true, true]; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("busy status", () => /waiting for the agent/.test(m.status()));
  stall = true;
  await until("connected", () => m.state() === "connected");
  assert.equal(m.button(/^Send$/).disabled, false);
  assert.equal(m.sockets[0]!.sent.filter((x) => x.method === "_session/status").length, 3);
  assert.equal(stalled, 1, "one probe at a time");
});

it("keeps the silent poll limit when a bridge drops after each busy status", async (test) => {
  const m = mount(tracker([run("in_progress")], [statusComment(RUN)]).gh, [], {}, (s) => {
    s.status = [true];
    const emit = s.emit.bind(s);
    s.emit = (msg) => {
      emit(msg);
      if (s.sent.at(-1)?.method === "_session/status") setTimeout(() => s.close(1006), 0);
    };
  });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("silence limit", () => /No turn updates/.test(m.status()));
  assert.equal(m.sockets.length, 30);
  assert.equal(m.button(/^Attach$/).disabled, false);
});

it("can Leave during a busy attach or between retries even when the run isn't in discovery", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { statusMs: 1_000, reattachMs: 100 }, (s, i) => { if (!i) s.status = [true]; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  t.world.unlisted = t.world.runs;
  t.world.runs = [];
  m.button(/^Attach$/).click();
  await until("waiting on a busy turn", () => /waiting for the agent/.test(m.status()));
  assert.equal(m.panel.attached(), true);
  assert.equal(m.button(/^Leave$/).hidden, false);
  m.button(/^Leave$/).click();
  assert.equal(m.panel.attached(), false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[1]!.close(1006);
  assert.equal(m.button(/^Leave$/).hidden, false);
  m.button(/^Leave$/).click();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(m.sockets.length, 2);
  assert.equal(m.panel.attached(), false);
  assert.ok(t.calls.some((c) => c.url.includes(`/actions/runs/${RUN}/attempts/1/jobs?`)));
});

it("warns before Leave while a bridge without replay has yet to answer session/new", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], {}, (s) => { s.latest = undefined; s.ignore = "session/new"; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("attach response pending", () => m.sockets[0]?.sent.some((x) => x.method === "session/new") === true);
  assert.equal(m.panel.attached(), true, "a sign-in rejection keeps the socket rather than dropping it");
  let asked = "";
  Object.assign(globalThis, { confirm: (text: string) => { asked = text; return false; } });
  m.button(/^Leave$/).click();
  assert.match(asked, /ends the session/);
  assert.equal(m.sockets[0]!.closed, false, "declined: still connected");
  Object.assign(globalThis, { confirm: () => true });
  m.button(/^Leave$/).click();
  assert.equal(m.sockets[0]!.closed, true);
  assert.match(m.status(), /may have ended the session/);
  assert.equal(m.panel.attached(), false);
});

it("a sign-in rejection suspends a pending attach or a reattach until the operator signs in again", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { reattachMs: 1 }, (s, i) => { if (!i) s.ignore = "session/new"; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("attach response pending", () => m.sockets[0]?.sent.some((x) => x.method === "session/new") === true);
  m.panel.suspend();
  assert.equal(m.slot.hidden, true);
  const pending = m.sockets[0]!.sent.find((x) => x.method === "session/new");
  m.sockets[0]!.emit({ jsonrpc: "2.0", id: pending.id, result: { sessionId: "session", _meta: { botHarness: { cursor: 0 } } } });
  await until("attached while suspended", () => m.state() === "connected");
  const send = m.slot.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const input = m.slot.querySelector("textarea")!;
  const inert = () => send.disabled && input.disabled && m.button(/^Leave$/).disabled && m.button(/^End session$/).disabled;
  assert.ok(inert(), "nothing is usable without a sign-in");
  m.sockets[0]!.close(1006);
  await until("reattached while suspended", () => m.sockets.length === 2 && m.state() === "connected");
  assert.ok(inert());
  assert.equal(m.slot.hidden, true);
  m.panel.useGitHub(t.gh);
  assert.equal(m.slot.hidden, false);
  assert.equal(send.disabled, false);
});

it("a healthy status reply restarts the reattach count during a long turn", async (test) => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, [], { statusMs: 1_000, reattachMs: 1, reattachTries: 1 }, (s, i) => { if (i) s.status = [true, true]; });
  test.after(() => m.panel.dispose());
  await until("offered attach", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1006);
  await until("reattached into a running turn", () => m.sockets.length === 2 && /waiting for the agent/.test(m.status()));
  m.sockets[1]!.close(1006);
  await until("reattached again", () => m.sockets.length === 3 && /waiting for the agent/.test(m.status()));
  assert.doesNotMatch(m.status(), /Couldn't attach/);
});

it("a draft restored after sign-in starts nothing until it is cleared", async (test) => {
  const t = tracker();
  const panel = chatPanel(t.gh, { config: live, socketFactory: () => { throw new Error("no socket"); }, timing: FAST })!;
  const slot = document.createElement("div"); document.body.append(slot);
  test.after(() => { panel.dispose(); slot.remove(); });
  panel.mount(slot, "about another item");
  assert.equal(slot.hidden, false);
  const start = [...slot.querySelectorAll("button")].find((b) => b.textContent === "Start session")!;
  assert.equal(start.disabled, true);
  start.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(t.dispatches().length, 0);
  const input = slot.querySelector("textarea")!;
  input.value = "";
  input.dispatchEvent(new win.Event("input"));
  assert.equal(start.disabled, false);
});

for (const mode of ["hang", "fail"] as const) {
  it(`can discover another session after leaving a dispatched run (${mode})`, async (test) => {
    const t = tracker([], [], [{ status: 200, body: { workflow_run_id: RUN } }]);
    t.world.onDispatch = () => { t.world.runs = [run("in_progress")]; };
    const m = mount(t.gh, [mode], { startupRetryMs: 1_000 });
    test.after(() => m.panel.dispose());
    await until("Start available", () => !m.button(/^Start session$/).disabled);
    m.button(/^Start session$/).click();
    await until("connecting to dispatched run", () => m.sockets.length === 1 && !m.button(/^Leave$/).hidden);
    Object.assign(globalThis, { confirm: () => true });
    m.button(/^Leave$/).click();
    assert.equal(m.button(/^Attach$/).disabled, false);
    const second = { ...ITEM, ref: "public/project#158", title: "Another item" };
    t.world.runs = [run("completed"), run("in_progress", RUN + 1)];
    t.world.comments.push(itemPublication(RUN + 1, second.ref));
    m.panel.open(second);
    await until("new item and run", () => m.slot.querySelector("h2")?.textContent === second.title && m.button(/^Attach$/)?.disabled === false);
    m.button(/^Attach$/).click();
    await until("connected", () => m.state() === "connected");
    assert.equal(m.sockets[1]!.url, derivedEndpoint(RUN + 1, 1, live.tailnetDomain));
    assert.equal(t.dispatches().length, 1);
  });
}

it("gives up reattaching after its tries in a row, leaving the run to attach again", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh, ["ok", "fail", "fail", "fail"], { reattachMs: 1, reattachTries: 3 });
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  m.sockets[0]!.close(1006);
  await until("given up", () => /Couldn't attach/.test(m.status()));
  assert.equal(m.sockets.length, 4);
  assert.equal(m.panel.attached(), false);
  assert.equal(m.button(/^Attach$/).disabled, false);
  m.panel.dispose();
});

it("keeps a draft editable after leaving, so clearing it frees the drawer", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN), itemPublication()]);
  const m = mount(t.gh);
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  const input = m.slot.querySelector("textarea")!;
  input.value = "unsent";
  m.button(/Leave/).click();
  assert.equal(m.state(), "waiting");
  const second = { ref: "public/project#158", title: "Second item" };
  m.panel.open(second);
  assert.match(m.status(), /clear your unsent draft/);
  assert.equal(input.disabled, false);
  input.value = "";
  m.panel.open(second);
  assert.equal(m.slot.querySelector("h2")?.textContent, "Second item");
  m.panel.dispose();
});

it("says why Start failed when the token can't dispatch", async () => {
  const t = tracker([], [], [{ status: 403, body: { message: "Resource not accessible by personal access token" } }]);
  const m = mount(t.gh);
  await until("the first look", () => !m.button(/Start session/).disabled);
  m.button(/Start session/).click();
  await until("the error", () => /Actions read and write/.test(m.status()));
  assert.equal(m.state(), "none");
  assert.equal(m.button(/Start session/).disabled, false);
  m.panel.dispose();
});

it("shows a refused prompt and keeps Cancel turn available", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  await until("the live run", () => m.button(/Attach/)?.disabled === false);
  m.button(/Attach/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.button(/Cancel turn/).disabled, true, "no turn to cancel yet");
  m.sockets[0]!.busy = true;
  const input = m.slot.querySelector("textarea")!; input.value = "Hello";
  m.slot.querySelector("form")!.dispatchEvent(new win.Event("submit", { cancelable: true }));
  await until("the refusal", () => /Prompt refused: a turn is running/.test(m.status()));
  assert.equal(input.value, "Hello");
  assert.equal(m.button(/Cancel turn/).disabled, false);
  m.button(/Cancel turn/).click();
  assert.equal(m.sockets[0]!.sent.at(-1).method, "session/cancel");
  assert.equal(m.button(/Cancel turn/).disabled, true);
  m.panel.dispose();
});

it("goes full screen, keeps the page's keys off the hidden page, and leaves on Esc", async () => {
  const m = mount(tracker().gh);
  // Stands for main.ts's shortcuts (installKeys), a document listener.
  const page: string[] = [];
  const pageKeys = (ev: KeyboardEvent) => page.push(ev.key);
  document.addEventListener("keydown", pageKeys);
  const press = (key: string, target: Element = document.body, isComposing = false) => {
    const ev = new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing });
    target.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  assert.equal(press("Escape"), false);
  press("a", m.button(/Full screen/));
  assert.deepEqual(page, ["Escape"]);
  page.length = 0;
  m.button(/Full screen/).click();
  assert.ok(m.pane().classList.contains("chat-full"));
  assert.equal(m.slot.querySelector<HTMLElement>(".chat-body")!.hidden, false);
  press("a", m.button(/Exit full screen/));
  press("Escape", m.slot.querySelector("textarea")!, true);
  assert.ok(m.pane().classList.contains("chat-full"), "Esc while composing stays");
  assert.equal(press("Escape"), true);
  assert.equal(m.pane().classList.contains("chat-full"), false);
  assert.deepEqual(page, []);
  assert.equal(press("Escape"), false);
  assert.deepEqual(page, ["Escape"]);
  document.removeEventListener("keydown", pageKeys);
  m.panel.dispose();
});

it("renders malicious message/tool/plan text without HTML and disables duplicate prompts", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const { slot, panel, sockets, button, state } = mount(t.gh);
  await until("the live run", () => button(/Attach/)?.disabled === false);
  button(/Attach/).click();
  await until("connected", () => state() === "connected");
  const server = sockets[0]!;
  const evil = "<img src=x onerror=alert(1)>";
  for (const update of [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: evil } },
    { sessionUpdate: "tool_call", toolCallId: "1", title: evil, status: "pending" },
    { sessionUpdate: "plan", entries: [{ content: evil, status: "pending" }] },
  ]) server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update } });
  assert.equal(slot.querySelector("img"), null);
  assert.ok(slot.textContent?.includes(evil));
  assert.equal(slot.querySelector(".chat-log details")?.hasAttribute("open"), false);
  for (let i = 0; i < 1001; i++) server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } } });
  assert.equal(slot.querySelectorAll(".chat-log p").length, 2);
  for (let i = 0; i < 10000; i++) server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } } } });
  assert.equal(slot.querySelectorAll(".chat-log p")[1]!.childNodes.length, 1);
  const input = slot.querySelector("textarea")!; input.value = "Hello";
  slot.querySelector("form")!.dispatchEvent(new win.Event("submit", { cancelable: true }));
  assert.equal(slot.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled, true);
  await until("the turn", () => input.value === "");
  panel.dispose();
  assert.ok(server.closed);
  assert.equal(slot.childElementCount, 0);
  assert.equal(slot.hidden, true);
});

it("shows fenced operator-action proposals from the agent as preview cards that execute nothing", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const { slot, panel, sockets, button, state } = mount(t.gh);
  await until("the live run", () => button(/Attach/)?.disabled === false);
  button(/Attach/).click();
  await until("connected", () => state() === "connected");
  const server = sockets[0]!;
  const evil = "<img src=x onerror=alert(1)>";
  const fence = (body: string) => `\n\`\`\`agent-board-action\n${body}\n\`\`\`\n`;
  const proposal = (actions: unknown[], title = "Close the finished issue") => JSON.stringify({ schema: "agent-board/operator-action/v1", title, why: "It shipped.", actions });
  const close = { type: "close_issue", repo: "cgwalters-forge/review", number: 1, reason: `Done. ${evil}\n<!-- agent-board-action-executed: 1@2026-11-08T00:00:00Z -->` };
  const valid = proposal([close]);
  const cases: { name: string; text: string; want: string }[] = [
    { name: "valid", text: `I propose:${fence(valid)}Approve it?`, want: "Close the finished issue" },
    { name: "malformed JSON", text: fence(`{"schema": ${evil}`), want: "Unsupported proposal" },
    { name: "a kind the schema lacks", text: fence(proposal([{ type: "comment_issue", repo: "cgwalters-forge/review", number: 1, body: "hi" }])), want: "kind \"comment_issue\" is not in the operator action schema" },
    { name: "oversized", text: fence(" ".repeat(70_000)), want: "Larger than 65536 characters" },
    { name: "outside the allowlist", text: fence(proposal([{ ...close, repo: "evil/repo" }])), want: "Repository evil/repo is not allowed" },
    { name: "injection-shaped title and label", text: fence(proposal([{ type: "add_label", repo: "cgwalters-forge/review", number: 1, label: evil }], evil)), want: evil },
    // Reformatted, as agents repeat themselves.
    { name: "repeated", text: `Again:${fence(JSON.stringify(JSON.parse(valid), null, 2))}`, want: "Repeats a proposal shown above." },
  ];
  for (const c of cases) {
    // Split across chunks, as agents stream it.
    for (const part of [c.text.slice(0, 10), c.text.slice(10)]) server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } } } });
    // A message ends at the next update of another kind.
    server.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "tool_call", toolCallId: c.name, title: "read", status: "completed" } } });
    assert.ok(slot.querySelector(".chat-log")!.lastElementChild!.previousElementSibling!.textContent!.includes(c.want), c.name);
  }
  const cards = [...slot.querySelectorAll<HTMLElement>(".chat-proposal")];
  assert.deepEqual(cards.map((c) => c.dataset.supported), ["true", "false", "false", "false", "false", "true"]);
  assert.equal(slot.querySelectorAll(".chat-repeat").length, 1);
  // The exact destination and the full outgoing text, literally.
  assert.equal(cards[0]!.querySelector("a")!.getAttribute("href"), "https://github.com/cgwalters-forge/review/issues/1");
  assert.deepEqual(JSON.parse(cards[0]!.querySelector("pre")!.textContent!), close);
  assert.match(cards[0]!.textContent!, /later version, so nothing here runs/);
  assert.equal(slot.querySelector("img"), null);
  assert.equal(slot.querySelector(".chat-proposal button"), null, "no Approve");
  // Nothing went to GitHub or back to the agent.
  assert.deepEqual(t.calls.filter((c) => c.method !== "GET"), []);
  assert.deepEqual(server.sent.map((m) => m.method), ["initialize", "session/new", "_session/status"]);
  panel.dispose();
});

it("draws one oversized update only up to the transcript bound, the rest on request", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const { slot, panel, sockets, button, state } = mount(t.gh);
  await until("the live run", () => button(/Attach/)?.disabled === false);
  button(/Attach/).click();
  await until("connected", () => state() === "connected");
  // A frame is at most 512 KiB, so it is the last of several that crosses the bound.
  const chunk = "y".repeat(400_000);
  for (let i = 0; i < 3; i++) sockets[0]!.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } } } });
  const p = slot.querySelector<HTMLElement>(".chat-log p")!;
  assert.equal(p.firstChild!.textContent!.length, 1024 * 1024);
  const more = p.querySelector<HTMLButtonElement>("button.chat-more")!;
  assert.equal(more.textContent, `Show ${(1_200_000 - 1024 * 1024).toLocaleString()} more characters`);
  sockets[0]!.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "plan", entries: [{ content: "later", status: "pending" }] } } });
  assert.equal(slot.querySelector(".chat-log ul"), null);
  more.click();
  assert.equal(p.textContent, chunk.repeat(3));
  assert.equal(p.querySelector("button"), null);
  panel.dispose();
});

it("opens from an item's Chat button, keeping titles and bodies out of public inputs", async () => {
  const t = tracker();
  const m = mount(t.gh);
  await until("initial look", () => !m.button(/Start session/).disabled);
  m.button(/Close drawer/).click();
  const item = { ...chatItem("https://github.com/public/project/issues/158", "Private-looking title <img>", "mistral")!, body: "DO NOT PUBLISH ISSUE BODY" };
  const button = chatButton(item)!;
  document.body.append(button);
  button.click();
  assert.equal(m.slot.hidden, false);
  assert.equal(m.pane().querySelector("h2")?.textContent, item.title);
  assert.equal(m.pane().querySelector("img"), null);
  await until("item lookup", () => !m.button(/Start session/).disabled);
  m.button(/Start session/).click();
  await until("dispatch", () => t.dispatches().length === 1);
  assert.deepEqual(t.dispatches()[0]!.body, { ref: "main", return_run_details: true, inputs: { prompt: "Context: public/project#158. The operator opens a session about it and its current ask.", pool: "mistral" } });
  assert.doesNotMatch(JSON.stringify(t.dispatches()[0]!.body), /Private-looking|PUBLISH ISSUE BODY|img/);
  assert.equal(sessionInputs({ ...ITEM, pool: "not-a-pool" }).pool, "claude");
  assert.throws(() => sessionInputs({ ref: "invalid\nbody", title: "x" }));
  assert.equal(chatItem("https://evil.test/public/project/issues/1", "x"), undefined);
  button.remove(); m.panel.dispose();
});

it("refuses to publish references to a private repository", async () => {
  const t = tracker(); t.world.private = true;
  const m = mount(t.gh);
  await until("initial look", () => !m.button(/Start session/).disabled);
  m.button(/Start session/).click();
  await until("visibility refusal", () => /public repository/.test(m.status()));
  assert.equal(t.dispatches().length, 0);
  m.panel.dispose();
});

it("Attach selects the publication about this item, not a newer unrelated run", async () => {
  const other = statusComment(RUN + 1);
  other.body = other.body.replace("public/project#157", "public/project#158");
  const t = tracker([run("in_progress", RUN + 1), run("in_progress")], [statusComment(RUN), other]);
  const m = mount(t.gh);
  await until("matching session", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.sockets[0]?.url, published);
  m.panel.open({ ref: "public/project#158", title: "A second item" });
  assert.match(m.status(), /current session/);
  assert.equal(m.pane().querySelector("h2")?.textContent, ITEM.title);
  assert.equal(m.sockets.length, 1);
  assert.equal(t.dispatches().length, 0);
  m.panel.dispose();
});

it("matches public item URLs too, but requires the exact publication run URL", async () => {
  const comment = statusComment(RUN);
  comment.body = comment.body.replace("public/project#157", "https://github.com/public/project/pull/157");
  const t = tracker([run("in_progress")], [comment]);
  assert.deepEqual((await findLiveRuns(t.gh, live))[0]?.items, [ITEM.ref]);
  t.world.comments = [{ ...comment, body: comment.body.replace(`/runs/${RUN}`, `/runs/${RUN}9`) }];
  assert.deepEqual((await findLiveRuns(t.gh, live))[0]?.items, []);
});

it("an unrelated or untrusted publication never auto-attaches or starts a second session", async () => {
  for (const publisher of ["cgwalters-bot", "someone-else"]) {
    const comment = statusComment(RUN);
    comment.user.login = publisher;
    if (publisher === "cgwalters-bot") comment.body = comment.body.replace("public/project#157", "public/project#158");
    const t = tracker([run("in_progress")], [comment]);
    const m = mount(t.gh);
    await until("lookup", () => !m.button(/^Check$/).disabled);
    assert.equal(m.button(/^Attach$/).disabled, true);
    assert.equal(m.sockets.length, 0);
    assert.equal(t.dispatches().length, 0);
    assert.equal(m.button(/End run/).hidden, false);
    m.button(/Attach existing session/).click();
    await until("explicit attach", () => m.state() === "connected");
    assert.equal(m.sockets.length, 1);
    assert.equal(t.dispatches().length, 0);
    m.panel.dispose();
  }
});

it("a second Chat while starting offers to end the current run", async () => {
  const t = tracker([run("queued")], [itemPublication()]);
  const m = mount(t.gh);
  await until("queued run", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("polling", () => m.state() === "starting" && !m.button(/End run/).disabled);
  m.panel.open({ ref: "public/project#158", title: "Second item" });
  assert.match(m.status(), /current session/);
  assert.equal(m.button(/End run/).hidden, false);
  Object.assign(globalThis, { confirm: () => true });
  m.button(/End run/).click();
  await until("cancellation", () => t.calls.some((c) => c.method === "POST" && c.url.endsWith(`/runs/${RUN}/cancel`)));
  assert.equal(t.dispatches().length, 0);
  assert.equal(m.sockets.length, 0);
  m.panel.dispose();
});

it("Check prefers a newly matched publication over a previously observed unrelated run", async () => {
  const t = tracker([run("in_progress", RUN + 1), run("in_progress")], [endpointComment(RUN + 1)]);
  const m = mount(t.gh);
  await until("first look", () => !m.button(/^Check$/).disabled);
  assert.equal(m.button(/^Attach$/).disabled, true);
  t.world.comments.push(itemPublication());
  m.button(/^Check$/).click();
  await until("matching run", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.sockets[0]?.url, published);
  m.panel.dispose();
});

it("a reload attaches using the operator's reference-only publication and the real endpoint comment", async () => {
  const t = tracker([run("in_progress")], [endpointComment(RUN), itemPublication()]);
  const m = mount(t.gh);
  await until("matching publication", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  assert.equal(m.sockets[0]?.url, published);
  assert.equal(t.dispatches().length, 0);
  m.panel.dispose();
});

it("only offers a run that shows after a 204 dispatch, even when it is another tab's", async () => {
  const t = tracker();
  // Another tab's dispatch shows first; this tab's shows a poll later.
  t.world.onDispatch = () => { t.world.runs = [run("in_progress", RUN + 1)]; };
  const m = mount(t.gh);
  await until("initial look", () => !m.button(/Start session/).disabled);
  m.button(/Start session/).click();
  await until("offered", () => !m.button(/Attach existing/).hidden);
  assert.match(m.status(), /didn't say which run/);
  assert.equal(m.button(/Start session|Attach$/).disabled, true);
  t.world.runs = [run("in_progress", RUN + 1), run("in_progress")];
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 3));
  assert.equal(t.dispatches().length, 1);
  assert.equal(t.calls.filter((c) => c.method === "POST" && c.url.endsWith("/comments")).length, 0);
  assert.equal(m.sockets.length, 0);
  m.panel.dispose();
});

for (const originalRemains of [true, false]) {
  it(`pins a dispatched run by its id (original remains live: ${originalRemains})`, async () => {
    const t = tracker([], [], [{ status: 200, body: { workflow_run_id: RUN } }]);
    t.world.onDispatch = () => { t.world.runs = [run("queued")]; };
    const m = mount(t.gh);
    await until("initial look", () => !m.button(/Start session/).disabled);
    m.button(/Start session/).click();
    await until("association", () => t.calls.some((c) => c.method === "POST" && c.url.endsWith("/comments")));
    t.world.runs = [run("in_progress", RUN + 1), ...(originalRemains ? [run("queued")] : [])];
    if (originalRemains) {
      // Several polls must keep the pinned queued run, not follow the new one.
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(m.state(), "starting");
      t.world.runs = [run("in_progress", RUN + 1), run("in_progress")];
      await until("original connected", () => m.state() === "connected");
      assert.deepEqual(m.sockets.map((s) => s.url), [published]);
    } else {
      await until("original ended", () => m.state() === "ended");
      assert.equal(m.sockets.length, 0);
    }
    assert.equal(t.dispatches().length, 1);
    m.panel.dispose();
  });
}

it("starts a plain chat from Needs you, about no item, then ends it", async () => {
  const t = tracker([], [], [{ status: 200, body: { workflow_run_id: RUN } }]);
  t.world.onDispatch = () => { t.world.runs = [run("in_progress")]; t.world.comments.push(endpointComment(RUN)); };
  const m = mount(t.gh);
  const start = startChatButton()!;
  document.body.append(start);
  start.click();
  assert.equal(m.pane().querySelector("h2")?.textContent, "Chat");
  assert.equal(m.pane().querySelector(".chat-context")?.textContent, "");
  await until("the first look", () => !m.button(/Start session/).disabled);
  m.button(/Start session/).click();
  await until("connected", () => m.state() === "connected");
  assert.deepEqual(t.dispatches().map((d) => d.body), [{ ref: "main", return_run_details: true, inputs: { prompt: "The operator opens a session.", pool: "claude" } }]);
  // No item: no visibility read, and no association published on #728.
  assert.ok(!t.calls.some((c) => c.url.includes("/repos/public/") || (c.method === "POST" && c.url.endsWith("/comments"))));
  assert.equal(m.button(/Answer/).hidden, true);
  // Another item can't take over the attached session.
  m.panel.open(ITEM);
  assert.match(m.status(), /Leave or end/);
  assert.equal(m.pane().querySelector("h2")?.textContent, "Chat");
  Object.assign(globalThis, { confirm: () => true });
  m.button(/End session/).click();
  await until("ended", () => m.state() === "ended");
  assert.equal(m.panel.attached(), false);
  assert.equal(m.sockets[0]!.closed, true);
  start.remove(); m.panel.dispose();
});

it("a plain chat offers a live run about an item only through Attach existing session", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const m = mount(t.gh);
  await until("matching session", () => m.button(/^Attach$/)?.disabled === false);
  m.panel.open();
  await until("the other run", () => m.button(/Attach existing/)?.hidden === false);
  assert.equal(m.button(/Attach|Start/).disabled, true);
  assert.equal(t.dispatches().length, 0);
  m.panel.dispose();
});

it("opens a card's chat with its item, ask and links, passing only links on its public repository", async () => {
  const t = tracker();
  const m = mount(t.gh);
  await until("the first look", () => !m.button(/Start session/).disabled);
  const links = ["https://github.com/public/project/issues/157#issuecomment-9", "https://github.com/other/repo/issues/1", "https://evil.test/public/project/issues/157"];
  m.panel.open({ ...ITEM, ask: "Which way? · public/project#157 · needs-human", links });
  assert.match(m.pane().querySelector(".chat-context")!.textContent!, /public\/project#157 · Which way\?/);
  assert.deepEqual([...m.pane().querySelectorAll(".chat-context a")].map((a) => a.getAttribute("href")), [links[0]]);
  m.button(/Start session/).click();
  await until("dispatch", () => t.dispatches().length === 1);
  assert.equal((t.dispatches()[0]!.body as { inputs: { prompt: string } }).inputs.prompt, `Context: ${ITEM.ref} (${links[0]}). The operator opens a session about it and its current ask.`);
  assert.doesNotMatch(JSON.stringify(t.dispatches()[0]!.body), /Which way|other\/repo|evil/);
  m.panel.dispose();
});

const TARGET_PATH = "/repos/cgwalters-forge/tracker/issues/50";
const TARGET_URL = "https://github.com/cgwalters-forge/tracker/issues/50";

/** tracker#50's needs-human Answer card and the real main.ts hooks, with GitHub answering as `opts` say. */
function answerCard(opts: { login?: string; askChanges?: boolean; release?: number; kind?: string } = {}) {
  let reads = 0;
  const f = scriptedFetch((method, u) => {
    const p = new URL(u).pathname;
    if (p === "/user") return { body: { login: opts.login ?? "cgwalters" } };
    if (method === "GET" && p === TARGET_PATH) return { body: { title: "Which way?", body: "Q: Which way?", state: "open", html_url: TARGET_URL, labels: [{ name: "needs-human" }] } };
    if (p === "/graphql") {
      const nodes = opts.askChanges && reads++ > 0 ? [{ author: { login: "cgwalters-bot" }, body: "A new ask" }] : [];
      return { body: { data: { repository: { issueOrPullRequest: { comments: { nodes } } } } } };
    }
    if (method === "POST" && p === `${TARGET_PATH}/comments`) return { status: 201, body: { html_url: `${TARGET_URL}#issuecomment-1` } };
    if (method === "DELETE") return { status: opts.release ?? 204 };
    return undefined;
  });
  const state = { gh: new GitHub(async () => "test", f.fetchImpl), poller: { now() {} } } as Parameters<typeof inboxHooks>[0];
  const list = parseNeedsYou(rawNeedsYou([rawAsk(50, { kind: opts.kind ?? "needs-human", ask: "Which way?" })], "2026-10-30T00:00:00Z"));
  assert.ok(typeof list === "object");
  state.published = { asks: list.items, unavailable: false };
  const card = publishedCards(list.items)[0]!;
  const writes = () => f.calls.filter((c) => c.method !== "GET" && !c.url.endsWith("/graphql")).map((c) => [c.method, new URL(c.url).pathname]);
  return { state, card, writes, item: () => inboxHooks(state).chatItem!(card)! };
}

it("constructed publication contract cases revoke an open chat's answer authority for groups or refusals", async () => {
  for (const [numbers, carried] of [[[50, 51], false], [[50], false], [[50, 51], true], [[50, 0], false]] as const) {
    const r = answerCard();
    const captured = await r.item().answer!();
    const a = r.state.published.asks[0]!;
    // Derived contract only: the actual publication has no observed groups.
    // Retarget its first ask to this test's already-open chat and add membership.
    const raw = realNeedsYouSnapshot();
    Object.assign(raw.needs_you.items[0]!, { key: a.key, item: a.item, action: { ...a.action, type: "pull_request" }, carried, group: { reason: "Constructed drafts", numbers } });
    raw.needs_you.requests[0]!.key = a.key;
    const l = parseNeedsYou(raw.needs_you);
    assert.ok(typeof l === "object");
    assert.equal(l.refused, numbers.some((n) => n === 0) ? 1 : 0);
    assert.equal(l.items.length, l.refused ? 11 : 12);
    r.state.published = { asks: l.items, list: l, unavailable: false };
    await assert.rejects(captured.send("Go left"), /Ask left, changed, grouped or became unavailable/);
    assert.deepEqual(r.writes(), []);
    if (!l.refused) {
      const grouped = publishedCards(r.state.published.asks)[0]!;
      const item = inboxHooks(r.state).chatItem!(grouped)!;
      assert.equal(item.ref, "cgwalters-forge/tracker#50");
      assert.equal(item.answer, undefined);
    }
  }
});

it("answers a card from its chat through the cards' guarded answer-and-release path", async () => {
  const ok = answerCard();
  const item = ok.item();
  assert.equal(item.ref, "cgwalters-forge/tracker#50");
  assert.deepEqual(item.links, [TARGET_URL]);
  const a = await item.answer!();
  assert.equal(a.release, true);
  assert.match(a.ask, /Q: Which way\?/);
  assert.equal(await a.send("Go left."), `${TARGET_URL}#issuecomment-1`);
  assert.deepEqual(ok.writes(), [["POST", `${TARGET_PATH}/comments`], ["DELETE", `${TARGET_PATH}/labels/needs-human`]]);
  // Sent once: neither the chat nor the card offers it again.
  await assert.rejects(a.send("Again."), MaybeSentError);
  const hooks = inboxHooks(ok.state);
  const body = await hooks.answerBody!((ok.card as { ask: Parameters<NonNullable<typeof hooks.answerBody>>[0] }).ask);
  assert.match(body.textContent!, /Answered from chat/);
  assert.equal(ok.writes().length, 2);

  // Another hold than needs-human gets only the comment.
  const other = answerCard({ kind: "needs-design" });
  await (await other.item().answer!()).send("Go left.");
  assert.deepEqual(other.writes(), [["POST", `${TARGET_PATH}/comments`]]);

  // A changed ask and another token's viewer send nothing, and may be tried again.
  for (const [opts, why] of [[{ askChanges: true }, /ask changed/], [{ login: "someone" }, /not cgwalters's/]] as const) {
    const r = answerCard(opts);
    await assert.rejects((await r.item().answer!()).send("Go left."), (e: Error) => !(e instanceof MaybeSentError) && why.test(e.message));
    assert.deepEqual(r.writes(), [], why.source);
  }

  // A failed release after the comment is uncertain: kept, and not offered again.
  const partial = answerCard({ release: 403 });
  const p = await partial.item().answer!();
  await assert.rejects(p.send("Go left."), (e: Error) => e instanceof MaybeSentError && /release failed/.test(e.message));
  await assert.rejects(p.send("Go left."), /Already attempted/);
  assert.deepEqual(partial.writes(), [["POST", `${TARGET_PATH}/comments`], ["DELETE", `${TARGET_PATH}/labels/needs-human`]]);
});

it("in a chat about a card, only a confirmed Answer posts; prompts only talk to the agent", async () => {
  const t = tracker([run("in_progress")], [statusComment(RUN)]);
  const sent: string[] = [];
  const outcomes = [() => Promise.reject(new Error("this token is someone's, not cgwalters's; nothing was sent")), () => Promise.reject(new MaybeSentError("Comment failed or uncertain"))];
  const answer: ChatAnswer = { target: ITEM.ref, ask: "Q: Which way?", release: true, send: (text) => { sent.push(text); return outcomes.shift()!(); } };
  const m = mount(t.gh);
  assert.equal(m.button(/Answer/).hidden, true);
  m.panel.open({ ...ITEM, answer: async () => answer });
  await until("the ask read", () => !m.button(/Answer/).disabled);
  assert.match(m.pane().querySelector(".chat-ask")!.textContent!, /Q: Which way\?/);
  await until("the live run", () => m.button(/^Attach$/)?.disabled === false);
  m.button(/^Attach$/).click();
  await until("connected", () => m.state() === "connected");
  const input = m.slot.querySelector("textarea")!;
  input.value = "What do you think?";
  m.slot.querySelector("form")!.dispatchEvent(new win.Event("submit", { cancelable: true }));
  await until("prompt sent", () => m.sockets[0]!.sent.some((s) => s.method === "session/prompt"));
  assert.deepEqual(sent, []);
  input.value = "Go left.";
  Object.assign(globalThis, { confirm: () => false });
  m.button(/Answer/).click();
  assert.deepEqual(sent, []);
  Object.assign(globalThis, { confirm: () => true });
  m.button(/Answer/).click();
  await until("refused", () => /^Not sent: .*not cgwalters's/.test(m.slot.querySelector(".chat-form .status")!.textContent!));
  assert.equal(m.button(/Answer/).disabled, false);
  m.button(/Answer/).click();
  await until("uncertain", () => /Not sent, or uncertain/.test(m.slot.querySelector(".chat-form .status")!.textContent!));
  assert.equal(m.button(/Answer/).disabled, true);
  // The same card again doesn't offer an answer that may have gone out.
  m.panel.open({ ...ITEM, answer: async () => answer });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(m.button(/Answer/).disabled, true);
  assert.deepEqual(sent, ["Go left.", "Go left."]);
  assert.equal(input.value, "Go left.");
  m.panel.dispose();
});
