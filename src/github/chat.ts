// The item chat drawer: start (or find) a session run of a
// configured workflow, wait for its bridge, and talk to it over ACP.
//
// A session run serves one ACP client at a time over a WebSocket in the
// tailnet (agentic-job specs/session.md). Only a normal close (1000), End
// session here, ends it; any other drop, Leave or closing the tab included,
// leaves it waiting for the client, which comes back with the cursor of the
// last notification it saw and gets the rest replayed. The pane only connects
// after the operator asks it to here (Start or Attach), never on page load,
// and it offers an existing published session rather than dispatching beside it.
//
// Operator-action proposals the agent writes show as preview cards only
// (docs/operator-actions.md); nothing the agent sends reaches a write.

import { h } from "../dom.ts";
import { GitHubError, type GitHub } from "./api.ts";
import { CHAT_CONFIG, DEFAULT_REF, chatEndpoint, type ChatConfig, type ChatSource } from "./chatconfig.ts";
import { ITEM_CHAT_EVENT, chatItem, itemLinks, publicItemRef, sessionInputs, type ChatAnswer, type ChatItem } from "./chatitem.ts";
import { MaybeSentError } from "./backend.ts";
import { OPERATOR } from "./config.ts";
import { ACTION_CONFIG, PROPOSAL_LIMIT, actionBlocks } from "./actions.ts";
import { chatProposalCard } from "./actionsview.ts";

export interface ChatPanel {
  mount(slot: HTMLElement, draft?: string): void;
  /** Open the drawer about `item`, or, without one, for a plain chat. */
  open(item?: ChatItem): void;
  dispose(): void;
  /** Whether a session is attached or reattaching: disposing would drop it. */
  attached(): boolean;
  /** Text entered locally, without any GitHub context, to retain on sign-in. */
  draft?(): string;
  /**
   * Hide the drawer and disable every control, keeping its connection: the
   * token was rejected, so nobody is signed in to use it.
   */
  suspend(): void;
  /** Use a new sign-in's client for GitHub reads and dispatches, and lift a suspension: only for the operator. */
  useGitHub(gh: GitHub): void;
}

export interface ChatOptions {
  /** Service-owned destinations; only the hosted entry point discovers these. */
  sessions?: readonly { id: string; label: string }[];
  /** The repository's configuration (CHAT_CONFIG when absent); undefined disables chat. */
  config?: ChatConfig | undefined;
  socketFactory?: (url: string) => WebSocket;
  timing?: Partial<ChatTiming>;
}

/**
 * none: no live run. starting: a run was dispatched or is queued/running,
 * with no endpoint yet. waiting: the endpoint is known; connecting (with
 * retries, while the bridge and its certificate come up), or reattaching
 * after a drop. connected: attached. ended: the session closed normally, or
 * the run finished.
 */
export type ChatState = "none" | "starting" | "waiting" | "connected" | "ended";

/** Run statuses of a run that hasn't finished (`completed` is the only final one). */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

/** How many of a workflow's newest runs of each live status are looked at. */
const RUNS_PER_PAGE = 10;
/** Largest publication comment body read. */
const MAX_COMMENT = 65536;
/** Characters of a session transcript drawn before the rest waits behind a button. */
const TRANSCRIPT_CHARS = 1024 * 1024;
/** Top-level transcript entries drawn. */
const TRANSCRIPT_NODES = 1000;
const FRAME_CHARS = 512 * 1024;
const REPLAY_CHARS = 128 * 1024;
const REPLAY_UPDATES = 250;
/** A dispatch no run ID is followed for: GitHub didn't name one, or a named run was left unread. */
const UNNAMED_DISPATCH = "The last dispatch may still start a chat. Check for a published chat, or open the workflow's runs before trying again.";

export interface SessionRun {
  source: ChatSource;
  id: number;
  attempt: number;
  status: string;
  conclusion?: string | null;
  title: string;
  /** The run's page on github.com. */
  url: string;
  endpoint?: string;
  /** Where the run is, from its jobs' steps, for the status line. */
  stage: RunStage;
  items: string[];
}

const runKey = (r: SessionRun) => `${r.source.repo}/${r.id}/${r.attempt}`;

/**
 * queued: the run hasn't started (any live status but in_progress). preparing: no job lists the tailnet step
 * yet. joining: the agent job is joining the tailnet. working: it has
 * joined, and `since` is when its current step started. left: the agent job
 * has finished or failed to join.
 */
export interface RunStage {
  phase: "queued" | "preparing" | "joining" | "working" | "left";
  since?: string;
}

export interface ChatTiming {
  /** First wait between polls while a run starts; it grows to pollMaxMs. */
  pollMs: number;
  pollMaxMs: number;
  /** Give up waiting for a run to show an endpoint after this long. */
  startLimitMs: number;
  /** Give up on a dispatch whose run hasn't shown up after this long. */
  appearLimitMs: number;
  /** One connection attempt's limit, until the socket opens. */
  openTimeoutMs: number;
  /** Each of initialize, session/new and _session/status, once the socket is open. */
  attachTimeoutMs: number;
  /** Bridges without replay may not listen until the first turn finishes. */
  startupRetryMs: number;
  startupRetryMaxMs: number;
  startupLimitMs: number;
  /**
   * As `agentic-job session connect`: the wait between connection attempts
   * and how many in a row, which outlasts serve's wait for its certificate,
   * then the wait between status asks once back after a drop.
   */
  reattachMs: number;
  reattachTries: number;
  /** First wait between status polls during an attached turn; it grows to statusMaxMs. */
  statusMs: number;
  statusMaxMs: number;
  heartbeatMs: number;
}

export const CHAT_TIMING: ChatTiming = {
  pollMs: 5_000,
  pollMaxMs: 30_000,
  startLimitMs: 20 * 60_000,
  appearLimitMs: 2 * 60_000,
  openTimeoutMs: 15_000,
  attachTimeoutMs: 120_000,
  startupRetryMs: 5_000, startupRetryMaxMs: 60_000, startupLimitMs: 30 * 60_000,
  reattachMs: 2_000, reattachTries: 30,
  statusMs: 1_000, statusMaxMs: 20_000, heartbeatMs: 20_000,
};

type IssueComment = { body: string; user: { login: string } | null; created_at?: string; updated_at?: string };

async function recentComments(gh: GitHub, issue: string): Promise<IssueComment[]> {
  const count = (await gh.get<{ comments: number }>(issue)).data.comments;
  const page = Math.max(1, Math.ceil(count / 100));
  const read = async (n: number) => (await gh.get<IssueComment[]>(`${issue}/comments?per_page=100&page=${n}`)).data;
  const last = await read(page);
  // A new page may contain only one comment; don't lose a live publication
  // just because it landed near the end of the preceding page.
  return page > 1 && last.length < 100 ? [...await read(page - 1), ...last].slice(-100) : last;
}

/**
 * A supervisor run is a chat only if its publisher names the endpoint for
 * this run and attempt. A run URL alone also occurs for non-session runs.
 */
function publishedEndpoint(comments: readonly IssueComment[], source: ChatSource, id: number, runUrl: string, domain: string, attempt: number): string | undefined {
  const host = `agentic-job-${id}-${attempt}-agent.${domain}`;
  for (const comment of comments.slice(-100).reverse()) {
    if (comment.user?.login !== source.publisher || typeof comment.body !== "string" || comment.body.length > MAX_COMMENT) continue;
    const urls: string[] = comment.body.match(/(?:https|wss):\/\/[^\s<>\x60)\]]+/g) ?? [];
    if (!urls.includes(runUrl)) continue;
    const endpoints = new Set(urls.map((u) => chatEndpoint(u, domain)).filter((e): e is string => !!e && new URL(e).hostname === host));
    if (endpoints.size) return endpoints.size === 1 ? endpoints.values().next().value : undefined;
  }
  return undefined;
}

/**
 * The step of the agentic-job agent job after which its tailnet name
 * resolves. A run is in progress, and its endpoint published, a minute or
 * more before then; dialing the name meanwhile only gets NXDOMAIN, which a
 * resolver may keep answering after the node arrives (an iPhone that started
 * a session this way never reached its bridge).
 */
export const TAILNET_STEP = "Join the tailnet";

