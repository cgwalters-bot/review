# Serving the review app on the tailnet

> This text is LLM generated.

For remote deployment, this note supersedes the remote section of the
[terminal and tailnet proposal](tui-and-tailnet.md). Start with the state
endpoint alone, not a UI build or an unauthenticated health probe.
Reserve `https://<service-name>` for review alone. Remote access is off by
default. The browser reads from that origin; it never signs in to GitHub,
pastes a token, or calls GitHub directly.

## Who can read

Another tailnet user must not see the operator's review queue. Tailscale
Serve terminates HTTPS, strips client-supplied identity headers and sets
`Tailscale-User-Login` from the authenticated peer. This identifies the
device's owner, not the person at the keyboard: use an unshared device.
Trust Serve only inside a dedicated two-container pod: the backend listens
only on pod loopback, with no host networking or other ingress. Otherwise a
client could bypass Serve and supply its own login.

One configured `<reader-login>` opts in. Before dispatching any request,
including static files and event streams, require exactly one plain login
matching it in full. Reject missing, duplicate and unknown logins; never use
the display name. A match grants read access to the whole configured queue,
not the GitHub permissions of a similarly named account.

A foreign page must not be able to read the queue or submit an action from
the operator's browser. Require one `Host` matching the configured authority;
verify Serve preserves it before deployment. On reads, reject a supplied
`Origin` other than the fixed HTTPS origin. Accept `Sec-Fetch-Site` only if
absent, `same-origin`, or `none` (direct navigation). Reject repeated headers.
On writes require both the exact `Origin` and `Sec-Fetch-Site: same-origin`.
These checks supplement the login check; they don't identify a user.

## What the service can do on GitHub

Use the [service's Octo STS exchange](../service/README.md#octo-sts) to get
a short-lived installation token for the selected repositories: metadata,
Actions, Issues and Pull requests read only. Serve review data, not a GitHub
proxy. Read handlers use only fixed REST GETs or server-owned GraphQL
queries with typed variables; they never accept a URL or GraphQL document.

Initially register no write handlers and refuse ACP: prompting an agent is
not a read. If the operator later needs to answer an ask, register just
`POST /api/asks/{number}/answer`. Grant that route explicitly to the one
operator login; a reader grant alone never implies it. Accept a JSON choice,
validate it against the current open ask in the configured repository, and
construct the answer comment on the server. Only that handler gets an expiring
fine-grained operator token from a mounted secret, scoped to Issues write in
that repository so GitHub attributes the answer to the operator. Don't widen
the read token. Each further write needs its own route and permission decision.

## Deployment and first step

Run one service replica with the Serve sidecar and a persistent sidecar state
Secret so replacing the pod keeps the name. Keep Funnel off. In deployment
manifests outside this repository, pin the release image by digest. Stop the
old pod before starting its replacement. As the reader, check the tag and
commit in `/api/v1/state` through Serve. Roll back by restoring the previous digest.

The opt-in router serves only `GET /api/v1/state`, returning the existing
snapshot. Start the service with `--tailnet-reader <reader-login>`,
`--tailnet-host <service-name>` and `--listen <loopback-address>:<port>`.
Set `--tailnet-host` to the exact `Host` Serve forwards, using the authority
of the browser's HTTPS origin (no scheme, path or default port). Both tailnet
options are required; without them, the existing router is unchanged.
Tailnet mode serves no UI and refuses `--acp-config`; it does not change
the token source.

Offline router tests with a fixture snapshot should admit one matching login
and reject missing, duplicate or different logins, a wrong Host, a foreign
Origin and a cross-site fetch. Check that POST and unlisted paths cannot reach
a handler, the mode refuses a non-loopback listener, and leaving it off keeps
the existing router unchanged. Before rollout, repeat the read through the
actual sidecar with fixture data: the reader gets the snapshot, another user
is denied even if they supply the reader's login header, and a separate pod
cannot connect directly to the backend.
