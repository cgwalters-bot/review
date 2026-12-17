import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { localFetch, localSession, missingScopes, parseToken, savedToken, type Storages, useToken } from "../src/github/auth.ts";
import { CLASSIC_SCOPES, LOCAL_SESSION_KEY, TOKEN_KEY } from "../src/github/config.ts";

const FINE = `github_pat_${"A1b2".repeat(10)}`;
const CLASSIC = `ghp_${"x9Y8".repeat(9)}`;

/** A Storage in memory; `blocked` makes every call throw, like disabled site data. */
class MemoryStorage implements Storage {
  #m = new Map<string, string>();
  #blocked: boolean;
  constructor(blocked = false) {
    this.#blocked = blocked;
  }
  #check(): void {
    if (this.#blocked) throw new DOMException("blocked", "SecurityError");
  }
  get length(): number {
    return this.#m.size;
  }
  clear(): void {
    this.#check();
    this.#m.clear();
  }
  getItem(k: string): string | null {
    this.#check();
    return this.#m.get(k) ?? null;
  }
  key(i: number): string | null {
    return [...this.#m.keys()][i] ?? null;
  }
  removeItem(k: string): void {
    this.#check();
    this.#m.delete(k);
  }
  setItem(k: string, v: string): void {
    this.#check();
    this.#m.set(k, v);
  }
}

const storages = (blocked = false): Storages => ({ session: new MemoryStorage(blocked), local: new MemoryStorage(blocked) });

describe("parseToken", () => {
  const cases: [string, string, string | RegExp][] = [
    ["fine-grained, padded", ` ${FINE}\n`, FINE],
    ["classic", CLASSIC, CLASSIC],
    ["empty", "  ", /Paste a token/],
    ["unknown prefix", `xyz_${"a".repeat(30)}`, /doesn't look like/],
    ["too short", "ghp_abc", /doesn't look like/],
    ["with spaces", `ghp_${"a".repeat(20)} b`, /doesn't look like/],
    ["an HTML payload", `ghp_${"a".repeat(20)}<script>`, /doesn't look like/],
  ];
  for (const [name, input, want] of cases) {
    it(name, () => {
      if (typeof want === "string") assert.equal(parseToken(input), want);
      else assert.throws(() => parseToken(input), want);
    });
  }
});

describe("useToken and savedToken", () => {
  it("keeps the token in sessionStorage by default", async () => {
    const s = storages();
    assert.equal(await useToken(FINE, "session", s).get(), FINE);
    assert.equal(s.session?.getItem(TOKEN_KEY), FINE);
    assert.equal(s.local?.getItem(TOKEN_KEY), null);
    assert.equal(await savedToken(s)?.get(), FINE);
  });

  it("remembers in localStorage only when asked, and moves it back", () => {
    const s = storages();
    useToken(FINE, "local", s);
    assert.equal(s.local?.getItem(TOKEN_KEY), FINE);
    assert.equal(s.session?.getItem(TOKEN_KEY), null);
    useToken(CLASSIC, "session", s);
    assert.equal(s.local?.getItem(TOKEN_KEY), null);
    assert.equal(s.session?.getItem(TOKEN_KEY), CLASSIC);
  });

  it("signs out of both storages", async () => {
    const s = storages();
    s.session?.setItem(TOKEN_KEY, FINE);
    s.local?.setItem(TOKEN_KEY, CLASSIC);
    await savedToken(s)?.signOut();
    assert.equal(savedToken(s), undefined);
  });

  it("ignores a saved value that isn't a token", () => {
    const s = storages();
    s.session?.setItem(TOKEN_KEY, "garbage");
    assert.equal(savedToken(s), undefined);
  });

  it("works in memory when storage is blocked", async () => {
    const s = storages(true);
    assert.equal(await useToken(FINE, "local", s).get(), FINE);
    assert.equal(savedToken(s), undefined);
    assert.equal(savedToken({ session: undefined, local: undefined }), undefined);
  });
});

describe("localSession", () => {
  const SECRET = "0123456789abcdef".repeat(4);
  const BOUGHT = "abcdef0123456789".repeat(4);
  const OTHER = "fedcba9876543210".repeat(4);
  const CODE = "0123456789ab";
  const TICKET = "5".repeat(64);

  /** A service that confirms each trade and tracks the sessions it issued. */
  const service = (link: string, bought?: string, mark = true) => {
    const asked: string[] = [];
    const held = new Set(bought ? [bought] : []);
    let next = 0;
    const f = async (input: string, init?: RequestInit) => {
      assert.equal(input, "/api/session");
      const secret = String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "");
      asked.push(secret);
      const headers = mark ? { "x-control-app-session": "1" } : {};
      if (init?.method === "DELETE") return new Response(null, { status: held.delete(secret) ? 204 : 401, headers });
      assert.equal(init?.method, "POST");
      if (held.has(secret)) return new Response(null, { status: 204, headers });
      if (secret !== link) return new Response(null, { status: 401, headers });
      const ticket = new Headers(init?.headers).get("x-control-app-sign-in");
      if (ticket === null) return Response.json({ code: CODE, ticket: TICKET }, { status: 202, headers });
      if (ticket !== TICKET) return Response.json({ message: "ended" }, { status: 408, headers });
      const session = next++ === 0 && !held.has(BOUGHT) ? BOUGHT : next.toString(16).padStart(64, "0");
      held.add(session);
      return Response.json({ session }, { headers });
    };
    return { f, asked };
  };

  it("trades the same link for distinct sessions and revokes only the signed-out one", async () => {
    const s = storages();
    const { f, asked } = service(SECRET);
    const shown: string[] = [];
    const source = await localSession(`#session=${SECRET}`, s, f, (code) => shown.push(code));
    assert.ok(typeof source === "object");
    assert.deepEqual(shown, [CODE]);
    assert.equal(await source.get(), BOUGHT);
    assert.equal(source.local, true);
    assert.equal(source.persistence, "session");
    assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), BOUGHT);
    assert.equal(s.session?.getItem(LOCAL_SESSION_KEY), null);
    // A reload or another tab, without the fragment.
    const again = await localSession("", s, f);
    assert.ok(typeof again === "object");
    assert.equal(await again.get(), BOUGHT);
    const reopened = await localSession(`#session=${SECRET}`, s, f, () => assert.fail("already signed in"));
    assert.ok(typeof reopened === "object");
    assert.equal(await reopened.get(), BOUGHT);
    // Another browser, with the same link.
    const otherStorage = storages();
    const other = await localSession(`#session=${SECRET}`, otherStorage, f);
    assert.ok(typeof other === "object");
    assert.notEqual(await other.get(), BOUGHT);
    assert.deepEqual(asked, [SECRET, SECRET, BOUGHT, BOUGHT, SECRET, SECRET]);
    await source.signOut();
    assert.equal(await localSession("", s, f), undefined);
    const checked = await localSession("", otherStorage, f);
    assert.ok(typeof checked === "object");
    assert.equal(await checked.get(), await other.get());
    s.local?.setItem(LOCAL_SESSION_KEY, BOUGHT);
    assert.equal(await localSession("", s, f), "refused");
  });

  it("ends the old session before trading, and keeps it if DELETE fails", async () => {
    for (const failure of [false, true]) {
      const s = storages();
      s.local?.setItem(LOCAL_SESSION_KEY, OTHER);
      const { f } = service(SECRET);
      const calls: [string | undefined, string | null][] = [];
      const result = await localSession(`#session=${SECRET}`, s, async (input, init) => {
        calls.push([init?.method, new Headers(init?.headers).get("authorization")]);
        if (failure && init?.method === "DELETE") throw new TypeError("network");
        return f(input, init);
      });
      const expected = [["POST", `Bearer ${OTHER}`], ["DELETE", `Bearer ${OTHER}`]];
      if (failure) {
        assert.match(String(result), /Couldn't end the previous local session/);
        assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), OTHER);
      } else {
        expected.push(["POST", `Bearer ${SECRET}`], ["POST", `Bearer ${SECRET}`]);
        assert.ok(typeof result === "object");
        assert.equal(await result.get(), BOUGHT);
        assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), BOUGHT);
      }
      assert.deepEqual(calls, expected);
    }
  });