type RawStep = { name: string; status: string; conclusion: string | null; started_at?: string | null };
type RawJob = { name: string; status: string; steps?: RawStep[] };

async function runJobs(gh: GitHub, base: string, id: number, attempt?: number): Promise<RawJob[]> {
  const res = await gh.get<{ jobs?: RawJob[] }>(`${base}/actions/runs/${id}${attempt === undefined ? "" : `/attempts/${attempt}`}/jobs?per_page=100`);
  return res.data.jobs ?? [];
}

/**
 * Where an in-progress run's agent job is: on the tailnet (working) once the
 * step has succeeded and until the job finishes, joining before then, left
 * if it failed or after, and preparing when no job lists the step, as
 * before its job starts or if the step is renamed.
 */
function runStage(listed: RawJob[]): RunStage {
  const jobs = listed.filter((j) => j.steps?.some((s) => s.name === TAILNET_STEP));
  if (!jobs.length) return { phase: "preparing" };
  const stages = jobs.filter((j) => j.status !== "completed").map((j): RunStage => {
    const at = j.steps!.findIndex((s) => s.name === TAILNET_STEP);
    const step = j.steps![at]!;
    if (step.status !== "completed") return { phase: "joining" };
    if (step.conclusion !== "success") return { phase: "left" };
    const since = j.steps!.slice(at + 1).find((s) => s.status === "in_progress")?.started_at;
    return { phase: "working", ...(typeof since === "string" && !Number.isNaN(Date.parse(since)) ? { since } : {}) };
  });
  return stages.find((s) => s.phase === "working") ?? stages.find((s) => s.phase === "joining") ?? { phase: "left" };
}

/** HH:MM, local time. */
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What a live run is doing, from its jobs' steps, in a sentence. */
export function stageText(run: Pick<SessionRun, "stage" | "status">): string {
  const s = run.stage;
  switch (s.phase) {
    case "queued": return `The run is ${run.status.replace("_", " ")}.`;
    case "preparing": return "The run is preparing its agent job.";
    case "joining": return "The agent job is joining the tailnet.";
    case "left": return "The agent job isn't on the tailnet.";
    case "working": return `The agent job is on the tailnet${s.since ? ` (agent step since ${clock(s.since)})` : ""}.`;
  }
}

/**
 * Discover live chats by their endpoint publications. A pinned run is
 * already known to be a chat (dispatched here or previously discovered),
 * so follow it even before publication or once it finishes.
 */
export async function findSessionRuns(gh: GitHub, config: ChatConfig, pinned?: Pick<SessionRun, "source" | "id">): Promise<SessionRun[]> {
  type ListedRun = { id: number; run_attempt?: number; status: string; conclusion?: string | null; display_title: string; event: string };
  const sessions: SessionRun[] = [];
  for (const source of pinned ? [pinned.source] : config.sources) {
    const base = `/repos/${source.repo}`;
    // Ask for each live status: finished runs, however many, can't push a live chat off the page.
    const runs = pinned ? [(await gh.get<ListedRun>(`${base}/actions/runs/${pinned.id}`)).data]
      : [...new Map((await Promise.all([...LIVE_STATUSES].map(async (status) =>
        (await gh.get<{ workflow_runs: ListedRun[] }>(`${base}/actions/workflows/${source.workflow}/runs?event=workflow_dispatch&status=${status}&per_page=${RUNS_PER_PAGE}&exclude_pull_requests=true`)).data.workflow_runs.slice(0, RUNS_PER_PAGE))))
        .flat().map((r) => [r.id, r])).values()].sort((a, b) => b.id - a.id);
    const found = runs.filter((r) => Number.isSafeInteger(r.id) && r.event === "workflow_dispatch"
      && (pinned ? r.id === pinned.id : LIVE_STATUSES.has(r.status)));
    if (!found.length) continue;
    const comments = found.some((r) => LIVE_STATUSES.has(r.status)) ? await recentComments(gh, `${base}/issues/${source.issue}`) : [];
    for (const run of found) {
      const url = `https://github.com/${source.repo}/actions/runs/${run.id}`;
      const attempt = Number.isSafeInteger(run.run_attempt) && run.run_attempt! > 0 ? run.run_attempt! : 1;
      const named = publishedEndpoint(comments, source, run.id, url, config.tailnetDomain, attempt);
      if (!named && !pinned) continue;
      const listed = LIVE_STATUSES.has(run.status) ? runStage(await runJobs(gh, base, run.id, pinned || attempt > 1 ? attempt : undefined)) : { phase: "left" } as const;
      // A run held as waiting or pending may still have its agent job up.
      const stage: RunStage = listed.phase === "preparing" && run.status !== "in_progress" ? { phase: "queued" } : listed;
      const items = [...new Set(comments.slice(-100).filter((c) => (c.user?.login === source.publisher || c.user?.login === OPERATOR) && typeof c.body === "string" && c.body.length <= MAX_COMMENT && c.body.match(/https:\/\/[^\s<>\x60)\]]+/g)?.some((u) => u === url || u === `${url}/attempts/${attempt}`))
        .flatMap((c) => [
          ...(c.body.match(/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9]\d{0,9}(?!\d)/g) ?? []).map(publicItemRef),
          ...(c.body.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d{0,9}(?!\d)/g) ?? []).map((u) => chatItem(u, "")?.ref),
        ]).filter((r): r is string => !!r))];
      const endpoint = stage.phase === "working" ? named : undefined;
      sessions.push({ source, id: run.id, attempt, status: run.status, title: String(run.display_title ?? ""), url, stage, items, ...(run.conclusion !== undefined ? { conclusion: run.conclusion } : {}), ...(endpoint ? { endpoint } : {}) });
    }
  }
  return sessions;
}

/**
 * Dispatch a source's workflow. GitHub answers 204, or 200 with the new
 * run's id when it chooses to say; the id is returned when given. A
 * failure that leaves it unknown whether GitHub took the dispatch (no
 * answer, a timeout, a server error) is returned as unnamed too.
 */
export async function dispatchSession(gh: GitHub, source: ChatSource, item: ChatItem | undefined): Promise<number | undefined> {
  const path = `/repos/${source.repo}/actions/workflows/${source.workflow}/dispatches`;
  const ref = source.ref ?? DEFAULT_REF;
  const inputs = { session: "true", ...sessionInputs(item) };
  // A reference to a private repository is private too; workflow inputs are public.
  if (item) {
    const visibility = await gh.get<{ private: boolean }>(`/repos/${item.ref.split("#")[0]!}`);
    if (visibility.data.private !== false) throw new Error("Chat workflow prompts require a public repository reference.");
  }
  try {
    let res: { workflow_run_id?: unknown } | undefined;
    try {
      res = await gh.send("POST", path, { ref, inputs, return_run_details: true });
    } catch (e) {
      // A 422 dispatched nothing; it may be an API without return_run_details, so ask once more without it.
      if (!(e instanceof GitHubError && e.status === 422)) throw e;
      res = await gh.send("POST", path, { ref, inputs });
    }
    const id = res?.workflow_run_id;
    return typeof id === "number" && Number.isSafeInteger(id) ? id : undefined;
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) {
      throw new Error(`Starting a session needs a token with Actions read and write access on ${source.repo}. ${e.message}`);
    }
    // Only a refusal (4xx) says nothing was dispatched.
    if (!(e instanceof GitHubError) || e.status >= 500) return undefined;
    throw e;
  }
}

