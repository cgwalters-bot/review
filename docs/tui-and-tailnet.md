# Local terminal interface and tailnet service: design

> This text is LLM generated.

Status: **proposal**, researched 2026-12-18 for
[review#419](https://github.com/cgwalters-forge/review/issues/419) (local) and
[review#420](https://github.com/cgwalters-forge/review/issues/420) (remote).
Nothing in it was run.

The operator decided, closing
[review#415](https://github.com/cgwalters-forge/review/pull/415#issuecomment-7849375819):
local use becomes a terminal interface (maybe a GUI later), and remote use is
a service on the tailnet under a fixed DNS name, written here as "the tailnet
name". Both drop the idea of a browser page borrowing a GitHub token from a
process on the same machine.

## Why review#415 failed

review#415 printed a link with a secret, had the operator type a code back
into the service's terminal, and then proxied the page's GitHub calls with
the service's own token. All 11 automated reviews requested changes, and
each fix exposed another path:

- the printed link was a reusable bearer that anyone reading the logs could
  redeem ([r1](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6400630075),
  [r2](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6401245165));
- the confirmation step let a log reader reuse a code or occupy its slot,
  and the terminal handling caused problems: SIGTTIN stopped a background
  launch, and the shell's echo was left off
  ([r4](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6402906723),
  [r5](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6403682589)
  to [r8](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6413112908));
- the proxy forwarded any request, so read-only was a UI toggle rather than
  a server rule
  ([r4](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6402906723),
  [r7](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6412401918));
- the root cause: a fixed localhost origin is shared with whatever else ever
  ran there, so a service worker left on that origin by an earlier program
  can capture the session
  ([r11](https://github.com/cgwalters-forge/review/pull/415#pullrequestreview-6415372677)).

Both designs below follow from that last point. Locally, no web origin is
involved at all. Remotely, the origin is a fixed name that only this service
uses, the token stays on the server, and the page has nothing to borrow.

## 1. Local: a terminal interface

### Where it lives: agent-board, with shared code in board-forge

The recommendation is to build the review TUI as a view inside agent-board's
terminal interface. The forge logic both repositories need goes in agent-board's
`board-forge` crate. The reasons:

- agent-board#1494 already plans a ratatui terminal interface in
  `crates/agent-board`, after its line-based `agent-board chat`. That command
  is merged as agent-board#1502. Its shared start and wait code is in
  `crates/board-forge/src/chat.rs`
  ([findings](https://github.com/cgwalters-forge/agent-board/issues/1494#issuecomment-7823388893)).
  The operator wants one terminal program, sharing code, in Rust. A second
  ratatui program here would duplicate terminal setup, token lookup and
  signal handling.
- This repository's service already depends on `board-forge` at a pinned
  revision ([service/Cargo.toml:15](../service/Cargo.toml)), and uses its
  pass code to preview decisions
  ([service/src/board.rs:11-13](../service/src/board.rs)). A reader for the
  pass's published snapshot belongs next to that code, and the service could
  use it too.
- agent-board already looks up the token in the right order, with a bounded
  `gh` call (`crates/agent-board/src/credentials.rs` L10-27, L85-109).

This repository keeps the browser app, the TypeScript CLIs and the service.
For the TUI it contributes only what gets moved into `board-forge`; it adds no
second terminal program.

The cost of this choice is a second reader of the same data. "Needs you" is
the pass's own ranked `holds.needsYou` list. The app reads it from the pass's
published snapshot, which is compressed across several comments when it is
large ([src/github/holds.ts:1-11, 26-32](../src/github/holds.ts)). The review
queue, however, is ranked in TypeScript
([src/cli/queue.ts:1-5](../src/cli/queue.ts)). The first PR shows only
"Needs you", so it needs a Rust snapshot reader in `board-forge` but no
ranking port. A later queue view should be checked against the
`review-queue/v1` documents in [queue-json.md](queue-json.md), so the two
rankings can't drift apart unnoticed.

The alternatives are both worse. A TUI in this repository's TypeScript would
reuse the loaders, but it puts a second terminal stack in a language the
operator chose not to use for this. A Rust TUI in `service/` would reuse
`board-forge` just the same, but it would ship a second ratatui program next
to agent-board's.

### What it shows and does first

It is a read-only "Needs you" list, read from the pass's published snapshot,
the same source `control-app needs-you` reads
([docs/index.md, Command line](index.md#command-line)). Each row shows the
item, why it waits and how old it is. A key prints or opens the item's
GitHub URL, and another refreshes the list, with conditional reads.

It has no writes at first. The TUI holds the operator's own token in its own
process, so writes later are safe in principle. They should still match
`control-app`'s rule, under which an act command writes only with `--yes`
and `--dry-run` shows what it would send
([src/cli/controlplane.ts:10-13](../src/cli/controlplane.ts)). In a TUI, that
means a confirmation step showing the write. Writes can come once
agent-board's chat pane exists.

### Token, without a browser

The order is `GH_TOKEN`, then `GITHUB_TOKEN`, then
`gh auth token --hostname github.com`, with blank values treated as unset.
That is the order the service uses
([service/src/token.rs:68-84](../service/src/token.rs)), and so do
`review-queue` ([src/cli/queue.ts:19-20, 118-128](../src/cli/queue.ts)) and
agent-board's `credentials.rs`. agent-board skips only empty values, though,
not whitespace-only ones (`credentials.rs` L94), which is the case this
repository fixed in 512f01b. The first PR should fix that. Under `--apply`,
`credentials.rs` also takes the token only from the environment
(`Fallback::EnvOnly`, L29-42). TUI writes should keep that rule.

The token never leaves the process. There is no listener, no link and no
code to type back, so the review#415 terminal-echo problem never comes up.
The TUI still needs the lesson from it: raw mode and the alternate screen
must be restored on SIGINT, SIGTERM, SIGQUIT, SIGTSTP and panic, and a
SIGCONT must re-enter them. review#415's PTY test
(`service/tests/terminal_echo.rs` in that PR's diff) is the model for testing
it.

One gap to close first: agent-board's `chat` reads only `GH_TOKEN` and
`GITHUB_TOKEN` and never asks `gh` (`crates/board-forge/src/github.rs`
L786-799, via `Client::from_env`). The TUI should use `credentials.rs`
instead.

### What it reuses from the service

It reuses the token order and blank handling
([service/src/token.rs](../service/src/token.rs)) and the board-forge
decision reads ([service/src/board.rs](../service/src/board.rs)). It also
reuses the service's rule that reads are only GETs
([service/README.md:100](../service/README.md)). From review#415 it
keeps the test-only GitHub stand-in: a `fixture-api` Cargo feature that
points the client at a loopback fixture server. That lets the TUI's tests
run offline against `test/e2e/fixture-api.ts` data.

It does not reuse the HTTP server, the Host check or any session code,
because it has no listener.

### Smallest first pull request (in agent-board)

`agent-board tui` (or a `needs-you` subcommand rendered with ratatui) adds:

- the `ratatui` and `crossterm` dependencies;
- one read-only "Needs you" list, through a new `board-forge` reader for the
  published snapshot;
- token lookup through `credentials.rs`, with whitespace-only values skipped;
- terminal restore on every signal and on panic, with a PTY test;
- an offline test against a recorded publication.

It has no writes, no chat pane and makes no change in this repository.

### Risks a reviewer should check

- The terminal is left in raw mode or the alternate screen after ^C, ^Z,
  SIGTERM or a panic, including a panic in another task.
- The token appears in a panic message, `Debug` output or an error string.
  Only its source should be printed, as `credentials.rs` already does.
- The `gh` fallback is unbounded or runs in CI. `credentials.rs` limits it
  (L13-27); a new path must not bypass that.
- The Rust view disagrees with the app's "Needs you" for the same
  publication. Test both against one fixture, including a compressed
  multi-comment snapshot (agent-board#774), and parse strictly, as
  `holds.ts` does.
- Untrusted forge text (titles, bodies) carries terminal escape sequences.
  Strip control characters before rendering. The browser escapes markup, but
  a terminal does not.

## 2. Remote: a service on the tailnet name

### Identity: from the Tailscale proxy, on loopback only

The design puts a Tailscale sidecar in the service's pod, using
`tailscale serve` with HTTPS on the tailnet name and proxying to the service
on `127.0.0.1`. The sidecar is the containerboot image with a serve config,
and its state is kept in a Kubernetes Secret, so the name stays fixed across
restarts.

For each request, Serve sets `Tailscale-User-Login` and `Tailscale-User-Name`
from the WireGuard peer. It removes copies the client sent, and it sets
neither for tagged devices or Funnel traffic
([Tailscale Serve, identity headers](https://tailscale.com/docs/features/tailscale-serve#identity-headers)).

The threat this blocks is another workload in the cluster setting that header
itself. Serve strips only what passes through it, and Tailscale's docs warn
that anything able to reach the backend directly can forge the header.
Binding the service to loopback in a pod it shares only with the sidecar
means only the sidecar can reach it.

The alternative is the Tailscale Kubernetes operator's Ingress on a
ProxyGroup. That gives a Tailscale Service with a fixed name and high
availability, but the backend is then reachable over the cluster network. It
would need a NetworkPolicy, which is one more thing to get wrong. Prefer the
sidecar until high availability is needed.

### Mapping identity to permissions

A new option, `--tailnet-user LOGIN`, may be repeated and is off by default.
When it is given:

- the service refuses to start unless `--listen` is a loopback address;
- every route except `/healthz` requires `Tailscale-User-Login` to equal one
  of the listed logins, and answers 403 otherwise.

A missing header means a tagged device, Funnel traffic or a request that
didn't come through Serve, and is refused. This is a second gate behind the
tailnet policy, which should already let only the operator's devices reach
the service. The two are separate failures: a policy change that opens the
name to more users still doesn't open the service.

It has no roles at first, because the service's GitHub clients make no
writes. The optional ACP bridge can prompt a running agent, though
([service/README.md:133-137](../service/README.md)), so `--tailnet-user`
refuses to start with `--acp-config` until writer roles exist. When writes
arrive, a second option, `--tailnet-writer LOGIN`, names who may use them.
Tailscale app capabilities (`Tailscale-App-Capabilities`) could move this
mapping into the tailnet policy later. They aren't needed for one user.

The Host check ([service/src/server.rs:68-104](../service/src/server.rs))
stays, with `--allow-host` set to the tailnet name. The first PR must confirm
which `Host` Serve forwards.

### Which GitHub token the server holds

The service uses the read-only Octo STS installation token it already
supports ([service/README.md:727-757](../service/README.md)). The token is
short-lived, rotates every 45 minutes and has only `actions`, `issues` and
`pull_requests` read permissions (L749). If the cluster has no Octo STS
issuer, the fallback is a read-only token in a mounted file
(`--github-token-file`, reread on each request, L718-719).

Writes need a different token. The app's answers are "made as you, with your
token" ([docs/index.md:14](index.md)). An installation token would write as
the app instead, so an answer would no longer come from the operator's
account, and the passes would have to be checked for whether they still
count it. When writes come, the server
holds a second token in a second file: a fine-grained token of the
operator's, with an expiry, limited to the repositories it acts on and to
`issues`, `pull_requests` and `actions` write. Only the write routes read
that file, and the read clients keep their own token. A GitHub App user
access token, which renews itself, is the alternative if rotating the
fine-grained token by hand becomes a burden.

### How writes are allowed

The first remote PR allows no writes. When they come, each one is a fixed,
named route, never a general proxy, since review#415's general proxy is what
r4, r7 and r11 rejected. Examples are "answer this ask with option B",
"approve PR N at head SHA" and "dispatch item X". A write route:

- accepts only `POST` with `Content-Type: application/json`;
- requires the login to be listed in `--tailnet-writer`;
- requires exactly one `Origin`, equal to `https://` plus the tailnet name,
  as the ACP bridge checks its origin
  ([service/src/acp.rs:148-150](../service/src/acp.rs)). Requiring
  `Sec-Fetch-Site: same-origin` as well would be new: the bridge
  deliberately doesn't rely on Fetch Metadata (L140-141);
- builds the GitHub request on the server from typed fields, with exact-head
  checks where the app has them now.

### What stops a page from ever holding the token

The server never sends the token. No route returns or forwards it, and the
state endpoints serve data derived from GitHub, not GitHub responses
([service/README.md:84-100](../service/README.md)). There is no
`/api/github/*` proxy.

The page also has no way to use a token. The tailnet build should drop the
pasted-token sign-in and narrow the CSP's `connect-src` to `'self'`. Today
`--hosted` adds `'self'` but keeps `https://api.github.com`
([build.ts:52-56](../build.ts), [static/index.html:8](../static/index.html)).
Without that origin, even a token pasted by hand can't reach GitHub from the
page's own requests. The service should also send this CSP as a header, not
only in the page's meta tag. This means only the
views the service already feeds work over the tailnet at first: the service
decisions, runs and board (`--service-decisions`, `--service-runs`,
`--service-board`, [build.ts:20-25](../build.ts)). Every other view stays on
Pages with a pasted token until a service route exists for it.

The origin is fixed but belongs to this service alone. Unlike localhost, no
other program runs on the tailnet name, so review#415's r11 does not apply.

### Deployment and updates

The deployment pulls the published image, `ghcr.io/cgwalters-forge/control-app`.
Pushing a `v*` tag publishes it, and nothing moves under an existing tag
([.github/workflows/image.yml:1-8](../.github/workflows/image.yml)). It runs as
UID 65532 with a read-only root filesystem and keeps no state
([service/README.md:758-797](../service/README.md)). The pod has two
containers: the service, listening on `127.0.0.1:8080`, and the Tailscale
sidecar, whose state is in a Secret.

The kubelet's HTTP probes connect to the pod's address, not to loopback, so
they can't reach the service. The service exits on fatal errors, and the
pod's probes go to the sidecar. `/healthz` stays open behind Serve so the
operator can check the running `version`.

The image builds the app once, with `--hosted`
([service/Containerfile:20](../service/Containerfile)). It also needs the
tailnet build, in a second directory such as `/app/dist-tailnet`. With
`--tailnet-user`, the service refuses to start unless the static directory
holds that build, which it recognizes by a marker in `index.html`. That way
a deployment can't serve the sign-in page by mistake.

To update, pin the new tag's digest in the deployment's manifests. Those stay
outside this repository, as the README already asks for deployment details
(L743-744). The tailnet name never changes across updates, because the
sidecar's node state persists.

### Smallest first pull request (in this repository)

- Add the `--tailnet-user LOGIN` gate, off by default and refused without a
  loopback `--listen`, with a data-driven test. The test covers a listed
  login, an unlisted one, a missing header, a duplicated header and
  `/healthz`.
- Refuse `--tailnet-user` together with `--acp-config`, or without the
  tailnet build in the static directory.
- Add a build flag, `--tailnet`, implying `--hosted`, that removes
  `https://api.github.com` from `connect-src` and the sign-in form, with a
  browser test that the page makes no request to GitHub. Build it into the
  image next to the `--hosted` build.
- Document the sidecar layout in `service/README.md`, without names or
  addresses.

It adds no write routes and no write token. A deployment's manifests change
in their own repository, outside this one.

### Risks a reviewer should check

- **The listener is reachable without going through Serve.** A pod with
  another container, a `hostNetwork` setting or a non-loopback `--listen`
  lets the identity header be forged. The startup refusal must check the
  parsed address, not the string.
- **The header could be duplicated or have a different case.** Exactly one
  `Tailscale-User-Login` must be accepted, compared exactly. Serve may
  RFC 2047-encode header values, so refuse encoded values rather than
  decoding them, and never compare display names.
- **Unauthenticated routes.** Only `/healthz` may skip the gate. Static
  files and the SSE stream must sit behind it too, not only `/api/*`.
- **The identity is the device owner's, not the browser's.** Any process on
  any of the operator's devices, and any user a device is shared with, gets
  the same login. Once writes exist, a non-browser client can send any
  `Origin`, so the Origin check stops only foreign web pages. That is
  acceptable for one operator, but don't share the node.
- **The sidecar's state Secret.** It holds the node key and the key for the
  tailnet name's certificate, so whoever reads it can impersonate the
  service. Limit read and write access to it to the sidecar's service
  account.
- **Gaps in the CSP or build.** No other `connect-src`, `img-src` or
  `form-action` must let the page send data off-origin. The chat build's
  `wss://` addition ([build.ts:48-51](../build.ts)) needs a decision for the
  tailnet build.
- **Write tokens.** The read token must stay read-only, and no read path may
  load the write token file. A write route must not take a URL, path or
  method from the request body.
- **Caching per user.** This doesn't matter while there is one user. If more
  are added, state that differs per user must not be served from one shared
  cache.