  it("signs out only the session this tab used", async () => {
    const s = storages();
    s.local?.setItem(LOCAL_SESSION_KEY, BOUGHT);
    const source = await localSession("", s, service(SECRET, BOUGHT).f);
    assert.ok(typeof source === "object");
    // A newer tab, after a restart, kept the new run's session.
    s.local?.setItem(LOCAL_SESSION_KEY, OTHER);
    await source.signOut();
    assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), OTHER);
  });

  it("keeps only a secret the service holds", async () => {
    const silent = async (): Promise<Response> => { throw new TypeError("network"); };
    const busy = "control-app: another sign-in just started; open the start link again in a few seconds";
    const pending = async (): Promise<Response> => Response.json({ message: busy }, { status: 429, headers: { "x-control-app-session": "1" } });
    // What, kept secret, link, service, expected result and what stays kept.
    const cases: [string, string | null, string | undefined, ReturnType<typeof service>["f"], string | undefined, string | null][] = [
      ["a restarted service's old link", null, SECRET, service(OTHER).f, "refused", null],
      ["a deployment without the route", null, SECRET, service(SECRET, undefined, false).f, "refused", null],
      ["a kept secret after a restart", BOUGHT, undefined, service(OTHER).f, "refused", null],
      ["another sign-in just started", null, SECRET, pending, busy, null],
      ["a crafted link beside a working session", BOUGHT, OTHER, service(SECRET, BOUGHT).f, BOUGHT, BOUGHT],
      ["a new link replacing an old session", OTHER, SECRET, service(SECRET).f, BOUGHT, BOUGHT],
      ["no answer to a link", null, SECRET, silent, undefined, null],
      ["no answer for a kept secret", BOUGHT, undefined, silent, undefined, BOUGHT],
    ];
    for (const [what, kept, link, f, want, keeps] of cases) {
      const s = storages();
      s.local?.setItem(TOKEN_KEY, FINE);
      if (kept) s.local?.setItem(LOCAL_SESSION_KEY, kept);
      const got = await localSession(link ? `#session=${link}` : "", s, f);
      assert.equal(typeof got === "object" ? await got.get() : got, want, what);
      assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), keeps, what);
      assert.equal(s.local?.getItem(TOKEN_KEY), FINE, what);
    }
  });

  it("refuses what isn't a secret from the link", async () => {
    const { f, asked } = service(SECRET);
    for (const hash of ["", "#inbox", `#session=${SECRET}0`, `#session=${SECRET.toUpperCase()}`, `#session=${SECRET}&x`, `#x&session=${SECRET}`]) {
      const s = storages();
      assert.equal(await localSession(hash, s, f), undefined, hash);
      assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), null, hash);
    }
    const s = storages();
    s.local?.setItem(LOCAL_SESSION_KEY, "garbage");
    assert.equal(await localSession("", s, f), undefined);
    assert.equal(s.local?.getItem(LOCAL_SESSION_KEY), null);
    assert.deepEqual(asked, []);
  });

  it("works in memory when storage is blocked", async () => {
    const s = storages(true);
    const { f } = service(SECRET);
    const source = await localSession(`#session=${SECRET}`, s, f);
    assert.ok(typeof source === "object");
    assert.equal(await source.get(), BOUGHT);
    assert.equal(await localSession("", s, f), undefined);
  });
});