type Pending = { method: string; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type Replay = {
  cursor: number;
  sessionId: string;
  gap: () => void;
  draw: (updates: readonly Notification[], missingPrefix: boolean) => void;
};
type Notification = { cursor: number; size: number; update?: { sessionId: unknown; value: any } };

const isCursor = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
class AcpTimeoutError extends Error {}
class AcpSessionChanged extends Error {}

/**
 * One JSON-RPC message per WebSocket text frame; no GitHub credentials.
 * `cursor` is the last notification seen, which attach asks the bridge to
 * replay after, or the one the bridge offers when it no longer keeps that.
 */
export class AcpClient {
  #next = 0;
  #pending = new Map<number, Pending>();
  #closed = false;
  #newRequest: number | undefined;
  #replay: Notification[] = [];
  #replaySize = 0;
  #replayGap = false;
  readonly #onClose: (code?: number) => void;
  readonly #resume: Replay | undefined;
  sessionId = "";
  cursor: number | undefined;
  readonly socket: WebSocket;

  get canResume(): boolean { return !!this.sessionId && this.cursor !== undefined; }

  /** Without a cursor, attach asks for no replay. */
  constructor(socket: WebSocket, update: (value: any) => void, closed: (code?: number) => void, replay?: Replay) {
    this.socket = socket; this.cursor = replay?.cursor;
    this.#onClose = closed; this.#resume = replay;
    socket.onmessage = (event) => {
      if (this.#closed) return;
      // Don't parse oversized frames. The attach response advances past any
      // skipped history; closing here would request the same frame forever.
      if (typeof event.data !== "string" || event.data.length > FRAME_CHARS) { this.#skipFrame(); return; }
      let m;
      try { m = JSON.parse(event.data); } catch { this.#skipFrame(); return; }
      try {
        if (m?.jsonrpc !== "2.0") return;
        if (typeof m.method === "string" && m.id === undefined) {
          const p = m.params;
          const next = p?._meta?.botHarness?.cursor;
          const chunk = m.method === "session/update" && p ? { sessionId: p.sessionId, value: p.update } : undefined;
          if (this.sessionId) {
            if (replay && this.canResume && isCursor(next)) {
              if (next <= (this.cursor ?? 0)) return;
              if (next !== (this.cursor ?? 0) + 1 || chunk && chunk.sessionId !== this.sessionId) replay.gap();
              this.cursor = next;
            }
            if (chunk && chunk.sessionId === this.sessionId) update(chunk.value);
          } else if (replay && this.#newRequest !== undefined && isCursor(next)) {
            // The bridge numbers all notifications, including extensions
            // that the drawer doesn't render. Keep the newest bounded suffix.
            const size = event.data.length;
            if (size > REPLAY_CHARS) this.#skipFrame();
            else {
              while (this.#replaySize + size > REPLAY_CHARS || this.#replay.length >= REPLAY_UPDATES) this.#replaySize -= this.#replay.shift()!.size;
              this.#replay.push({ cursor: next, size, ...(chunk ? { update: chunk } : {}) });
              this.#replaySize += size;
            }
          }
        }
        else if (m.id !== undefined && m.method) socket.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Unsupported client method" } }));
        else {
          const p = this.#pending.get(m.id);
          if (!p) return;
          clearTimeout(p.timer); this.#pending.delete(m.id);
          try {
            if (m.error) {
              const since = m.error.data?.since;
              if (p.method === "session/new" && m.id === this.#newRequest && replay && m.error.code === -32602 && isCursor(since)) {
                if (since !== this.cursor) replay.gap();
                this.cursor = since;
              }
              throw new Error(String(m.error.message ?? "ACP request failed"));
            }
            if (m.id === this.#newRequest) this.#finishAttach(m.result);
            p.resolve(m.result);
          } catch (e) { p.reject(e instanceof Error ? e : new Error(String(e))); }
          finally { if (m.id === this.#newRequest) { this.#newRequest = undefined; this.#clearReplay(); } }
        }
      } catch { this.disconnect(); }
    };
    socket.onclose = (event) => this.#finishClose(event?.code);
  }

  #clearReplay() {
    this.#replay = []; this.#replaySize = 0; this.#replayGap = false;
  }

  #skipFrame() {
    // A live frame we can't read may be a prompt's reply, which no replay
    // brings back: drop so the prompt fails and the reattach polls status.
    const prompting = [...this.#pending.values()].some((p) => p.method === "session/prompt");
    if (!this.#resume || (this.sessionId && !this.canResume) || prompting) this.disconnect();
    else if (this.#newRequest !== undefined) { this.#clearReplay(); this.#replayGap = true; }
    else if (this.sessionId) this.#resume.gap();
  }

  #finishAttach(session: any) {
    const id = session?.sessionId;
    if (typeof id !== "string" || !id) throw new Error("Missing ACP session id");
    const replay = this.#resume;
    if (replay) {
      if (replay.sessionId && replay.sessionId !== id) throw new AcpSessionChanged("The ACP session changed");
      const latest = session._meta?.botHarness?.cursor;
      // Old bridges ignore `since` and return only the session ID. Do not
      // downgrade a resumed session or accept an invalid advertised cursor.
      if (latest === undefined && !replay.sessionId && !replay.cursor && !this.#replayGap && !this.#replay.length) this.cursor = undefined;
      else {
        if (!isCursor(latest) || latest < replay.cursor) throw new Error("Invalid ACP replay cursor");
        // Draw only the verified suffix ending at the advertised cursor. It
        // can start late after a bridge history limit or a local frame skip.
        let start = this.#replay.length;
        let next = latest;
        while (start > 0 && next > replay.cursor) {
          const p = this.#replay[start - 1]!;
          if (p.cursor !== next || (p.update && p.update.sessionId !== id)) break;
          start--; next--;
        }
        replay.draw(this.#replay.slice(start), this.#replayGap || next !== replay.cursor);
        this.cursor = latest;
      }
    }
    this.sessionId = id;
  }

  #finishClose(code?: number) {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new Error("Session disconnected")); }
    this.#pending.clear(); this.#newRequest = undefined; this.#clearReplay();
    this.#onClose(code);
  }

  disconnect() {
    if (this.#closed) return;
    // A half-open socket need not deliver a close event promptly.
    this.#finishClose();
    this.socket.close();
  }

  request(method: string, params: unknown, timeout = 60_000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.#closed) { reject(new Error("Session disconnected")); return; }
      const id = ++this.#next;
      const timer = setTimeout(() => {
        this.#pending.delete(id); reject(new AcpTimeoutError("ACP response timed out"));
        // The caller handles timeouts (and can report which request failed).
      }, timeout);
      this.#pending.set(id, { method, resolve, reject, timer });
      if (method === "session/new" && !this.sessionId) this.#newRequest = id;
      try { this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
      catch (e) { clearTimeout(timer); this.#pending.delete(id); reject(e); }
    });
  }

  async attach(timeout = 60_000): Promise<void> {
    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, timeout);
    if (init?.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
    await this.request("session/new", { cwd: "/", mcpServers: [], ...(this.cursor === undefined ? {} : { _meta: { botHarness: { since: this.cursor } } }) }, timeout);
  }

  async running(timeout: number): Promise<boolean> {
    const running = (await this.request("_session/status", { sessionId: this.sessionId }, timeout))?.running;
    if (typeof running !== "boolean") throw new Error("Unreadable session status");
    return running;
  }

  cancel(): void {
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }));
  }
}

const STATE_TEXT: Record<ChatState, string> = {
  none: "no session",
  starting: "starting",
  waiting: "connecting",
  connected: "connected",
  ended: "ended",
};

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const CONFIGURED_ENDED = "Session ended. A new conversation needs the session server restarted; no transcript replay is available.";

export function chatPanel(gh: GitHub, options: ChatOptions = {}): ChatPanel | undefined {
  const sessions = options.sessions;
  const config: ChatConfig | undefined = sessions ? { tailnetDomain: "", sources: [] } : "config" in options ? options.config : CHAT_CONFIG;
  if (!config) return undefined;
  const socketFactory = options.socketFactory ?? ((url: string) => new WebSocket(url));
  const t = { ...CHAT_TIMING, ...options.timing };
  let cleanup = () => {};
  let isAttached = () => false;
  let readDraft = () => "";
  let suspended = false;
  let setSuspended = (_on: boolean) => {};
  let disposed = false;
  let open = (_item?: ChatItem) => {};
  return { open(item) { open(item); }, dispose() { disposed = true; cleanup(); }, attached: () => !disposed && isAttached(), draft: () => disposed ? "" : readDraft(),
    suspend() { if (!suspended) { suspended = true; setSuspended(true); } }, useGitHub(next) { gh = next; if (suspended) { suspended = false; setSuspended(false); } }, mount(slot, draft) {
    if (disposed) return;
    const doc = slot.ownerDocument;
    const pane = h("section", { class: "chat-panel", "aria-label": "Session chat" });
    const title = h("h2");
    let item: ChatItem | undefined;
    const badge = h("span", { class: "chat-state" });
    const sourceSelect = h("select", { "aria-label": "Session workflow" }, ...config.sources.map((s, i) => h("option", { value: String(i) }, `${s.repo} ${s.workflow}`)));
    sourceSelect.hidden = config.sources.length < 2;
    const provider = h("select", { "aria-label": "Provider" }, h("option", { value: "" }, "Choose provider"),
      ...(sessions ?? []).map((s) => h("option", { value: s.id }, s.label)));
    provider.hidden = !sessions?.length;
    // TODO(cgwalters-forge/agentic-job#3616): offer fresh conversations only
    // after the listener defines and advertises a capability for them.
    const start = h("button", { type: "button", class: "small primary" }, "Start session");
    const check = h("button", { type: "button", class: "small" }, "Check");
    const full = h("button", { type: "button", class: "small", "aria-pressed": "false" }, "Full screen");
    const disconnect = h("button", { type: "button", class: "small" }, sessions ? "Disconnect" : "Leave");
    const existing = h("button", { type: "button", class: "small" }, "Attach existing session");
    const end = h("button", { type: "button", class: "small" });
    const close = h("button", { type: "button", class: "small" }, "Close drawer");
    const status = h("p", { class: "status chat-status", role: "status" });
    const runLink = h("a", { class: "chat-run", target: "_blank", rel: "noopener" });
    const log = h("div", { class: "chat-log", role: "log", "aria-live": "polite" });
    const input = h("textarea", { "aria-label": "Prompt", maxlength: "65536", rows: "3" });
    input.value = draft ?? "";
    readDraft = () => input.value;
    /** A draft restored after sign-in belongs to no conversation here: copy-only until cleared. */
    let restored = !!draft?.trim();
    const delivery = h("p", { class: "note", role: "status", hidden: "" });
    const send = h("button", { type: "submit", class: "primary" }, "Send");
    const cancel = h("button", { type: "button" }, "Cancel turn");
    // Answering is the only write here, and never a prompt: it posts on the item, not to the agent.
    const answer = h("button", { type: "button" }, "Answer on GitHub");
    const answerStatus = h("p", { class: "status", role: "status" });
    const context = h("div", { class: "chat-context" });
    const form = h("form", { class: "chat-form" }, input, delivery, h("div", { class: "chat-bar" }, send, cancel, answer), answerStatus);
    const body = h("div", { class: "chat-body" }, log, form);

    let state: ChatState = "none";
    /** The operator asked this tab to attach (Start or Attach); only then does it connect. */
    let armed = false;
    let run: SessionRun | undefined;
    /**
     * A run whose ID GitHub returned at dispatch, kept until it finishes or
     * is left or ended here, even after polling gives up, so a chat queued
     * for long is still checked, attached and ended by its ID.
     */
    let dispatched: { at: number; source: ChatSource; id: number; published?: boolean } | undefined;
    /** The source and time of a dispatch GitHub didn't name, or whose named run was left unread: Start asks before another until the operator agrees. */
    let unconfirmed: { source: ChatSource; at: number } | undefined;
    /** Runs whose session this tab ended or saw end: never attach to them again. */
    const finished = new Set<string>();
    /** Replay state belongs to a single run attempt and ACP session. */
    let shown = "", sessionId = "", cursor = 0;
    let sessionChanged = false;
    /** Reattaches tried in a row since a connection dropped, and why this tab closes its own, if it does. */
    let tries = 0, closing: "end" | "leave" | undefined;
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    /** The pinned configured listener admits only one client, even after close. */
    const consumed = new Set<string>();
    let selectedProvider = "";
    let client: AcpClient | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline = 0;
    let delay = t.pollMs;
    let startupDelay = t.startupRetryMs;
    let busy = false;
    let awaitingTurn = false;
    /** A prompt was refused because a turn is running: Cancel turn stays offered. */
    let refused = false;
    let working = false;
    /** Bumped whenever a flow is abandoned, so its pending awaits stop there. */
    let generation = 0;
    let chars = 0;
    const tools = new Map<string, HTMLElement>();
    let current: HTMLElement | undefined;
    let currentKind = "";
    let replaying = false;
    let currentHasReplay = false;
    /** The message being drawn, for its proposals: the chunks drawn, each whole, even the one that crossed the display budget. */
    let currentText = "";
    /** Proposals already carded in this transcript. */
    const proposed = new Set<string>();
    /** The item's ask as read for this drawer; sending it once, sent or uncertain, ends answering here. */
    let answering: ChatAnswer | undefined;
    let answerBusy = false;
    let answered = false;
    /** Opened once: a plain chat then counts as a context of its own. */
    let seen = false;

    /** Whether a run is about this drawer's item, or, for a plain chat, about none. */
    const matches = (r: SessionRun) => item ? r.items.includes(item.ref) : !r.items.length;
    const source =() => config.sources[Number(sourceSelect.value)] ?? config.sources[0]!;
    const schedule = (fn: () => void, ms: number) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
    const say = (text: string) => { status.textContent = text; };

    const controls = () => {
      const other = state !== "ended" && !!run && !matches(run) && run.id !== dispatched?.id;
      pane.dataset.state = state;
      badge.dataset.state = state;
      badge.textContent = state === "none" || armed || state === "connected" || state === "ended" ? STATE_TEXT[state] : `${STATE_TEXT[state]} · not attached`;
      const attachable = !armed && !client && run !== undefined && (state === "starting" || state === "waiting");
      start.textContent = attachable ? (sessionChanged && run && runKey(run) === shown ? "Attach new session" : "Attach")
        : state === "ended" ? "Start again" : "Start session";
      start.disabled = working || armed || !!client || other || restored;
      existing.hidden = !other || armed || !!client;
      // Attached, End closes normally, which ends the session; otherwise it cancels the run.
      end.textContent = client?.sessionId ? "End session" : "End run";
      end.hidden = !run || state === "ended";
      existing.disabled = working || restored;
      end.disabled = working || closing === "end";
      check.disabled = working || armed || !!client;
      sourceSelect.disabled = armed || !!client;
      if (sessions) {
        start.textContent = "Attach";
        start.hidden = consumed.has(provider.value);
        start.disabled = !provider.value || consumed.has(provider.value) || armed || !!client;
        check.hidden = sourceSelect.hidden = existing.hidden = end.hidden = true;
        provider.disabled = armed || !!client;
      }
      const legacy = !!client?.sessionId && !client.canResume;
      disconnect.textContent = sessions || legacy ? "Disconnect" : "Leave";
      // A run named at dispatch but never read: Leave stops following it.
      const unread = !armed && !run && !!dispatched;
      disconnect.hidden = sessions ? state !== "connected" : working || !unread && (!armed || state !== "waiting" && state !== "connected");
      disconnect.disabled = closing === "end";
      send.disabled = state !== "connected" || busy || closing === "end";
      cancel.disabled = !client?.sessionId || !(busy || refused || awaitingTurn) || closing === "end";
      // A draft kept past its session stays editable, so it can be cleared.
      input.disabled = state !== "connected" && !input.value && !answering;
      answer.hidden = !item?.answer;
      answer.disabled = !answering || answerBusy || answered;
      if (run) { runLink.href = run.url; runLink.textContent = `Run ${run.id}${run.title ? `: ${run.title}` : ""}`; runLink.hidden = false; }
      else if (dispatched) {
        runLink.href = `https://github.com/${dispatched.source.repo}/actions/runs/${dispatched.id}`;
        runLink.textContent = `Run ${dispatched.id}`;
        runLink.hidden = false;
      } else if (unconfirmed) {
        runLink.href = `https://github.com/${unconfirmed.source.repo}/actions/workflows/${unconfirmed.source.workflow}`;
        runLink.textContent = "Open supervisor workflow runs";
        runLink.hidden = false;
      } else runLink.hidden = true;
      body.hidden = state === "none" && !input.value && !log.childElementCount && !pane.classList.contains("chat-full");
      if (suspended) for (const c of [provider, sourceSelect, start, check, full, disconnect, existing, end, input, send, cancel, answer]) c.disabled = true;
    };
    const go = (next: ChatState, text?: string) => { state = next; if (text !== undefined) say(text); controls(); };

    /**
     * Draw as far as the transcript's display budget goes, then a button that
     * shows the rest on request: one oversized update can't flood the page,
     * and its full text stays reachable.
     */
    const bounded = (s: string): [Text, ...HTMLElement[]] => {
      const room = Math.max(0, TRANSCRIPT_CHARS - chars);
      chars += Math.min(s.length, room);
      if (s.length <= room) return [doc.createTextNode(s)];
      const rest = s.slice(room);
      const more = h("button", { type: "button", class: "chat-more" }, `Show ${rest.length.toLocaleString()} more characters`);
      more.addEventListener("click", (e) => { e.preventDefault(); more.replaceWith(rest); });
      return [doc.createTextNode(s.slice(0, room)), more];
    };

    const render = (u: any) => {
      if (!u || chars >= TRANSCRIPT_CHARS || log.childElementCount >= TRANSCRIPT_NODES) { say("Transcript display limit reached"); return; }
      const text = (v: unknown) => typeof v === "string" ? v : "";
      let node: HTMLElement | undefined;
      if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "user_message_chunk") {
        if (u.content?.type === "text") {
          const chunk = text(u.content.text);
          if (!chunk) return;
          if (current && currentKind !== u.sessionUpdate) endMessage();
          if (!current) {
            current = h("p", { class: u.sessionUpdate === "user_message_chunk" ? "chat-user" : "chat-agent" }); currentKind = u.sessionUpdate; log.append(current);
          }
          currentText += chunk;
          currentHasReplay ||= replaying;
          const [head, ...more] = bounded(chunk);
          const leaf = current.firstChild;
          if (leaf) leaf.nodeValue = (leaf.nodeValue ?? "") + head.data;
          else current.append(head);
          current.append(...more);
        }
      } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        const id = text(u.toolCallId);
        node = tools.get(id);
        if (!node) { node = h("details"); tools.set(id, node); }
        node.replaceChildren(h("summary", {}, ...bounded(`${text(u.title) || "Tool"} · ${text(u.status)}`)), h("pre", {}, ...bounded(text(JSON.stringify(u.content ?? u.rawOutput ?? "")))));
      } else if (u.sessionUpdate === "plan" && Array.isArray(u.entries)) {
        node = h("ul", {}, ...u.entries.slice(0, 100).map((e: any) => h("li", {}, ...bounded(`${text(e?.status)}: ${text(e?.content)}`))));
      }
      if (u.sessionUpdate !== "agent_message_chunk" && u.sessionUpdate !== "user_message_chunk") endMessage();
      if (node && !node.parentNode) log.append(node);
    };

    /**
     * Ends the message being drawn. After an agent's, a card for each
     * operator-action proposal it fences; a proposal already carded is only
     * noted. Cards are previews: nothing from the agent reaches a write.
     */
    function endMessage() {
      const text = current && currentKind === "agent_message_chunk" ? currentText : "";
      const fromReplay = replaying || currentHasReplay;
      current = undefined; currentText = "";
      currentHasReplay = false;
      for (const block of actionBlocks(text)) {
        const cost = Math.min(block.length, PROPOSAL_LIMIT);
        if (fromReplay && (chars + cost > TRANSCRIPT_CHARS / 2 || log.childElementCount >= TRANSCRIPT_NODES / 2)) { gap(); return; }
        if (chars >= TRANSCRIPT_CHARS || log.childElementCount >= TRANSCRIPT_NODES) { say("Transcript display limit reached"); return; }
        chars += cost;
        // Agents reformat a proposal they repeat; its JSON value is what counts.
        let key = block.trim();
        try { key = JSON.stringify(JSON.parse(block)); } catch { /* Not JSON: compared as text. */ }
        log.append(proposed.has(key) ? h("p", { class: "note chat-repeat" }, "Repeats a proposal shown above.") : chatProposalCard(block, ACTION_CONFIG));
        proposed.add(key);
      }
    }

    const clearLog = () => { log.replaceChildren(); chars = 0; tools.clear(); current = undefined; currentText = ""; currentHasReplay = false; proposed.clear(); };

    const resetReplay = () => { clearLog(); sessionId = ""; cursor = 0; sessionChanged = false; };

    const gap = () => {
      current = undefined; currentText = ""; currentHasReplay = false; tools.clear();
      if (log.lastElementChild?.classList.contains("chat-gap")) return;
      if (log.childElementCount <= TRANSCRIPT_NODES) log.append(h("p", { class: "note chat-gap" }, "Some session output is unavailable here. See the run transcript."));
    };

    const drawReplay = (updates: readonly Notification[], missingPrefix: boolean) => {
      // Raw frame size covers rendered text and proposal text again. Leave
      // at least half the budget for live replies, even across reattaches.
      // Reserve a node for the gap marker if the whole batch won't fit.
      let charRoom = TRANSCRIPT_CHARS / 2 - chars - currentText.length;
      let nodeRoom = TRANSCRIPT_NODES / 2 - log.childElementCount - 1;
      let start = updates.length;
      while (start > 0) {
        const p = updates[start - 1]!;
        charRoom -= 2 * p.size;
        nodeRoom -= p.update ? 2 : 0;
        if (charRoom < 0 || nodeRoom < 0) break;
        start--;
      }
      if (missingPrefix || start > 0) gap();
      replaying = true;
      try {
        for (const { update } of updates.slice(start)) {
          if (!update) continue;
          if (log.childElementCount >= TRANSCRIPT_NODES / 2) { gap(); return; }
          render(update.value);
        }
      } finally { replaying = false; }
    };

    const sameRun = (a: SessionRun, b: Pick<SessionRun, "source" | "id">) => a.id === b.id && a.source.repo === b.source.repo;

    /**
     * The live run to show or attach to: the one already followed or
     * dispatched here, else the oldest one in progress (a newer one is
     * queued behind it), else the newest. Unless pinned or `keepEnded`, a
     * dispatched run that has finished is let go and the sources are listed again.
     */
    const detect = async (pinned?: Pick<SessionRun, "source" | "id">, keepEnded = false): Promise<SessionRun | undefined> => {
      const d = dispatched;
      let runs: SessionRun[];
      try { runs = (await findSessionRuns(gh, config, pinned ?? d)).filter((r) => !finished.has(runKey(r))); }
      catch (e) { throw d && !pinned ? new Error(`Couldn't read run ${d.id}, started here: ${message(e)}`) : e; }
      if (d && (!pinned || pinned.id === d.id)) {
        const found = runs.find((r) => r.id === d.id);
        if (!pinned && (!found || !keepEnded && !LIVE_STATUSES.has(found.status))) {
          if (dispatched === d) dispatched = undefined;
          return detect();
        }
        if (found?.endpoint && item && !disposed && dispatched === d && !found.items.includes(item.ref)) {
          // The publisher names the endpoint, not its prompt. Keep the item
          // association on that same issue, as the operator, for future Attach.
          if (!d.published) await gh.send("POST", `/repos/${found.source.repo}/issues/${found.source.issue}/comments`, { body: `Context: ${item.ref}.\n\nSession: ${found.url}` });
          d.published = true;
          found.items.push(item.ref);
        }
        return found;
      }
      return pinned ? runs.find((r) => sameRun(r, pinned)) : runs.find(matches) ?? runs.findLast((r) => r.status === "in_progress") ?? runs[0];
    };

    /** Show what is live without attaching: on mount and on Check. */
    const look = async () => {
      const gen = ++generation;
      working = true; controls();
      try {
        // A run named here that has finished since polling stopped ends as polling would end it.
        const found = await detect(undefined, true);
        if (gen !== generation || disposed) return;
        if (found && !LIVE_STATUSES.has(found.status)) { await ended(gen, found); return; }
        run = found;
        if (!found) go(state === "ended" ? "ended" : "none", state === "ended" ? status.textContent ?? "" : unconfirmed ? UNNAMED_DISPATCH : "No session is running. Start one to talk to it.");
        else {
          const text = !matches(found) && found.id !== dispatched?.id ? "A session is live about another or unknown item. Attach existing session or end its run before starting another." : `A session run is ${found.status.replace("_", " ")}. ${found.stage.phase === "queued" ? "" : `${stageText(found)} `}Attach to talk to it.`;
          go(found.endpoint ? "waiting" : "starting", unconfirmed ? `${text} ${UNNAMED_DISPATCH}` : text);
        }
      } catch (e) { if (gen === generation) say(message(e)); }
      finally { if (gen === generation) { working = false; controls(); } }
    };

    const endRun = (text: string) => {
      if (run) finished.add(runKey(run));
      armed = false; tries = 0; dispatched = undefined; clearTimeout(timer);
      if (sessions) log.append(h("p", { class: "note" }, "Session ended"));
      go("ended", text);
    };

    /**
     * The agent job left the tailnet, but its run is still live (another job
     * may still be running): stop dialing, and keep the run shown, cancellable
     * and never finished, so Start can't dispatch a second run beside it.
     */
    const jobLeft = (found: SessionRun) => {
      run = found;
      armed = false; tries = 0; dispatched = undefined; clearTimeout(timer);
      go("starting", `${stageText(found)} Its run is still ${found.status.replace("_", " ")}; End run cancels it, or Check again later.`);
    };

    /** A run that finished before its session was reached: end it with its link, and say if the supervisor declined it. */
    const ended = async (gen: number, found: SessionRun) => {
      let declined = false;
      if (found.conclusion === "failure" && found.id === dispatched?.id) {
        try {
          const jobs = await runJobs(gh, `/repos/${found.source.repo}`, found.id, found.attempt);
          declined = jobs.some((job) => job.name === "health" && job.steps?.some((step) => step.name === "Fail a manual prompt the trigger declined" && step.conclusion === "failure"));
        } catch { /* The run link still shows the reason for the failure. */ }
      }
      if (gen !== generation || disposed) return;
      run = found;
      endRun(declined
        ? "The supervisor declined this chat, likely because another supervisor agent is active. Start again when that run ends."
        : "The run finished before its session could be reached. See the run for details, or Start again.");
    };

    /** starting: poll for the run and its endpoint, backing off, for at most startLimitMs. */
    const poll = async (gen: number) => {
      if (gen !== generation || disposed) return;
      let found: SessionRun | undefined;
      let read = true;
      // A failed read says nothing about the run: poll again.
      try { found = await detect(run ?? dispatched); }
      catch (e) { read = false; if (gen !== generation || disposed) return; say(`${message(e)} (retrying)`); }
      if (gen !== generation || disposed) return;
      if (found?.status === "completed") { await ended(gen, found); return; }
      if (read && run && (!found || !sameRun(found, run))) {
        endRun("The run finished before its session could be reached.");
        return;
      }
      if (read && run && found?.stage.phase === "left") { jobLeft(found); return; }
      if (found) {
        run = found;
        if (found.endpoint) { wait(gen); return; }
        say(`${stageText(found)} Not connecting yet: waiting for its session endpoint…`);
      }
      if (Date.now() > deadline || (!run && dispatched && Date.now() > dispatched.at + t.appearLimitMs)) {
        // The dispatched run's ID stays, so Check, Attach and End run still find it.
        armed = false;
        go(run ? "starting" : "none", run ? "Gave up waiting for the session endpoint; Attach to wait again." : "No session run appeared; check the workflow's runs, then Start again.");
        return;
      }
      controls();
      schedule(() => void poll(gen), delay);
      delay = Math.min(t.pollMaxMs, Math.round(delay * 1.5));
    };

    /**
     * After a dispatch GitHub didn't name: look for a published chat until
     * appearLimitMs after `at`, backing off, and offer Attach for the first
     * one found without taking it for the dispatched run.
     */
    const watch = async (gen: number, at: number) => {
      if (gen !== generation || disposed) return;
      let found: SessionRun | undefined;
      try { found = await detect(); }
      catch (e) { if (gen !== generation || disposed) return; say(`${message(e)} (retrying)`); }
      if (gen !== generation || disposed) return;
      if (found) {
        run = found;
        go(found.endpoint ? "waiting" : "starting", `A chat is published, but it may not be the one just dispatched. Attach to talk to it. ${UNNAMED_DISPATCH}`);
        return;
      }
      if (Date.now() > at + t.appearLimitMs) { go("none", UNNAMED_DISPATCH); return; }
      schedule(() => void watch(gen, at), delay);
      delay = Math.min(t.pollMaxMs, Math.round(delay * 1.5));
    };

    const startPolling = (gen: number, text: string) => {
      deadline = Date.now() + t.startLimitMs; delay = t.pollMs;
      go("starting", text);
      schedule(() => void poll(gen), delay);
    };

    const wait = (gen: number) => {
      deadline = Date.now() + t.startupLimitMs; startupDelay = t.startupRetryMs;
      go("waiting", "Connecting to the session…"); connect(gen);
    };

    /**
     * Keep the longer startup backoff until we have attached. After a drop
     * resume with the cursor; the retry window outlasts the bridge's wait
     * before releasing a silent client's slot.
     */
    const reattach = (gen: number, why: string) => {
      if (sessions) endRun(CONFIGURED_ENDED);
      else {
        const pinned = run;
        const recovering = !!sessionId;
        const giveUp = () => recovering ? tries > t.reattachTries : Date.now() >= deadline;
        const refresh = async () => {
          if (gen !== generation || disposed || !pinned) return;
          let found: SessionRun | undefined;
          try { found = await detect(pinned); }
          catch {
            // A failed read does not tell us the endpoint went away.
            found = pinned;
          }
          if (gen !== generation || disposed) return;
          if (!found || found.status === "completed" || found.attempt !== pinned.attempt) {
            endMessage(); endRun("The session run ended."); return;
          }
          if (found.stage.phase === "left") { endMessage(); jobLeft(found); return; }
          run = found;
          if (giveUp()) {
            tries = 0; armed = false;
            go(run.endpoint ? "waiting" : "starting", `Couldn't attach (${why}): check your tailnet login; another client may be attached. Attach to retry.`);
          } else if (run.endpoint) connect(gen);
          else reattach(gen, "waiting for the session endpoint");
        };
        if (recovering) {
          ++tries;
          go("waiting", `Connecting again (${why}; ${Math.min(tries, t.reattachTries)} of ${t.reattachTries})…`);
          schedule(() => void refresh(), giveUp() ? 0 : t.reattachMs);
        } else {
          go("waiting", `Not served yet (${why}); retrying…`);
          schedule(() => void refresh(), Math.max(0, Math.min(startupDelay, deadline - Date.now())));
          startupDelay = Math.min(t.startupRetryMaxMs, 2 * startupDelay);
        }
      }
    };

    const connect = (gen: number) => {
      const url = sessions && provider.value ? new URL(`/api/acp/${encodeURIComponent(provider.value)}`, doc.location.href) : undefined;
      if (url) url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const endpoint = url?.href ?? run?.endpoint;
      if (!endpoint || client || disposed) return;
      if (sessions) {
        // No replay exists: retain ended conversations, clearly separated.
        endMessage(); tools.clear();
        log.append(h("p", { class: "note" }, `Provider: ${sessions.find((s) => s.id === provider.value)?.label ?? provider.value}`));
      } else if (run && shown !== runKey(run)) { resetReplay(); shown = runKey(run); }
      refused = false; closing = undefined;
      let why = "connection failed";
      let socket: WebSocket;
      if (sessions) consumed.add(provider.value);
      try { socket = socketFactory(endpoint); }
      catch (e) { reattach(gen, message(e)); return; }
      let health: ReturnType<typeof setTimeout> | undefined;
      const opening = setTimeout(() => { why = "timed out"; self.disconnect(); }, t.openTimeoutMs);
      const self = new AcpClient(socket, render, (code) => {
        clearTimeout(opening); clearTimeout(health); clearTimeout(closeDeadline);
        if (client !== self) return;
        client = undefined;
        if (!sessions) { cursor = self.cursor ?? 0; sessionId = self.sessionId || sessionId; }
        if (busy && !sessions) {
          delivery.hidden = false;
          delivery.textContent = "Prompt delivery unknown. The agent may have received the last submitted prompt; it was not resent.";
        }
        busy = awaitingTurn = false;
        // Abandoned (End run while this connected): what it says now is said.
        if (disposed || gen !== generation) return;
        const intent = closing;
        closing = undefined;
        if (sessions) { endMessage(); endRun(CONFIGURED_ENDED); }
        else if (code === 1000) { endMessage(); endRun("The session has ended."); }
        else if (self.sessionId && !self.canResume) { endMessage(); endRun("Disconnected. The session ends when its client disconnects."); }
        else if (intent === "leave") {
          armed = false; tries = 0;
          go("waiting", self.canResume ? "Left; the session goes on. Attach to return to it."
            : "Stopped connecting. A bridge without replay may have ended the session; Check the run before attaching again.");
        }
        else if (intent === "end") {
          armed = false; tries = 0;
          go("waiting", "The bridge did not confirm the end. Attach to retry or Check the run.");
        }
        else if (sessionChanged) {
          armed = false; tries = 0;
          go("waiting", "The bridge has a different session. Your transcript and draft are kept until you choose to attach to it.");
        }
        // Not served yet, a drop, a second client turned away, or a cursor refused for one the bridge offers.
        else reattach(gen, why);
      }, sessions ? undefined : { cursor, sessionId, gap, draw: drawReplay });
      client = self;
      const fail = (reason: string) => { why = reason; self.disconnect(); };
      // Browser WebSockets don't expose the bridge's ping/pong frames.
      const heartbeat = async () => {
        if (client !== self || gen !== generation || disposed || closing === "end") return;
        try { await self.running(t.openTimeoutMs); }
        catch (e) { fail(message(e)); return; }
        if (client === self) health = setTimeout(() => void heartbeat(), t.heartbeatMs);
      };
      socket.onopen = async () => {
        clearTimeout(opening);
        if (disposed || gen !== generation || client !== self) { self.disconnect(); return; }
        why = "closed by the bridge";
        try {
          await self.attach(t.attachTimeoutMs);
          if (client !== self) return;
          dispatched = undefined;
          controls();
          if (self.canResume) {
            let statusDelay = t.statusMs;
            while (client === self && !closing) {
              const running = await self.running(t.attachTimeoutMs);
              if (client !== self || closing) return;
              // A status reply proves this connection: a later drop starts a fresh count.
              tries = 0;
              if (!running) break;
              awaitingTurn = true;
              say("Attached; waiting for the agent's turn to finish…");
              controls();
              await new Promise((r) => setTimeout(r, statusDelay));
              statusDelay = Math.min(t.statusMaxMs, statusDelay * 2);
            }
            if (client !== self || closing) return;
            awaitingTurn = false;
            endMessage();
            health = setTimeout(() => void heartbeat(), t.heartbeatMs);
          }
          // Closed meanwhile (its handler has run): a late answer attaches nothing.
          if (client !== self) return;
          if (disposed || gen !== generation) { self.disconnect(); return; }
          tries = 0;
          go("connected", sessions ? "Attached to the server's existing conversation. Leaving or disconnecting ends the session."
            : self.canResume ? "Attached." : "Attached to a bridge without replay. Disconnecting ends the session.");
          input.focus();
        } catch (e) {
          if (client !== self) return;
          if (e instanceof AcpSessionChanged) sessionChanged = true;
          fail(message(e));
        }
      };
      socket.onerror = () => fail("connection refused or not allowed");
      controls();
    };

    const begin = async (attach?: SessionRun, allowOther = false) => {
      if (working || armed || client || disposed || suspended || restored) return;
      const gen = ++generation;
      if (sessions) {
        if (!provider.value || consumed.has(provider.value)) return;
        armed = true; go("waiting", "Connecting to the session…"); connect(gen); return;
      }
      armed = true; working = true;
      go(state, "Looking for a live session run…");
      try {
        let found: SessionRun | undefined;
        try { found = await detect(attach); }
        catch (e) {
          // The run started here may still become a chat: start another only if the operator says so.
          const d = dispatched;
          if (attach || !d || gen !== generation || disposed || !confirm(`${message(e)}. It may still start a chat. Start another session anyway?`)) throw e;
          if (dispatched === d) dispatched = undefined;
          found = await detect();
        }
        if (gen !== generation || disposed) return;
        if (attach && (!found || found.status === "completed")) {
          endRun("The session run ended. Check for another live run.");
          return;
        }
        if (found?.stage.phase === "left") { jobLeft(found); return; }
        run = found;
        if (found && !allowOther && !matches(found) && found.id !== dispatched?.id) {
          armed = false;
          go(found.endpoint ? "waiting" : "starting", "A session is already live. Attach existing session or end its run first.");
          return;
        }
        if (found && sessionChanged && runKey(found) === shown) {
          if (!confirm("Attach to the different session and clear the previous transcript? Your draft will be kept.")) {
            armed = false;
            go("waiting", "The previous transcript and draft are kept.");
            return;
          }
          resetReplay();
        }
        if (found?.endpoint) wait(gen);
        else if (found) startPolling(gen, `${stageText(found)} Not connecting yet: waiting for its session endpoint…`);
        else {
          // The unconfirmed dispatch may yet publish its chat; only a person
          // who checked its runs should start another beside it.
          if (unconfirmed && !confirm("The last dispatch may still start a chat that isn't listed yet. Start another session anyway?")) {
            armed = false;
            go("none", "Not started. Check for a published chat, or open the workflow's runs before trying again.");
            return;
          }
          unconfirmed = undefined;
          const src = source();
          const at = Date.now();
          const id = await dispatchSession(gh, src, item);
          if (gen !== generation || disposed) return;
          if (id === undefined) {
            // Older APIs return 204 without a run ID, and a lost answer has
            // none either. Don't guess from other dispatches: offer any chat
            // published meanwhile for the operator to attach.
            armed = false;
            unconfirmed = { source: src, at };
            delay = t.pollMs;
            go("none", `GitHub didn't return a run ID for the dispatch. ${UNNAMED_DISPATCH} Looking for a published chat…`);
            schedule(() => void watch(gen, at), delay);
            return;
          }
          dispatched = { at, source: src, id };
          startPolling(gen, `Dispatched ${src.workflow} on ${src.repo}; waiting for the run to start…`);
        }
      } catch (e) {
        if (gen !== generation || disposed) return;
        armed = false;
        say(message(e));
      } finally {
        if (gen === generation) { working = false; controls(); }
      }
    };
    start.onclick = () => void begin(state === "starting" || state === "waiting" ? run : undefined);
    provider.onchange = () => {
      if (input.value && provider.value !== selectedProvider) {
        provider.value = selectedProvider;
        say("Clear or copy the unsent draft before changing providers.");
        controls(); return;
      }
      selectedProvider = provider.value;
      controls();
      if (client || armed || !provider.value) return;
      if (consumed.has(provider.value)) go("ended", CONFIGURED_ENDED);
      else start.click();
    };
    check.onclick = () => void look();
    existing.onclick = () => {
      if (!run || working || armed || client) return;
      const ref = run.items[0] ?? item?.ref;
      if (ref !== item?.ref) {
        // Another item's run: the card's ask, and answering it, stay with the card.
        item = ref ? { ref, title: "" } : undefined;
        answering = undefined; showContext();
      }
      title.textContent = run.title || `Run ${run.id}`;
      // Explicitly attaching an unknown-context run must not dispatch another.
      if (ref) run.items = [...run.items, ref];
      void begin(run, true);
    };
    end.onclick = async () => {
      if (!run || working || closing === "end" || !confirm("End this live session run?")) return;
      if (client?.sessionId) {
        const ending = client;
        closing = "end";
        say("Ending the session…"); controls();
        closeDeadline = setTimeout(() => ending.disconnect(), t.openTimeoutMs);
        ending.socket.close(1000);
        return;
      }
      ++generation; clearTimeout(timer); armed = false; tries = 0;
      client?.disconnect();
      working = true; controls();
      try {
        await gh.send("POST", `/repos/${run.source.repo}/actions/runs/${run.id}/cancel`);
        dispatched = undefined;
        say("Cancellation requested. Check again once the run ends.");
      }
      catch (e) { say(message(e)); }
      finally { working = false; controls(); }
    };
    close.onclick = () => { setFull(false); slot.hidden = true; };
    // Only a replay-capable bridge keeps the session alive after a drop. One
    // without replay may already hold its only client slot for this socket
    // before session/new answers, so leaving warns until replay is confirmed.
    disconnect.onclick = () => {
      if (closing === "end") return;
      if (client) {
        if ((sessions || client.sessionId) && !client.canResume ? !confirm("Disconnect and end this session?")
          : !client.canResume && !confirm("Leave before the bridge confirms replay? A bridge without replay ends the session when its client leaves.")) return;
        dispatched = undefined;
        closing = "leave"; client.disconnect();
      }
      else if (!sessions && armed && state === "waiting") {
        ++generation; clearTimeout(timer); armed = false; tries = 0; dispatched = undefined;
        go("waiting", "Stopped connecting. Attach to retry.");
      }
      else if (!sessions && !armed && !run && dispatched) {
        // Only this tab lets go: the run isn't cancelled, and nothing is
        // dispatched. It may yet become a chat, so Start still asks first.
        const { id, source: src, at } = dispatched;
        ++generation; clearTimeout(timer); dispatched = undefined;
        unconfirmed = { source: src, at };
        go("none", `Stopped following run ${id}; it was not cancelled. Check looks for a published chat.`);
      }
    };
    answer.onclick = async () => {
      const a = answering;
      const text = input.value;
      if (!a || answerBusy || answered || !text.trim()
        || !confirm(`Post this as your answer on ${a.target}${a.release ? ", then remove only its needs-human hold" : ""}? It is not sent to the agent.`)) return;
      answerBusy = true; controls();
      answerStatus.textContent = "Sending your answer…";
      try {
        const url = await a.send(text);
        answered = true;
        answerStatus.dataset.sent = "";
        answerStatus.replaceChildren("Answered: ", h("a", { href: url, target: "_blank", rel: "noopener" }, url));
        if (input.value === text) input.value = "";
      } catch (e) {
        // A write that may have gone out is not offered again; one refused before sending is.
        if (e instanceof MaybeSentError) answered = true;
        answerStatus.textContent = e instanceof MaybeSentError ? `Not sent, or uncertain: ${message(e)}` : `Not sent: ${message(e)}`;
      }
      answerBusy = false; controls();
    };
    cancel.onclick = () => { try { client?.cancel(); refused = false; say("Cancel sent"); } catch (e) { say(message(e)); } controls(); };
    input.addEventListener("input", () => {
      delivery.hidden = true;
      if (restored && !input.value.trim()) { restored = false; controls(); }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      const c = client;
      if (disposed || suspended || state !== "connected" || !c?.sessionId || busy || closing === "end" || !input.value.trim()) return;
      endMessage();
      busy = true; controls();
      const prompt = input.value;
      delivery.hidden = true;
      say("Turn running…");
      try {
        await c.request("session/prompt", { sessionId: c.sessionId, prompt: [{ type: "text", text: prompt }] }, 6 * 3600_000);
        if (client !== c) return;
        if (input.value === prompt) input.value = "";
        refused = false;
        say("Turn finished");
      } catch (e) {
        if (client !== c) return;
        if (e instanceof AcpTimeoutError) { c.disconnect(); return; }
        refused = true; say(`Prompt refused: ${message(e)}. A turn may still be running; Cancel turn stops it.`);
      }
      endMessage();
      busy = false; controls();
    };

    // Full screen: an overlay over the page; Esc leaves it. While it is
    // full screen, no key reaches the page's own shortcuts (which would act
    // on the hidden page); typing and buttons keep their default actions.
    // The pane has no key handlers of its own. Otherwise keys are left alone.
    const onKey = (ev: KeyboardEvent) => {
      if (slot.hidden || (!pane.classList.contains("chat-full") && !pane.contains(ev.target as Node))) return;
      ev.stopPropagation();
      if (ev.key !== "Escape" || ev.isComposing) return;
      ev.preventDefault();
      if (pane.classList.contains("chat-full")) setFull(false);
      else slot.hidden = true;
    };
    const setFull = (on: boolean) => {
      pane.classList.toggle("chat-full", on);
      full.setAttribute("aria-pressed", String(on));
      full.textContent = on ? "Exit full screen" : "Full screen";
      controls();
    };
    full.onclick = () => setFull(!pane.classList.contains("chat-full"));
    // Replay cannot recover an unsent draft, even when the session survives.
    const onUnload = (ev: BeforeUnloadEvent) => {
      if (input.value.trim() || (client && !client.canResume)) { ev.preventDefault(); ev.returnValue = ""; }
    };
    doc.defaultView?.addEventListener("beforeunload", onUnload);
    // A socket not yet known to resume may already hold a legacy bridge's only slot.
    isAttached = () => !!client?.sessionId || !sessions && !!client && !client.canResume || tries > 0;
    let hiddenBefore = slot.hidden;
    setSuspended = (on) => {
      if (on) { setFull(false); hiddenBefore = slot.hidden; slot.hidden = true; }
      else slot.hidden = hiddenBefore;
      controls();
    };
    cleanup = () => {
      generation++;
      clearTimeout(timer);
      doc.removeEventListener("keydown", onKey, true);
      doc.removeEventListener(ITEM_CHAT_EVENT, onItem);
      doc.defaultView?.removeEventListener("beforeunload", onUnload);
      client?.disconnect();
      slot.replaceChildren(); slot.hidden = true;
    };

    pane.append(
      h("div", { class: "chat-head" }, title, badge, close),
      h("div", { class: "chat-bar" }, provider, sourceSelect, start, check, full, disconnect, existing, end),
      h("p", { class: "note" }, sessions ? "Uses the configured service bridge, never your GitHub token. No automatic reconnect or transcript replay." : "This chat is public. Do not share anything that cannot be published. Ending the conversation doesn't cancel what the supervisor has already been asked to do, which may still be applied afterwards. Uses your tailnet login, never your GitHub token. Leave keeps a replay-capable session alive; Disconnect or End session ends the session."),
      status, runLink, context, body,
    );
    /** The item, what its card asks (as read now, for an answer) and its public links. */
    function showContext() {
      const links = item ? itemLinks(item) : [];
      context.replaceChildren(
        ...(item ? [h("p", {}, item.ref, item.ask ? ` · ${item.ask}` : "")] : []),
        ...(answering ? [h("p", { class: "chat-ask" }, answering.ask)] : []),
        ...(links.length ? [h("p", {}, ...links.flatMap((u, i) => [i ? " " : "", h("a", { href: u, target: "_blank", rel: "noopener" }, u)]))] : []));
    }
    /** Read the card's ask for this drawer: what an answer is checked against. */
    const readAnswer = async (about: ChatItem) => {
      answering = undefined; answered = false; answerStatus.replaceChildren(); delete answerStatus.dataset.sent;
      if (!about.answer) return;
      answerStatus.textContent = "Reading its ask…";
      try {
        const read = await about.answer();
        if (item !== about || disposed) return;
        answering = read; answerStatus.textContent = "";
      } catch (e) { if (item === about) answerStatus.textContent = `Can't answer from here: ${message(e)}`; }
      showContext(); controls();
    };
    open = (next) => {
      if (disposed || suspended || (next && !publicItemRef(next.ref))) return;
      slot.hidden = false;
      const ref = next && publicItemRef(next.ref);
      const fresh = !seen || item?.ref !== ref;
      const about = next ? "another item" : "nothing in particular";
      if (fresh && (armed || client || dispatched)) {
        say(`Leave or end the current session before chatting about ${about}. Your draft is kept.`);
      } else if (fresh && input.value.trim()) {
        controls();
        say(`Copy or clear your unsent draft before chatting about ${about}.`);
      } else {
        // The same card again shows its context as drawn now, and reads its ask
        // again unless an answer went out or is going.
        const reread = fresh || (!answered && !answerBusy);
        seen = true;
        item = next && { ...next, ref: ref! };
        title.textContent = next?.title ?? "Chat";
        if (reread && item) void readAnswer(item);
        else if (reread) { answering = undefined; answerStatus.replaceChildren(); }
        showContext();
        if (fresh) { run = undefined; if (!sessions) void look(); }
      }
      start.focus();
    };
    const onItem = (event: Event) => open((event as CustomEvent<ChatItem | undefined>).detail ?? undefined);
    if (!sessions) doc.addEventListener(ITEM_CHAT_EVENT, onItem);
    doc.addEventListener("keydown", onKey, true);
    slot.replaceChildren(pane); slot.hidden = !draft?.trim(); controls();
    if (!slot.hidden) {
      title.textContent = "Chat";
      say("Draft kept after signing in. Copy or clear it before opening another conversation.");
    }
  } };
}
