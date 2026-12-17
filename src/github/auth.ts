// Where the access token comes from, while the app is hosted on GitHub
// Pages (see "Hosting v0" in docs/design.md): you paste a personal access
// token. It stays in this browser, in sessionStorage (gone with the tab)
// or, if you ask, localStorage, and is only ever sent to api.github.com
// (the GitHub client refuses other URLs, and the CSP's connect-src allows
// no other origin). No authentication service is needed.
//
// Served by a local control-app that has the operator's own token, the
// page needs none to read: see localSession. Writing takes a pasted token.

import type { Fetch } from "./api.ts";
import { API_ROOT, LOCAL_SESSION_KEY, TOKEN_KEY } from "./config.ts";

/** Where a pasted token is kept. */
export type Persistence = "session" | "local";

export interface TokenSource {
  get(): Promise<string>;
  signOut(): Promise<void>;
  /** Where the token is kept, which also decides whether the response cache persists. */
  persistence: Persistence;
  /** A local service's read-only session: requests go through it, with its token (localFetch). */
  local?: true;
}

/** The two storages, either of which may be missing or throw (private mode, blocked site data). */
export interface Storages {
  session: Storage | undefined;
  local: Storage | undefined;
}

function tryStorage(get: () => Storage): Storage | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

export function browserStorages(): Storages {
  return { session: tryStorage(() => window.sessionStorage), local: tryStorage(() => window.localStorage) };
}

// Classic (ghp_), fine-grained (github_pat_), OAuth (gho_), and GitHub
// App user (ghu_) tokens: prefix, then letters, digits and underscores.
const TOKEN_RE = /^(?:ghp|gho|ghu|github_pat)_[A-Za-z0-9_]{20,}$/;

/** A pasted token, trimmed, or an error saying why it can't be one. */
export function parseToken(input: string): string {
  const t = input.trim();
  if (!t) throw new Error("Paste a token first.");
  if (!TOKEN_RE.test(t)) {
    throw new Error("That doesn't look like a GitHub token: expected one starting with github_pat_ or ghp_.");
  }
  return t;
}