describe("localFetch", () => {
  it("sends api.github.com's URLs to the same-origin proxy, and nothing else", async () => {
    const sent: [string, RequestInit | undefined][] = [];
    const f = localFetch(async (input, init) => {
      sent.push([input, init]);
      return new Response("{}", { headers: { "x-control-app-session": "1" } });
    });
    await f("https://api.github.com/repos/o/r/pulls?page=2", { method: "GET" });
    await f("https://api.github.com/graphql", { method: "POST", body: "{}" });
    assert.deepEqual(sent.map(([url]) => url), ["/api/github/repos/o/r/pulls?page=2", "/api/github/graphql"]);
    assert.deepEqual(sent.map(([, init]) => [init?.method, init?.redirect]), [["GET", "error"], ["POST", "error"]]);
    for (const url of ["https://api.github.com.evil.example/x", "https://evil.example/", "/api/github/user"]) {
      await assert.rejects(f(url), /not a GitHub API URL/);
    }
    assert.equal(sent.length, 2);
  });

  it("ends the session where no local service answers", async () => {
    // A hosted deployment without the route, opened through a crafted link.
    const f = localFetch(async () => new Response("not found", { status: 404 }));
    const res = await f("https://api.github.com/user");
    assert.equal(res.status, 401);
    const marked = localFetch(async () => new Response("{}", { status: 404, headers: { "x-control-app-session": "1" } }));
    assert.equal((await marked("https://api.github.com/repos/o/gone")).status, 404);
  });
});

describe("missingScopes", () => {
  const missing = (h: string | undefined) => missingScopes(h, CLASSIC_SCOPES).map((n) => n.any[0]);
  const cases: [string | undefined, string[]][] = [
    [undefined, []],
    ["", ["read:project"]],
    ["repo, project", []],
    ["public_repo, read:project, gist", []],
    ["repo,gist", ["read:project"]],
    ["read:project", []],
  ];
  for (const [header, want] of cases) it(String(header), () => assert.deepEqual(missing(header), want));
});
