// Start the image built with Cargo feature fixture-api, which sends the
// GitHub token to a stand-in on its loopback, with a dummy token, with and
// without a terminal. With a terminal, its stand-in answers from the
// fixtures, and the actual page signs in through the start link and reads
// through the service's proxy, which refuses writes. Without one, its own
// stand-in answers 401, as GitHub does to the dummy token, and the app is
// served anyway.
//   GH_TOKEN=image-check-dummy-token node test/e2e/image-check.ts IMAGE

import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser } from "playwright";
import { fixtureResponse } from "./fixture-api.ts";

const IMAGE = process.argv[2] ?? "control-app-fixture";
const TOKEN = process.env.GH_TOKEN;
if (!TOKEN) throw new Error("set GH_TOKEN to a dummy token");
const MARK = "x-control-app-session";
const LINK_RE = /control-app: open (http:\/\/127\.0\.0\.1:8080\/#session=[0-9a-f]{64})/;
const SESSION = "/api/session";
const MISMATCH = "no browser is waiting for that code";
// A write the page could make, Run a pass now's dispatch.
const WRITE_PATH = "/repos/cgwalters-forge/tracker/actions/workflows/poll.yml/dispatches";
// Where the fixture-api build sends the token (service/src/main.rs github_api).
const PORT_ENV = "CONTROL_APP_FIXTURE_API_PORT";
const IO_MS = 5000;
const WAIT_MS = 60_000;
const TTY = `control-app-tty-${process.pid}`;
const PLAIN = `control-app-plain-${process.pid}`;
const ttyBase = "http://127.0.0.1:8080";
const plainBase = "http://127.0.0.1:8081";

let terminal: ReturnType<typeof spawn> | undefined;
let terminalOutput = "";
let browser: Browser | undefined;

interface Seen { method: string; path: string; authorization: string | undefined; status: number }

/** A stand-in for the GitHub API that records what it was sent and answers with `answer`. */
function standIn(answer: (method: string, path: string, body: string) => [number, unknown]) {
  const seen: Seen[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const method = req.method ?? "GET";
    const path = new URL(req.url ?? "/", "http://upstream").pathname;
    const [status, json] = answer(method, path, Buffer.concat(chunks).toString());
    seen.push({ method, path, authorization: req.headers.authorization, status });
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
  });
  return { seen, server };
}

// The terminal container's GitHub, answering from the fixtures.
const fixtures = standIn((method, path, body) => {
  try {
    return [200, fixtureResponse("661", method, path, body || undefined)];
  } catch (e) {
    return [404, { message: String(e) }];
  }
});
// The detached container's GitHub, which rejects the dummy token.
const denied = standIn(() => [401, { message: "Bad credentials" }]);

function podmanResult(args: string[]) {
  return spawnSync("podman", args, { encoding: "utf8", timeout: IO_MS, killSignal: "SIGKILL" });
}

function podman(...args: string[]): string {
  const r = podmanResult(args);
  if (r.status !== 0) throw new Error(`podman ${args.join(" ")}: ${r.error ?? r.stderr}`);
  return r.stdout + r.stderr;
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function cleanup() {
  podmanResult(["rm", "-f", "--ignore", TTY, PLAIN]);
  terminal?.kill();
  for (const { server } of [fixtures, denied]) {
    server.closeAllConnections();
    server.close();
  }
}

// Bound even Playwright operations that don't take their own timeout.
const watchdog = setTimeout(() => {
  console.error("::error::image check exceeded its 120s deadline");
  cleanup();
  process.exit(1);
}, 120_000);

async function until<T>(what: string, f: (deadline: AbortSignal) => Promise<T | undefined>, ms = WAIT_MS): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  while (!deadline.aborted) {
    const v = await f(deadline).catch(() => undefined);
    if (v !== undefined && !deadline.aborted) return v;
    await sleep(250, undefined, { signal: deadline }).catch(() => {});
  }
  throw new Error(`no ${what} within ${ms / 1000}s`);
}

function get(url: string, init?: RequestInit): Promise<Response> {
  const limit = AbortSignal.timeout(IO_MS);
  return fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([limit, init.signal]) : limit });
}