function read(s: Storage | undefined, key = TOKEN_KEY): string | undefined {
  try {
    return s?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function remove(s: Storage | undefined, key = TOKEN_KEY): void {
  try {
    s?.removeItem(key);
  } catch {
    // Blocked storage held nothing.
  }
}

/** Forget the token everywhere this app may have kept it. */
export function forgetToken(storages: Storages = browserStorages()): void {
  remove(storages.session);
  remove(storages.local);
}

function source(token: string, storages: Storages, persistence: Persistence): TokenSource {
  return {
    get: async () => token,
    signOut: async () => forgetToken(storages),
    persistence,
  };
}

/** The saved token, if any: this tab's first, then a remembered one. */
export function savedToken(storages: Storages = browserStorages()): TokenSource | undefined {
  const session = read(storages.session);
  const t = session ?? read(storages.local);
  return t && TOKEN_RE.test(t) ? source(t, storages, session !== undefined ? "session" : "local") : undefined;
}

/**
 * Use a pasted token, saving it where asked. Saving it in one storage
 * removes it from the other, so "remember" can be turned off again. If
 * storage is blocked, the token lives in memory only, until reload.
 */
export function useToken(input: string, persistence: Persistence, storages: Storages = browserStorages()): TokenSource {
  const t = parseToken(input);
  forgetToken(storages);
  try {
    storages[persistence]?.setItem(TOKEN_KEY, t);
  } catch {
    // Memory only.
  }
  return source(t, storages, persistence);
}

/** The start link's fragment, as service/src/local.rs prints it. */
export const LOCAL_LINK_RE = /^#session=([0-9a-f]{64})$/;

const SECRET_RE = /^[0-9a-f]{64}$/;

/** Where a local session's requests go: the service's same-origin proxy. */
export const LOCAL_API = "/api/github";

/** Where the page trades the link's secret for a session's, checks it or ends it. */
export const LOCAL_CHECK = "/api/session";

/** On every answer from the local service's proxy (service/src/local.rs). */
const LOCAL_MARK = "x-control-app-session";

/**
 * The local service's answer to `secret` at LOCAL_CHECK, waiting with a
 * sign-in's `ticket` if given; undefined when it doesn't answer.
 */
function ask(secret: string, fetchImpl: Fetch, ticket?: string): Promise<Response | undefined> {
  const headers = new Headers({ authorization: `Bearer ${secret}` });
  if (ticket) headers.set("x-control-app-sign-in", ticket);
  return fetchImpl(LOCAL_CHECK, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(ticket ? 130_000 : 5_000) }).catch(() => undefined);
}

/** A marked answer's JSON body, or undefined. */
async function markedBody(res: Response | undefined): Promise<Record<string, unknown> | undefined> {
  return res?.headers.has(LOCAL_MARK) ? await res.json().catch(() => undefined) as Record<string, unknown> | undefined : undefined;
}

/** Whether the local service holds session secret `secret`; undefined when it doesn't answer. */
async function holds(secret: string, fetchImpl: Fetch): Promise<boolean | undefined> {
  const res = await ask(secret, fetchImpl);
  return res && res.status === 204 && res.headers.has(LOCAL_MARK);
}

const CODE_RE = /^[0-9a-f]{12}$/;

/**
 * The session of a local control-app started with the operator's own token
 * (service/README.md, "Signing in locally"): `hash` is the address's
 * fragment, which carries the link's secret for this run of the service
 * when the page was opened through the start link. Each exchange needs
 * a terminal confirmation; only the session secret is kept, in localStorage,
 * separate for each port, so the app's other tabs are signed in too. A
 * link does not replace a session that still works. Before trading, end any
 * old session this browser holds. A string result explains a refusal. The
 * GitHub token itself never reaches the page.
 */
export async function localSession(
  hash: string,
  storages: Storages = browserStorages(),
  fetchImpl: Fetch = (i, init) => fetch(i, init),
  showCode?: (code: string) => void,
): Promise<TokenSource | string | undefined> {
  const forget = (secret: string) => {
    // Only this tab's own: another tab may have kept a newer session since.
    if (read(storages.local, LOCAL_SESSION_KEY) === secret) remove(storages.local, LOCAL_SESSION_KEY);
  };
  const session = (secret: string): TokenSource => ({
    get: async () => secret,
    signOut: async () => {
      const res = await fetchImpl(LOCAL_CHECK, {
        method: "DELETE", headers: { authorization: `Bearer ${secret}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      if (!res.headers.has(LOCAL_MARK) || (res.status !== 204 && res.status !== 401)) throw new Error("The local service didn't end this session.");
      forget(secret);
    },
    persistence: "session",
    local: true,
  });
  const fromLink = LOCAL_LINK_RE.exec(hash)?.[1];
  const kept = read(storages.local, LOCAL_SESSION_KEY);
  let ended: "refused" | undefined;
  if (kept && SECRET_RE.test(kept)) {
    const previous = session(kept);
    const held = await holds(kept, fetchImpl);
    if (held) return previous;
    if (fromLink) {
      try {
        await previous.signOut();
      } catch {
        return "Couldn't end the previous local session. Open the start link to try again.";
      }
    } else {
      // Without an answer, keep it for the next load.
      if (held === undefined) return undefined;
      forget(kept);
    }
    if (held === false) ended = "refused";
  } else if (kept) {
    forget(kept);
  }
  if (fromLink) {
    // The service issues the code with a ticket only this page holds, so
    // the code approves only this sign-in, whoever else sees it.
    let res = await ask(fromLink, fetchImpl);
    let body = await markedBody(res);
    const { code, ticket } = body ?? {};
    if (res?.status === 202 && typeof code === "string" && CODE_RE.test(code) && typeof ticket === "string" && SECRET_RE.test(ticket)) {
      showCode?.(code);
      res = await ask(fromLink, fetchImpl, ticket);
      body = await markedBody(res);
    }
    const marked = res?.headers.has(LOCAL_MARK);
    if (res?.status === 200 && typeof body?.session === "string" && SECRET_RE.test(body.session)) {
      const bought = body.session;
      try {
        storages.local?.setItem(LOCAL_SESSION_KEY, bought);
      } catch {
        // Memory only, until reload.
      }
      return session(bought);
    }
    if (marked && res?.status !== 401 && typeof body?.message === "string") return body.message;
    if (res) ended = "refused";
  }
  return ended;
}

/**
 * `fetchImpl`, sending what is for api.github.com to the local service's
 * proxy instead. An answer without the proxy's mark, such as a shared
 * deployment's 404 for a crafted link, ends the session like a 401.
 */
export function localFetch(fetchImpl: Fetch = (i, init) => fetch(i, init)): Fetch {
  return async (input, init) => {
    if (!input.startsWith(`${API_ROOT}/`)) throw new Error(`not a GitHub API URL: ${input}`);
    const res = await fetchImpl(`${LOCAL_API}${input.slice(API_ROOT.length)}`, { ...init, redirect: "error" });
    if (res.headers.has(LOCAL_MARK)) return res;
    return new Response(JSON.stringify({ message: "no local control-app session here" }), { status: 401, headers: { "content-type": "application/json" } });
  };
}

/** A classic token scope requirement: any one of `any` satisfies it. */
export interface ScopeNeed {
  any: readonly string[];
  why: string;
}

/**
 * The requirements a classic token's scopes (the X-OAuth-Scopes header)
 * leave unmet. Fine-grained tokens send no such header: undefined in,
 * nothing reported.
 */
export function missingScopes(header: string | undefined, needs: readonly ScopeNeed[]): ScopeNeed[] {
  if (header === undefined) return [];
  const have = new Set(header.split(",").map((s) => s.trim()).filter(Boolean));
  return needs.filter((n) => !n.any.some((s) => have.has(s)));
}
