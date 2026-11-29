// The item chat drawer: start (or find) a session run of a
// configured workflow, wait for its bridge, and talk to it over ACP.
//
// A session run serves one ACP client at a time over a WebSocket in the
// tailnet (agentic-job specs/session.md). Only a normal close (1000), End
// session here, ends it; any other drop, Leave or closing the tab included,
// leaves it waiting for the client, which comes back with the cursor of the
// last notification it saw and gets the rest replayed. The pane only connects
// after the operator asks it to here (Start or Attach), never on page load,
// and it never dispatches a run while one is already live: it attaches to it.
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

/** How many of a workflow's newest runs are looked at for a live one. */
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
const SILENT_POLLS = 30;

export interface LiveRun {
  source: ChatSource;
  id: number;
  attempt: number;
  status: string;
  title: string;
  /** The run's page on github.com. */
  url: string;
  endpoint?: string;
  /** Where the run is, from its jobs' steps, for the status line. */
  stage: RunStage;
  items: string[];
  createdAt?: string;
  actor?: string;
}

const runKey = (r: LiveRun) => `${r.source.repo}/${r.id}/${r.attempt}`;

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
  statusMs: number;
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
  reattachMs: 2_000, reattachTries: 30, statusMs: 1_000, heartbeatMs: 20_000,
};

/**
 * The endpoint a run's agent job serves, by its deterministic tailnet name.
 * Used only until the publisher's comment names one.
 */
export function derivedEndpoint(id: number, attempt: number, domain: string): string | undefined {
  return chatEndpoint(`wss://agentic-job-${id}-${attempt}.${domain}/`, domain);
}

type IssueComment = { body: string; user: { login: string } | null; created_at?: string; updated_at?: string };

/**
 * The newest endpoint publication for this attempt, not a previous attempt's
 * status comment. Older publishers link to the run, not the attempt, and may
 * edit their comment in place: on a rerun such a comment counts once created
 * or edited since the attempt started. A derived name counts only when both
 * its run and attempt are this one's, whatever order the comment lists
 * endpoints in; another attempt's, which an edit may leave in place, is
 * ignored. A custom host counts only when the comment names no other run's
 * endpoint and no other candidate. A newest publication that is ambiguous
 * names nothing rather than letting an older one count.
 */
function publishedEndpoint(comments: readonly IssueComment[], source: ChatSource, id: number, runUrl: string, domain: string, attempt: number, started: number): string | undefined {
  const attemptPrefix = `${runUrl}/attempts/`;
  const since = (at?: string) => Date.parse(at ?? "") >= started;
  const derivedName = /^agentic-job-(\d+)-(\d+)\./;
  const named = (endpoint: string) => derivedName.exec(new URL(endpoint).hostname);
  for (const comment of comments.slice(-100).reverse()) {
    if (comment.user?.login !== source.publisher || typeof comment.body !== "string" || comment.body.length > MAX_COMMENT) continue;
    const urls: string[] = comment.body.match(/(?:https|wss):\/\/[^\s<>\x60)\]]+/g) ?? [];
    const attempts = urls.filter((u) => u.startsWith(attemptPrefix));
    if (attempts.length ? !attempts.includes(`${attemptPrefix}${attempt}`) : !urls.includes(runUrl)) continue;
    const endpoints = [...new Set(urls.map((u) => chatEndpoint(u, domain)).filter((e): e is string => !!e))];
    const owned = endpoints.filter((e) => named(e)?.[1] === String(id) && named(e)?.[2] === String(attempt));
    const custom = endpoints.filter((e) => !named(e));
    if (!owned.length && !custom.length) continue;
    if (!attempts.length && attempt > 1 && !since(comment.created_at) && !since(comment.updated_at)) continue;
    const otherRun = endpoints.some((e) => { const m = named(e); return m !== null && m[1] !== String(id); });
    return owned.length === 1 ? owned[0] : !owned.length && custom.length === 1 && !otherRun ? custom[0] : undefined;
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

/**
 * Where an in-progress run's agent job is: on the tailnet (working) once the
 * step has succeeded and until the job finishes, joining before then, left
 * if it failed or after, and preparing when no job lists the step, as
 * before its job starts or if the step is renamed.
 */