async function served(base: string): Promise<void> {
  await until(`${base} health`, async (signal) => (await get(`${base}/healthz`, { signal })).ok || undefined);
  for (const path of ["/", "/docs/index.html"]) {
    const res = await get(`${base}${path}`);
    check(res.status === 200 && res.headers.get("content-type")?.startsWith("text/html"), `${base}${path} is not a 200 HTML page`);
    await res.body?.cancel();
  }
}

function post(base: string, secret: string, origin = base): Promise<Response> {
  return get(`${base}${SESSION}`, { method: "POST", headers: { origin, authorization: `Bearer ${secret}` } });
}

/** Type `line` at the terminal and wait for the service to say it matches no code. */
async function typeUnmatched(line: string): Promise<void> {
  const before = terminalOutput.split(MISMATCH).length;
  terminal?.stdin?.write(`${line}\n`);
  await until(`answer to ${line}`, async () => terminalOutput.split(MISMATCH).length > before || undefined, IO_MS);
}

try {
  // Each container sends the token only to its own stand-in on its
  // loopback, which pasta forwards to the same port on this machine's.
  const ports = await Promise.all([fixtures, denied].map(({ server }) => new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  })));
  const [ttyPort, plainPort] = ports.map(String);
  // Podman sees a real terminal even though this script runs with pipes in CI.
  terminal = spawn("script", ["-qefc",
    `exec podman run -it --pull=never --name "$CHECK_TTY" --network=pasta:-T,"$${PORT_ENV}" -p 127.0.0.1:8080:8080 -e GH_TOKEN -e ${PORT_ENV} "$CHECK_IMAGE"`, "/dev/null"],
  { env: { ...process.env, CHECK_TTY: TTY, CHECK_IMAGE: IMAGE, [PORT_ENV]: ttyPort }, stdio: ["pipe", "pipe", "pipe"] });
  terminal.on("error", (e) => { terminalOutput += String(e); });
  terminal.stdin?.on("error", (e) => { terminalOutput += String(e); });
  terminal.stdout?.on("data", (chunk) => { terminalOutput += String(chunk); });
  terminal.stderr?.on("data", (chunk) => { terminalOutput += String(chunk); });
  podman("run", "-d", "--pull=never", "--name", PLAIN, `--network=pasta:-T,${plainPort}`, "-p", "127.0.0.1:8081:8080", "-e", "GH_TOKEN", "-e", `${PORT_ENV}=${plainPort}`, IMAGE);
  await Promise.all([served(ttyBase), served(plainBase)]);

  // The first refresh logs its 401s before publishing generation 1.
  await until("finished refresh", async (signal) => {
    const state = (await (await get(`${plainBase}/api/v1/state`, { signal })).json()) as { generation?: number };
    return (state.generation ?? 0) >= 1 || undefined;
  });
  check(denied.seen.length > 0, "the detached container's refresh didn't reach its stand-in");
  check(denied.seen.every((s) => s.status === 401 && s.authorization === `Bearer ${TOKEN}`), "the detached container's stand-in got something other than the token it rejects");
  check(!podman("logs", PLAIN).includes("#session="), "printed a start link without a terminal");
  const none = await post(plainBase, "0".repeat(64));
  check(none.status !== 204 && !none.headers.has(MARK), `without a terminal, /api/session answered ${none.status}`);

  const url = LINK_RE.exec(podman("logs", TTY))?.[1];
  check(url, "no start link in the terminal container's log");
  const secret = new URL(url).hash.slice("#session=".length);
  const foreign = await post(ttyBase, secret, "http://evil.example");
  check(foreign.status === 403 && foreign.headers.has(MARK), `foreign origin got ${foreign.status}, want 403`);
  // The terminal reads without echo before any browser asks for a code.
  const unasked = `unasked-${process.pid}`;
  await typeUnmatched(unasked);
  check(!terminalOutput.includes(unasked), "the terminal echoed a line typed before any sign-in");

  browser = await chromium.launch({ timeout: IO_MS });
  const page = await browser.newPage();
  page.setDefaultTimeout(IO_MS);
  let answered = false;
  // The answer to the page's wait with its ticket, after it showed the code.
  const traded = page.waitForResponse((res) => res.url() === `${ttyBase}${SESSION}` && res.request().headers()["x-control-app-sign-in"] !== undefined, { timeout: 2 * IO_MS })
    .then((res) => { answered = true; return res; });
  void traded.catch(() => {}); // It may time out while a preceding assertion is still running.
  // A read the page makes through the proxy once signed in.
  const proxied = page.waitForResponse((res) => res.url().startsWith(`${ttyBase}/api/github/`) && res.status() === 200, { timeout: 3 * IO_MS });
  void proxied.catch(() => {});
  await page.goto(url);
  const notice = await page.locator("#notice").filter({ hasText: "press Enter" }).innerText();
  const code = /code ([0-9a-f]{12})/.exec(notice)?.[1];
  check(code, "the browser didn't show a confirmation code");
  check(!terminalOutput.includes(code), "the terminal printed the browser's code");
  // A plain Enter or another code approves nothing; the prompt still takes the right one.
  terminal.stdin?.write("\n");
  await typeUnmatched("0".repeat(12));
  check(!answered, "the browser's exchange finished without its code");
  terminal.stdin?.write(`${code}\n`);

  const res = await traded;
  check(res.status() === 200 && (await res.headerValue(MARK)), `confirmed trade got ${res.status()}, want 200`);
  const { session: fresh } = await res.json() as { session?: string };
  check(fresh && /^[0-9a-f]{64}$/.test(fresh) && fresh !== secret, "no fresh session secret");
  // A sign-in leaves the terminal as it was: still without echo.
  const after = `after-${process.pid}`;
  await typeUnmatched(after);
  check(!terminalOutput.includes(code) && !terminalOutput.includes(after), "the terminal echoed after a sign-in");
  check(!podman("logs", TTY).includes(code), "the container log has the browser's code");

  // The page reads GitHub through the proxy, which adds the service's token.
  const read = await proxied;
  check(await read.headerValue(MARK), `${read.url()} didn't come from the proxy`);
  await page.locator(".signin").waitFor({ state: "detached" });

  // The proxy only reads: a write is refused before it reaches the API.
  const readOnly = await page.evaluate(async ({ path, fresh, timeout }) => {
    const headers = { authorization: `Bearer ${fresh}`, "content-type": "application/json" };
    const res = await fetch(`/api/github${path}`, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(timeout) });
    return res.status;
  }, { path: WRITE_PATH, fresh, timeout: IO_MS });
  check(readOnly === 403, `a write through the proxy got ${readOnly}, want 403`);
  check(fixtures.seen.every((s) => s.method === "GET" || s.path === "/graphql"), "a write reached the API");
  // Only the service's token reaches the API, never a session secret.
  check(fixtures.seen.every((s) => s.authorization === `Bearer ${TOKEN}`), "the API got something other than the service's token");

  for (const [method, status] of [["POST", 204], ["DELETE", 204], ["POST", 401]] as const) {
    const actual = await page.evaluate(async ({ method, fresh, path, timeout }) => {
      const res = await fetch(path, { method, headers: { authorization: `Bearer ${fresh}` }, signal: AbortSignal.timeout(timeout) });
      return res.headers.has("x-control-app-session") ? res.status : 0;
    }, { method, fresh, path: SESSION, timeout: IO_MS });
    check(actual === status, `${method} with the issued session got ${actual}, want ${status}`);
  }

  for (const name of [TTY, PLAIN]) check(!podman("logs", name).includes(TOKEN), `${name}: the GitHub token is in the log`);
  console.log("image check passed");
} catch (e) {
  for (const name of [TTY, PLAIN]) {
    const r = podmanResult(["logs", name]);
    console.error(`--- ${name}\n${(r.stdout ?? "").replaceAll(TOKEN, "[redacted]")}`);
  }
  console.error(terminalOutput.replaceAll(TOKEN, "[redacted]"));
  console.error(`::error::${(e instanceof Error ? e.message : String(e)).replaceAll(TOKEN, "[redacted]")}`);
  process.exitCode = 1;
} finally {
  cleanup();
  await browser?.close();
  clearTimeout(watchdog);
}