async function runStage(gh: GitHub, base: string, id: number, attempt?: number): Promise<RunStage> {
  const res = await gh.get<{ jobs?: { status: string; steps?: RawStep[] }[] }>(`${base}/actions/runs/${id}${attempt === undefined ? "" : `/attempts/${attempt}`}/jobs?per_page=100`);
  const jobs = (res.data.jobs ?? []).filter((j) => j.steps?.some((s) => s.name === TAILNET_STEP));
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
export function stageText(run: Pick<LiveRun, "stage" | "status">): string {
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
 * The live runs of each source's workflow, newest first, each with its
 * endpoint once its name resolves: after the agent job joined the tailnet,
 * the one the publisher's comment gives, else the one the job's name
 * implies. When the run's jobs don't say, only a published endpoint counts.
 */
export async function findLiveRuns(gh: GitHub, config: ChatConfig, pinned?: LiveRun, probe?: "status" | "retry"): Promise<LiveRun[]> {
  type ListedRun = { id: number; run_attempt?: number; status: string; display_title: string; created_at?: string; run_started_at?: string; actor?: { login: string } };
  const live: LiveRun[] = [];
  for (const source of pinned ? [pinned.source] : config.sources) {
    const base = `/repos/${source.repo}`;
    const runs = pinned ? [(await gh.get<ListedRun>(`${base}/actions/runs/${pinned.id}`)).data]
      : (await gh.get<{ workflow_runs: ListedRun[] }>(`${base}/actions/workflows/${source.workflow}/runs?per_page=${RUNS_PER_PAGE}&exclude_pull_requests=true`)).data.workflow_runs;
    const found = runs.slice(0, RUNS_PER_PAGE).filter((r) => Number.isSafeInteger(r.id) && LIVE_STATUSES.has(r.status) && (!pinned || r.id === pinned.id));
    if (!found.length) continue;
    let comments: IssueComment[] | undefined;
    for (const run of found) {
      const url = `https://github.com/${source.repo}/actions/runs/${run.id}`;
      const attempt = Number.isSafeInteger(run.run_attempt) && run.run_attempt! > 0 ? run.run_attempt! : 1;
      if (probe && attempt !== pinned?.attempt) return [];
      const listed = await runStage(gh, base, run.id, pinned || attempt > 1 ? attempt : undefined);
      // A run held as waiting or pending may still have its agent job up.
      const stage: RunStage = listed.phase === "preparing" && run.status !== "in_progress" ? { phase: "queued" } : listed;
      if (pinned && (probe === "status" || stage.phase === "left")) return [{ ...pinned, status: run.status, stage, attempt }];
      if (!comments) {
        const issue = await gh.get<{ comments: number }>(`${base}/issues/${source.issue}`);
        const page = Math.max(1, Math.ceil(issue.data.comments / 100));
        comments = (await gh.get<IssueComment[]>(`${base}/issues/${source.issue}/comments?per_page=100&page=${page}`)).data.slice(-100);
      }
      const started = Date.parse(run.run_started_at ?? "");
      const attemptStart = started > Date.parse(run.created_at ?? "") ? started : NaN;
      const named = publishedEndpoint(comments, source, run.id, url, config.tailnetDomain, attempt, attemptStart);
      const items = [...new Set(comments.filter((c) => (c.user?.login === source.publisher || c.user?.login === OPERATOR) && typeof c.body === "string" && c.body.length <= MAX_COMMENT && c.body.match(/https:\/\/[^\s<>\x60)\]]+/g)?.some((u) => u === url || u === `${url}/attempts/${attempt}`))
        .flatMap((c) => [
          ...(c.body.match(/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+#[1-9]\d{0,9}(?!\d)/g) ?? []).map(publicItemRef),
          ...(c.body.match(/https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d{0,9}(?!\d)/g) ?? []).map((u) => chatItem(u, "")?.ref),
        ]).filter((r): r is string => !!r))];
      const endpoint = stage.phase === "working" ? named ?? derivedEndpoint(run.id, attempt, config.tailnetDomain)
        : stage.phase === "preparing" || stage.phase === "queued" ? named : undefined;
      live.push({ source, id: run.id, attempt, status: run.status, title: String(run.display_title ?? ""), url, stage, items, ...(run.created_at ? { createdAt: run.created_at } : {}), ...(run.actor ? { actor: run.actor.login } : {}), ...(endpoint ? { endpoint } : {}) });
    }
  }
  return live;
}

/**
 * Dispatch a source's workflow. GitHub answers 204, or 200 with the new
 * run's id when it chooses to say; the id is returned when given.
 */
export async function dispatchSession(gh: GitHub, source: ChatSource, item: ChatItem | undefined): Promise<number | undefined> {
  const path = `/repos/${source.repo}/actions/workflows/${source.workflow}/dispatches`;
  const ref = source.ref ?? DEFAULT_REF;
  const inputs = sessionInputs(item);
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
    throw e;
  }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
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
  constructor(socket: WebSocket, update: (value: any) => void, closed: (code?: number) => void, replay?: Replay, gap = replay?.gap) {
    this.socket = socket; this.cursor = replay?.cursor;
    this.#onClose = closed; this.#resume = replay;
    socket.onmessage = (event) => {
      if (this.#closed) return;
      const skip = () => { if (this.#newRequest !== undefined && replay) this.#skipReplay(); else gap?.(); };
      const data = event.data;
      if (typeof data !== "string" || data.length > FRAME_CHARS) { skip(); return; }
      let m;
      try { m = JSON.parse(data); } catch { skip(); return; }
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
            const size = data.length;
            if (size > REPLAY_CHARS) this.#skipReplay();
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
              if (m.id === this.#newRequest && replay && m.error.code === -32602 && isCursor(since)) {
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

  #skipReplay() { this.#clearReplay(); this.#replayGap = true; }

  #finishAttach(session: any) {
    const id = session?.sessionId;
    if (typeof id !== "string" || !id) throw new Error("Missing ACP session id");
    const replay = this.#resume;
    if (replay) {
      if (replay.sessionId && replay.sessionId !== id) throw new AcpSessionChanged("The ACP session changed");
      const latest = session._meta?.botHarness?.cursor;
      // Old bridges ignore `since` and return only the session ID. Do not
      // downgrade a resumed session or accept an invalid advertised cursor.
      if (latest === undefined && !replay.sessionId && !replay.cursor && !this.#replay.length) {
        if (this.#replayGap) replay.gap();
        this.cursor = undefined;
      }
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
      this.#pending.set(id, { resolve, reject, timer });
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
const CONFIGURED_ENDED = "Session ended. A new conversation needs the session server restarted.";
const OTHER_SESSION = "Another session is live. Attach existing session or end its run.";
const RUN_ENDED = "The session has ended.";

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
    const send = h("button", { type: "submit", class: "primary" }, "Send");
    const cancel = h("button", { type: "button" }, "Cancel turn");
    // Answering is the only write here, and never a prompt: it posts on the item, not to the agent.
    const answer = h("button", { type: "button" }, "Answer on GitHub");
    const answerStatus = h("p", { class: "status", role: "status" });
    const context = h("div", { class: "chat-context" });
    const form = h("form", { class: "chat-form" }, input, h("div", { class: "chat-bar" }, send, cancel, answer), answerStatus);
    const body = h("div", { class: "chat-body" }, log, form);

    let state: ChatState = "none";
    /** The operator asked this tab to attach (Start or Attach); only then does it connect. */
    let armed = false;
    let run: LiveRun | undefined;
    /** Set while the run we wait for is one we dispatched: when, and its id once known. */
    let dispatched: { at: number; source: ChatSource; id?: number; published?: boolean } | undefined;
    /** Runs whose session this tab ended or saw end: never attach to them again. */
    const finished = new Set<string>();
    /** Replay state belongs to a single run attempt and ACP session. */
    let shown = "", sessionId = "", cursor = 0, silent = 0;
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
    let busy = false, promptId = 0, missed = 0;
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
    const matches = (r: LiveRun) => item ? r.items.includes(item.ref) : !r.items.length;
    const source =() => config.sources[Number(sourceSelect.value)] ?? config.sources[0]!;
    const schedule = (fn: () => void, ms: number) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
    const say = (text: string) => { status.textContent = text; };

    const controls = () => {
      const other = !!run && !matches(run) && run.id !== dispatched?.id;
      pane.dataset.state = state;
      badge.dataset.state = state;
      badge.textContent = state === "none" || armed || state === "connected" || state === "ended" ? STATE_TEXT[state] : `${STATE_TEXT[state]} · not attached`;
      const attachable = !armed && !client && run !== undefined && (state === "starting" || state === "waiting");
      start.textContent = attachable ? (sessionChanged && run && runKey(run) === shown ? "Attach new session" : "Attach")
        : state === "ended" ? "Start again" : "Start session";
      const left = run?.stage.phase === "left";
      start.disabled = working || armed || !!client || other || restored || left;
      existing.hidden = !other || armed || !!client || left;
      // Attached, End closes normally, which ends the session; otherwise it cancels the run.
      end.textContent = client?.sessionId ? "End session" : "End run";
      end.hidden = !run || state === "ended" && !left;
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
      disconnect.hidden = sessions ? state !== "connected" : working || !armed || state !== "waiting" && state !== "connected";
      disconnect.disabled = closing === "end";
      send.disabled = state !== "connected" || busy || closing === "end";
      cancel.disabled = !client?.sessionId || !(busy || refused || awaitingTurn) || closing === "end";
      // A draft kept past its session stays editable, so it can be cleared.
      input.disabled = state !== "connected" && !input.value && !answering;
      answer.hidden = !item?.answer;
      answer.disabled = !answering || answerBusy || answered;
      if (run) { runLink.href = run.url; runLink.textContent = `Run ${run.id}${run.title ? `: ${run.title}` : ""}`; runLink.hidden = false; }
      else runLink.hidden = true;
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

    const resetReplay = () => { clearLog(); sessionId = ""; cursor = silent = 0; sessionChanged = false; };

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

    /**
     * The live run to show or attach to: the one already followed or
     * dispatched here, else the oldest one in progress (a newer one is
     * queued behind it), else the newest.
     */
    const detect = async (pinned?: LiveRun): Promise<LiveRun | undefined> => {
      const runs = (await findLiveRuns(gh, config, pinned)).filter((r) => !finished.has(runKey(r)));
      if (dispatched) {
        const d = dispatched;
        // Older APIs return only 204, naming no run. A new run by the operator
        // may then be another tab's dispatch, so it is only offered, never
        // pinned or associated: poll hands the choice to Attach existing session.
        if (d.id === undefined) {
          return runs.find((r) => r.source.repo === d.source.repo && r.source.workflow === d.source.workflow
            && r.actor === OPERATOR && Date.parse(r.createdAt ?? "") >= Math.floor(d.at / 1000) * 1000);
        }
        const found = runs.find((r) => r.id === d.id);
        if (found && !run) run = found;
        if (found && item && !disposed && dispatched === d && !found.items.includes(item.ref)) {
          // session.yml publishes the endpoint, not its prompt. Keep the item
          // association on that same issue, as the operator, for future Attach.
          if (!d.published) await gh.send("POST", `/repos/${found.source.repo}/issues/${found.source.issue}/comments`, { body: `Context: ${item.ref}.\n\nSession: ${found.url}` });
          d.published = true;
          found.items.push(item.ref);
        }
        return found;
      }
      return (pinned ? undefined : runs.find(matches) ?? runs.findLast((r) => r.status === "in_progress")) ?? runs[0];
    };

    /** Show what is live without attaching: on mount and on Check. */
    const look = async () => {
      const gen = ++generation;
      working = true; controls();
      try {
        const found = await detect();
        if (gen !== generation || disposed) return;
        run = found;
        if (!found) go(state === "ended" ? "ended" : "none", state === "ended" ? RUN_ENDED : "No session is running.");
        else if (found.stage.phase === "left") jobLeft(found);
        else go(found.endpoint ? "waiting" : "starting", matches(found) ? `${stageText(found)} Attach to talk to it.` : OTHER_SESSION);
      } catch (e) { if (gen === generation) say(message(e)); }
      finally { if (gen === generation) { working = false; controls(); } }
    };

    const stop = (text: string) => {
      armed = false; tries = 0; dispatched = undefined; clearTimeout(timer);
      go("ended", text);
    };

    const endRun = (text: string) => {
      if (run) finished.add(runKey(run));
      if (sessions) log.append(h("p", { class: "note" }, "Session ended"));
      stop(text);
    };

    /** The session ended, but other jobs may still be running. Keep End run available. */
    const jobLeft = (found: LiveRun) => {
      run = found;
      stop(`The agent job ended; the run is still ${found.status.replace("_", " ")}.`);
    };

    // A failed read is not evidence the run ended.
    const refresh = async (pinned: LiveRun, probe: "status" | "retry") => {
      try { return (await findLiveRuns(gh, config, pinned, probe))[0]; }
      catch { return pinned; }
    };

    const ended = (pinned: LiveRun, found?: LiveRun) => {
      if (found && found.attempt === pinned.attempt && found.stage.phase !== "left") return false;
      const old = client;
      client = undefined;
      old?.disconnect();
      awaitingTurn = false;
      endMessage();
      if (found?.attempt === pinned.attempt) jobLeft(found);
      else endRun(RUN_ENDED);
      return true;
    };

    /** starting: poll for the run and its endpoint, backing off, for at most startLimitMs. */
    const poll = async (gen: number) => {
      if (gen !== generation || disposed) return;
      let found: LiveRun | undefined;
      let read = true;
      // A failed read says nothing about the run: poll again.
      try { found = await detect(run); }
      catch (e) { read = false; if (gen !== generation || disposed) return; say(`${message(e)} (retrying)`); }
      if (gen !== generation || disposed) return;
      if (read && run && !found) {
        endRun("The run finished before its session could be reached.");
        return;
      }
      if (read && run && found?.stage.phase === "left") { jobLeft(found); return; }
      if (found && dispatched && dispatched.id === undefined) {
        armed = false; dispatched = undefined; run = found;
        go(found.endpoint ? "waiting" : "starting", "GitHub didn't say which run it started. Attach existing session if the linked run is yours; otherwise Check again.");
        return;
      }
      if (found) {
        run = found;
        if (found.endpoint) { wait(gen); return; }
        say(`${stageText(found)} Not connecting yet: waiting for its session endpoint…`);
      }
      if (Date.now() > deadline || (!run && dispatched && Date.now() > dispatched.at + t.appearLimitMs)) {
        armed = false; dispatched = undefined;
        go(run ? "starting" : "none", run ? "Gave up waiting for the session endpoint; Attach to wait again." : "No session run appeared; check the workflow's runs, then Start again.");
        return;
      }
      controls();
      schedule(() => void poll(gen), delay);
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
        const retry = async () => {
          if (gen !== generation || disposed || !pinned) return;
          const found = await refresh(pinned, "retry");
          if (gen !== generation || disposed || ended(pinned, found)) return;
          run = found!;
          if (giveUp()) {
            tries = 0; armed = false;
            go(run.endpoint ? "waiting" : "starting", `Couldn't attach (${why}). Check your tailnet login, then Attach to retry.`);
          } else if (run.endpoint) connect(gen);
          else reattach(gen, "waiting for the session endpoint");
        };
        if (recovering) {
          ++tries;
          go("waiting", `Connecting again (${why}; ${Math.min(tries, t.reattachTries)} of ${t.reattachTries})…`);
          schedule(() => void retry(), giveUp() ? 0 : t.reattachMs);
        } else {
          go("waiting", `Not served yet (${why}); retrying…`);
          schedule(() => void retry(), Math.max(0, Math.min(startupDelay, deadline - Date.now())));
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
        if (busy) {
          if (log.childElementCount > TRANSCRIPT_NODES) log.querySelector(".chat-interrupted")?.remove();
          log.append(h("p", { class: "note chat-interrupted" }, "Prompt delivery unknown. Not resent."));
        }
        busy = awaitingTurn = false;
        // Abandoned (End run while this connected): what it says now is said.
        if (disposed || gen !== generation) return;
        const intent = closing;
        closing = undefined;
        if (sessions) { endMessage(); endRun(CONFIGURED_ENDED); }
        else if (code === 1000) { endMessage(); endRun(RUN_ENDED); }
        else if (self.sessionId && !self.canResume) { endMessage(); endRun("Disconnected. The session ends when its client disconnects."); }
        else if (intent === "leave") {
          armed = false; tries = 0;
          go("waiting", self.canResume ? "Left; the session goes on. Attach to return to it."
            : "The bridge may have ended the session. Check the run before attaching again.");
        }
        else if (intent === "end") {
          armed = false; tries = 0;
          go("waiting", "The bridge did not confirm the end. Attach or Check.");
        }
        else if (sessionChanged) {
          armed = false; tries = 0;
          go("waiting", "The bridge has a different session. Your transcript and draft are kept.");
        }
        // Not served yet, a drop, a second client turned away, or a cursor refused for one the bridge offers.
        else reattach(gen, why);
      }, sessions ? undefined : { cursor, sessionId, gap, draw: drawReplay }, () => {
        // Card complete proposals already received; a partial one can't join across the gap.
        endMessage();
        gap();
        const id = promptId;
        if (!busy || missed === id) return;
        missed = id;
        if (!self.canResume) {
          clearTimeout(health);
          health = setTimeout(() => { if (busy && promptId === id) self.disconnect(); }, t.openTimeoutMs);
        }
      });
      client = self;
      const fail = (reason: string) => { why = reason; self.disconnect(); };
      // Browser WebSockets don't expose the bridge's ping/pong frames.
      const heartbeat = async () => {
        if (client !== self || gen !== generation || disposed || closing === "end") return;
        // An unreadable frame may have been the reply. Don't drop an active turn for it.
        const id = promptId;
        try {
          if (!await self.running(t.openTimeoutMs) && busy && promptId === id && missed === id) { fail("prompt reply missing"); return; }
        }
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
            let last: number | undefined = cursor;
            const pinned = run!;
            let probing = false;
            while (client === self && !closing) {
              // A slow GitHub read must not hold back the bridge's own status.
              if (awaitingTurn && !probing) {
                probing = true;
                void refresh(pinned, "status").then((found) => {
                  probing = false;
                  if (client === self && !closing && awaitingTurn) ended(pinned, found);
                });
              }
              const running = await self.running(t.attachTimeoutMs);
              if (client !== self || closing) return;
              // A status reply proves this connection: a later drop starts a fresh count.
              tries = 0;
              if (!running) { silent = 0; break; }
              silent = last === self.cursor ? silent + 1 : 0;
              last = self.cursor;
              if (silent >= SILENT_POLLS) {
                closing = "leave";
                self.disconnect();
                say("No turn updates. Attach to check again.");
                return;
              }
              awaitingTurn = true;
              say("Attached; waiting for the agent's turn to finish…");
              controls();
              await new Promise((r) => setTimeout(r, t.statusMs));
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
          go("connected", sessions ? "Attached to the existing conversation. Disconnecting ends it."
            : self.canResume ? "Attached." : "Attached without replay. Disconnecting ends the session.");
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

    const begin = async (attach?: LiveRun, allowOther = false) => {
      if (working || armed || client || disposed || suspended || restored) return;
      silent = 0;
      const gen = ++generation;
      if (sessions) {
        if (!provider.value || consumed.has(provider.value)) return;
        armed = true; go("waiting", "Connecting to the session…"); connect(gen); return;
      }
      armed = true; working = true;
      go(state, "Looking for a live session run…");
      try {
        const found = await detect(attach);
        if (gen !== generation || disposed) return;
        if (attach && !found) {
          endRun(RUN_ENDED);
          return;
        }
        if (found?.stage.phase === "left") { jobLeft(found); return; }
        run = found;
        if (found && !allowOther && !matches(found) && found.id !== dispatched?.id) {
          armed = false;
          go(found.endpoint ? "waiting" : "starting", OTHER_SESSION);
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
          const src = source();
          const at = Date.now();
          const id = await dispatchSession(gh, src, item);
          if (gen !== generation || disposed) return;
          dispatched = { at, source: src, ...(id !== undefined ? { id } : {}) };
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
          : !client.canResume && !confirm("Leave before the bridge confirms replay? Leaving a bridge without replay ends the session.")) return;
        dispatched = undefined;
        closing = "leave"; client.disconnect();
      }
      else if (!sessions && armed && state === "waiting") {
        ++generation; clearTimeout(timer); armed = false; tries = 0; dispatched = undefined;
        go("waiting", "Stopped connecting. Attach to retry.");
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
      if (restored && !input.value.trim()) { restored = false; controls(); }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      const c = client;
      if (disposed || suspended || state !== "connected" || !c?.sessionId || busy || closing === "end" || !input.value.trim()) return;
      endMessage();
      ++promptId; busy = true; controls();
      const prompt = input.value;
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
      h("p", { class: "note" }, sessions ? "Uses the configured service bridge, never your GitHub token. No automatic reconnect or transcript replay." : "Uses your tailnet login, never your GitHub token. Leave keeps a replay-capable session alive; Disconnect or End session ends the session."),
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
