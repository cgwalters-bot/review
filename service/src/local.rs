//! Signing in for a local run (review#413): with the token from the
//! environment or `gh`, the page makes its GitHub calls through the service,
//! which adds that token, so the operator doesn't paste it again. The
//! start link can be in a container log, so it only requests a sign-in.
//! The service answers that request with a code and a ticket only that
//! browser holds; the browser shows the code and waits with the ticket.
//! The operator types the code into the terminal, which issues that
//! browser, and only it, a revocable session secret. Neither the code nor
//! the keys typed reach the log. The GitHub token never reaches the page.
//! A session only reads: the service forwards GETs and GraphQL queries,
//! whatever the token may do, and writing takes a pasted token.
//!
//! Nothing a browser does changes the terminal: while the service holds
//! its foreground, it reads lines with the echo off, whether or not a
//! browser is waiting, and a browser that asks for a code only adds one to
//! a short list of pending codes (`Confirmation`).
//! See service/README.md, "Signing in locally".

use std::collections::VecDeque;
use std::io::{BufRead, IsTerminal, Read};
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State as Extract};
use axum::http::header::{
    ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HOST, HeaderName, IF_MODIFIED_SINCE,
    IF_NONE_MATCH, ORIGIN, USER_AGENT,
};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use rustix::termios::LocalModes;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::oneshot;
use tokio::time::Instant;

use crate::token::TokenSource;

/// Where the page sends what it would send to api.github.com.
pub const PREFIX: &str = "/api/github";

/// Where the page trades the link's secret for a session secret, and
/// checks it (`POST`) or ends it (`DELETE`).
pub const CHECK_PATH: &str = "/api/session";

/// The start link's fragment holds the secret after this; a fragment is
/// never sent to a server or in a Referer.
pub const LINK_FRAGMENT: &str = "#session=";

/// On every answer from this route, so the page can tell it from a
/// deployment's 404 for a route it doesn't have.
pub const MARK_HEADER: &str = "x-control-app-session";

/// Bytes of randomness in the secret, which is hex-encoded.
const SECRET_BYTES: usize = 32;

/// Bytes of randomness in a sign-in code, which is hex-encoded.
const CODE_BYTES: usize = 6;

const MAX_SESSIONS: usize = 8;

/// A session its browser hasn't used for this long ends, so lost browser
/// profiles don't hold every slot until a restart.
const SESSION_IDLE: Duration = Duration::from_secs(12 * 60 * 60);

/// A sign-in code is good for this long, and for one use.
const CODE_LIFETIME: Duration = Duration::from_secs(120);

/// Sign-in codes pending at once; a new one drops the oldest.
const MAX_CODES: usize = 8;

/// At most one new code this often, so whoever else has the link needs
/// `MAX_CODES` times this to push out the code a browser shows.
const CODE_INTERVAL: Duration = Duration::from_secs(5);

/// The ticket a browser waits for its confirmation with.
const SIGN_IN_TICKET: &str = "x-control-app-sign-in";

/// How often the terminal reader tries again while the service runs in
/// the background of a job-control shell.
const BACKGROUND_RETRY: Duration = Duration::from_secs(1);

/// A request body larger than any comment, review or GraphQL query the
/// page sends.
const MAX_REQUEST_BODY: usize = 1024 * 1024;

/// Give up on a request GitHub hasn't answered, body included, in this long.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// Refuse a request whose body hasn't arrived in this long, so one admitted
/// before Sign out can't finish much later.
const BODY_TIMEOUT: Duration = Duration::from_secs(10);

/// Redirects followed within the API's own host, as for a renamed
/// repository; one elsewhere (a log download) is not followed.
const MAX_REDIRECTS: usize = 5;

/// What the page may send along. Cookies and the like stay here.
const REQUEST_HEADERS: [HeaderName; 4] = [ACCEPT, CONTENT_TYPE, IF_NONE_MATCH, IF_MODIFIED_SINCE];

const API_VERSION_HEADER: &str = "x-github-api-version";

/// GitHub's GraphQL endpoint, below the API's root.
const GRAPHQL: &str = "/graphql";

/// What the page reads of GitHub's answer: the body's type, the cache
/// validators, pagination, and the rate limits and token scopes it tracks.
const RESPONSE_HEADERS: [&str; 11] = [
    "content-type",
    "etag",
    "last-modified",
    "link",
    "retry-after",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
    "x-ratelimit-used",
    "x-ratelimit-resource",
    "x-oauth-scopes",
];

const METHODS: [Method; 5] = [
    Method::GET,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
];

/// A sign-in the terminal has yet to confirm: the code its browser shows,
/// and the ticket only that browser holds, which it waits with.
struct Waiting {
    code: String,
    ticket: String,
    expires: Instant,
    /// Until the operator types the code.
    answer: Option<oneshot::Sender<()>>,
    /// Until the browser waits with its ticket.
    accepted: Option<oneshot::Receiver<()>>,
}

#[derive(Default)]
struct Pending {
    closed: bool,
    /// Oldest first.
    waiting: VecDeque<Waiting>,
    /// When the last code was issued.
    issued: Option<Instant>,
}

impl Pending {
    /// The sign-ins whose codes haven't expired.
    fn live(&mut self) -> &mut VecDeque<Waiting> {
        let now = Instant::now();
        self.waiting.retain(|w| w.expires > now);
        &mut self.waiting
    }
}

/// How a sign-in failed, as the browser is told.
type Refused = (StatusCode, &'static str);

/// What became of a line typed at the terminal.
#[derive(Debug, PartialEq)]
enum Typed {
    Approved,
    Ignored,
    NoMatch,
}

/// The sign-ins waiting for their codes, from their start until their
/// browsers have their sessions. A code approves only the sign-in it was
/// issued for; a line that matches none is discarded, not saved for the
/// next one.
pub struct Confirmation {
    pending: Mutex<Pending>,
    /// The terminal codes are typed into; none in tests, which type them.
    terminal: Option<Terminal>,
}

impl Confirmation {
    fn new(terminal: Option<Terminal>) -> Self {
        Self {
            pending: Mutex::new(Pending::default()),
            terminal,
        }
    }

    /// Read codes from the terminal on stdin, whose foreground the service
    /// holds.
    pub fn terminal() -> Result<Arc<Self>> {
        let saved = rustix::termios::tcgetattr(std::io::stdin())
            .context("reading the terminal's settings")?
            .local_modes;
        let confirmation = Arc::new(Self::new(Some(Terminal {
            saved,
            echo: Mutex::default(),
        })));
        let mut stop = signal(SignalKind::from_raw(libc::SIGTSTP)).context("handling ^Z")?;
        let mut resume = signal(SignalKind::from_raw(libc::SIGCONT)).context("handling SIGCONT")?;
        let jobs = confirmation.clone();
        tokio::spawn(async move {
            let Some(terminal) = &jobs.terminal else {
                return;
            };
            loop {
                tokio::select! {
                    Some(()) = stop.recv() => terminal.suspend(),
                    Some(()) = resume.recv() => {
                        terminal.settle();
                    }
                    else => break,
                }
            }
        });
        let input = confirmation.clone();
        // Don't use Tokio's blocking pool: an idle terminal must not make
        // the runtime wait for a read to finish on shutdown.
        std::thread::Builder::new()
            .name("local-sign-in".into())
            .spawn(move || input.read_terminal())
            .context("starting the terminal sign-in reader")?;
        Ok(confirmation)
    }

    /// Read lines with the echo off while the service holds the terminal's
    /// foreground, and none while it doesn't, until the input ends.
    fn read_terminal(&self) {
        let Some(terminal) = &self.terminal else {
            return;
        };
        block_sigttin();
        let mut line = Vec::new();
        while !self.pending.lock().unwrap().closed {
            if !terminal.settle() {
                std::thread::sleep(BACKGROUND_RETRY);
                continue;
            }
            line.clear();
            match std::io::stdin().lock().read_until(b'\n', &mut line) {
                Ok(0) => break,
                Ok(_) => match self.typed(&String::from_utf8_lossy(&line)) {
                    Typed::Approved => {
                        println!("control-app: signed in the browser that showed that code")
                    }
                    Typed::NoMatch => println!(
                        "control-app: no browser is waiting for that code; type the code your browser shows"
                    ),
                    Typed::Ignored => {}
                },
                // Put in the background, where the read fails instead of
                // stopping the service; the next turn turns the echo on.
                Err(e) if e.raw_os_error() == Some(libc::EIO) => {}
                Err(_) => break,
            }
        }
        self.close();
    }

    /// Approve the sign-in whose code `line` is.
    fn typed(&self, line: &str) -> Typed {
        let typed = line.trim().to_ascii_lowercase();
        if typed.is_empty() {
            return Typed::Ignored;
        }
        let mut pending = self.pending.lock().unwrap();
        let Some(answer) = pending
            .live()
            .iter_mut()
            .find(|w| same(typed.as_bytes(), &w.code))
            .and_then(|w| w.answer.take())
        else {
            return Typed::NoMatch;
        };
        let _ = answer.send(());
        Typed::Approved
    }

    /// End every sign-in and give the terminal its echo back.
    pub fn close(&self) {
        let mut pending = self.pending.lock().unwrap();
        pending.closed = true;
        pending.waiting.clear();
        drop(pending);
        if let Some(terminal) = &self.terminal {
            terminal.close();
        }
    }

    fn unavailable() -> Refused {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "terminal confirmation is unavailable",
        )
    }

    /// Start a sign-in: the code for the browser to show, and the ticket it
    /// waits with. It adds a pending code, at most one every
    /// `CODE_INTERVAL`, and drops the oldest of `MAX_CODES`.
    fn start(&self) -> Result<(String, String), Refused> {
        let failed = |e: anyhow::Error| {
            println!("control-app: local session: {e:#}");
            (StatusCode::INTERNAL_SERVER_ERROR, "no sign-in code")
        };
        let ticket = random_secret().map_err(failed)?;
        let mut pending = self.pending.lock().unwrap();
        if pending.closed {
            return Err(Self::unavailable());
        }
        let now = Instant::now();
        if pending
            .issued
            .is_some_and(|issued| now.duration_since(issued) < CODE_INTERVAL)
        {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "another sign-in just started; open the start link again in a few seconds",
            ));
        }
        // Each pending code approves only its own sign-in.
        let code = loop {
            let code = random_hex(CODE_BYTES).map_err(failed)?;
            if !pending.live().iter().any(|w| w.code == code) {
                break code;
            }
        };
        if pending.live().len() >= MAX_CODES {
            pending.waiting.pop_front();
        }
        let (answer, accepted) = oneshot::channel();
        pending.issued = Some(now);
        pending.waiting.push_back(Waiting {
            code: code.clone(),
            ticket: ticket.clone(),
            expires: now + CODE_LIFETIME,
            answer: Some(answer),
            accepted: Some(accepted),
        });
        Ok((code, ticket))
    }

    /// End the sign-in `ticket` started.
    fn end(&self, ticket: &str) {
        self.pending
            .lock()
            .unwrap()
            .waiting
            .retain(|w| w.ticket != ticket);
    }

    /// Wait for the terminal to approve the sign-in `ticket` started, which
    /// ends with this wait.
    async fn wait(&self, ticket: &[u8]) -> Result<(), Refused> {
        struct End<'a>(&'a Confirmation, String);
        impl Drop for End<'_> {
            fn drop(&mut self) {
                self.0.end(&self.1);
            }
        }

        let ended = (
            StatusCode::REQUEST_TIMEOUT,
            "this sign-in's code has expired; open the start link to try again",
        );
        let (accepted, expires, _end) = {
            let mut pending = self.pending.lock().unwrap();
            if pending.closed {
                return Err(Self::unavailable());
            }
            let Some((accepted, expires, ticket)) = pending
                .live()
                .iter_mut()
                .find(|w| same(ticket, &w.ticket))
                .and_then(|w| Some((w.accepted.take()?, w.expires, w.ticket.clone())))
            else {
                return Err(ended);
            };
            (accepted, expires, End(self, ticket))
        };
        match tokio::time::timeout_at(expires, accepted).await {
            Ok(Ok(())) => Ok(()),
            _ if self.pending.lock().unwrap().closed => Err(Self::unavailable()),
            _ => Err(ended),
        }
    }
}

/// Closes its confirmation when dropped.
pub struct Closing(pub Arc<Confirmation>);

impl Drop for Closing {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// Whether the echo is off, and what keeps it on.
#[derive(Default)]
struct Echo {
    quiet: bool,
    /// Between ^Z and the service's next turn in the foreground.
    suspended: bool,
    closed: bool,
    /// A failure to change the echo was reported; until the next success,
    /// don't repeat it every `BACKGROUND_RETRY`.
    warned: bool,
}

/// The terminal sign-in codes are typed into. Its echo is off exactly while
/// the service holds its foreground and runs.
struct Terminal {
    saved: LocalModes,
    echo: Mutex<Echo>,
}

impl Terminal {
    /// Turn the echo off if the service holds the terminal's foreground,
    /// and back on otherwise; whether it is off.
    fn settle(&self) -> bool {
        let mut echo = self.echo.lock().unwrap();
        let quiet = !echo.closed && !echo.suspended && stdin_in_foreground();
        if quiet != echo.quiet {
            match set_echo(self.saved, quiet) {
                Ok(()) => {
                    echo.quiet = quiet;
                    echo.warned = false;
                }
                Err(e) if !echo.warned => {
                    echo.warned = true;
                    if quiet {
                        println!(
                            "control-app: turning the terminal's echo off: {e}; sign-in codes can't be typed"
                        );
                    } else {
                        println!(
                            "control-app: turning the terminal's echo back on: {e}; run `stty echo` to restore it"
                        );
                    }
                }
                Err(_) => {}
            }
        }
        echo.quiet
    }

    /// Stop for ^Z with the echo on, as the shell expects, and settle it
    /// again once continued, in the foreground or not.
    fn suspend(&self) {
        self.echo.lock().unwrap().suspended = true;
        self.settle();
        // SAFETY: kill only sends a signal; stopping is what ^Z asked for.
        unsafe { libc::kill(libc::getpid(), libc::SIGSTOP) };
        self.echo.lock().unwrap().suspended = false;
        self.settle();
    }

    fn close(&self) {
        self.echo.lock().unwrap().closed = true;
        self.settle();
    }
}

/// Whether stdin is a terminal whose foreground this process holds: started
/// in the background of a job-control shell, it doesn't, and offers no
/// sign-in.
pub fn stdin_in_foreground() -> bool {
    let stdin = std::io::stdin();
    stdin.is_terminal()
        && rustix::termios::tcgetpgrp(&stdin).is_ok_and(|pgrp| pgrp == rustix::process::getpgrp())
}

/// A session the terminal approved, and when its browser last used it.
struct Held {
    secret: String,
    used: Instant,
}

pub struct Session {
    link: String,
    sessions: Mutex<Vec<Held>>,
    confirmation: Arc<Confirmation>,
    token: Arc<TokenSource>,
    http: reqwest::Client,
    root: reqwest::Url,
}

/// `len` random bytes, hex-encoded.
fn random_hex(len: usize) -> Result<String> {
    let mut bytes = vec![0; len];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .context("reading /dev/urandom for a secret")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn random_secret() -> Result<String> {
    random_hex(SECRET_BYTES)
}

/// Change the calling thread's mask of `signal` (`how` is SIG_BLOCK or
/// SIG_UNBLOCK); whether it was blocked before.
fn mask(how: libc::c_int, signal: libc::c_int) -> bool {
    // SAFETY: the sets are initialized by sigemptyset or written by
    // pthread_sigmask before use, which only changes this thread's mask.
    unsafe {
        let mut set = std::mem::zeroed();
        let mut old = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, signal);
        libc::pthread_sigmask(how, &set, &mut old);
        libc::sigismember(&old, signal) == 1
    }
}

/// Block SIGTTIN in the calling thread. A terminal read from the background
/// then fails with EIO, where it would otherwise stop the whole service.
fn block_sigttin() {
    mask(libc::SIG_BLOCK, libc::SIGTTIN);
}

/// Turn the terminal's echo off, keeping the newline so the operator sees
/// Enter land, or back to its `saved` modes.
fn set_echo(saved: LocalModes, quiet: bool) -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let mut attrs = rustix::termios::tcgetattr(&stdin)?;
    attrs
        .local_modes
        .set(LocalModes::ECHO, !quiet && saved.contains(LocalModes::ECHO));
    attrs.local_modes.set(
        LocalModes::ECHONL,
        quiet || saved.contains(LocalModes::ECHONL),
    );
    // Put in the background since, the change would otherwise stop the service.
    let blocked = mask(libc::SIG_BLOCK, libc::SIGTTOU);
    let set = rustix::termios::tcsetattr(&stdin, rustix::termios::OptionalActions::Now, &attrs);
    if !blocked {
        mask(libc::SIG_UNBLOCK, libc::SIGTTOU);
    }
    Ok(set?)
}

/// The request's bearer token, or nothing.
fn bearer(headers: &HeaderMap) -> &[u8] {
    headers
        .get(AUTHORIZATION)
        .and_then(|v| v.as_bytes().strip_prefix(b"Bearer "))
        .unwrap_or_default()
}

/// Whether the page's request only reads: a GET with no body outside
/// GraphQL, or a GraphQL query with no mutation in it and nothing in the
/// URL's query. Anything else is a write. This refuses more than api.ts
/// counts as a write, never less.
fn reads(method: &Method, path: &str, query: Option<&str>, body: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct GraphQl {
        query: String,
    }
    if method == Method::GET {
        return path != GRAPHQL && body.is_empty();
    }
    if method != Method::POST || path != GRAPHQL || query.is_some() {
        return false;
    }
    // A repeated `query` fails here, rather than leaving GitHub to pick one.
    let Ok(GraphQl { query }) = serde_json::from_slice(body) else {
        return false;
    };
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    query
        .trim_start()
        .strip_prefix("query")
        .is_some_and(|rest| !rest.starts_with(word))
        && !query
            .split(|c: char| !word(c))
            .any(|w| w == "mutation" || w == "subscription")
}

/// Whether `given` is `secret`, compared in constant time.
fn same(given: &[u8], secret: &str) -> bool {
    given.len() == secret.len()
        && given
            .iter()
            .zip(secret.as_bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

impl Session {
    /// A session with a fresh link secret, for the API at `root`.
    pub fn new(
        token: Arc<TokenSource>,
        root: &str,
        confirmation: Arc<Confirmation>,
    ) -> Result<Self> {
        Self::with_secret(token, root, random_secret()?, confirmation)
    }

    fn with_secret(
        token: Arc<TokenSource>,
        root: &str,
        link: String,
        confirmation: Arc<Confirmation>,
    ) -> Result<Self> {
        let root = reqwest::Url::parse(root.trim_end_matches('/'))
            .with_context(|| format!("{root} is not a URL"))?;
        ensure!(root.host_str().is_some(), "{root} names no host");
        let origin = root.origin();
        let policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() < MAX_REDIRECTS && attempt.url().origin() == origin {
                attempt.follow()
            } else {
                attempt.stop()
            }
        });
        let http = crate::github::http_builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(policy)
            .build()
            .context("building the HTTP client")?;
        Ok(Self {
            link,
            sessions: Mutex::new(Vec::new()),
            confirmation,
            token,
            http,
            root,
        })
    }

    /// The link to print at start: `base` with the link's secret in its
    /// fragment.
    pub fn link(&self, base: &str) -> String {
        format!("{base}/{LINK_FRAGMENT}{}", self.link)
    }

    pub fn router(self: Arc<Self>) -> Router {
        Router::new()
            .route(&format!("{PREFIX}/{{*path}}"), any(proxy))
            .route(CHECK_PATH, post(check).delete(revoke))
            .with_state(self)
    }

    /// A refusal unless `req` comes from this app's own page on this
    /// machine.
    /// Another site's page can't send an Authorization header here without
    /// a CORS preflight, which this never answers; refuse it anyway.
    fn refuse(&self, req: &Request) -> Option<Response> {
        let header = |name: &str| req.headers().get(name).and_then(|v| v.to_str().ok());
        let host = header(HOST.as_str()).unwrap_or("");
        let name = crate::server::host_name(host);
        let loopback = name.eq_ignore_ascii_case("localhost")
            || name.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !loopback {
            return Some(refusal(
                StatusCode::FORBIDDEN,
                "the local session answers only on localhost",
            ));
        }
        let same_site = header("sec-fetch-site").is_none_or(|s| s == "same-origin" || s == "none");
        let same_origin = match header(ORIGIN.as_str()) {
            Some(origin) => origin == format!("http://{host}"),
            None => req.method() == Method::GET,
        };
        if !same_site || !same_origin {
            return Some(refusal(
                StatusCode::FORBIDDEN,
                "only this app's own page may call GitHub here",
            ));
        }
        None
    }

    /// The sessions still in use.
    fn held(&self) -> MutexGuard<'_, Vec<Held>> {
        let mut sessions = self.sessions.lock().unwrap();
        let now = Instant::now();
        sessions.retain(|s| now.duration_since(s.used) < SESSION_IDLE);
        sessions
    }

    /// Admit `headers` that carry a session secret, which counts as a use;
    /// the link's is not enough.
    fn admit(&self, headers: &HeaderMap) -> bool {
        let mut held = self.held();
        let Some(session) = held.iter_mut().find(|s| same(bearer(headers), &s.secret)) else {
            return false;
        };
        session.used = Instant::now();
        true
    }
}

/// The session's end, as the page is told on a 401.
const ENDED: &str = "this page's session has ended; open the link control-app printed at start";

/// A write, as the page is told on a 403.
const READ_ONLY: &str = "a local session only reads; sign out and paste a token to write";

/// A session secret gets a 204. The link's secret starts a sign-in, with a
/// 202 that gives the code to show and the ticket to wait with; with that
/// ticket, it waits for the terminal's confirmation and then gets a
/// session. A code typed from someone else's screen or log approves only
/// the sign-in it was issued for, whose ticket they don't have.
async fn check(Extract(session): Extract<Arc<Session>>, req: Request) -> Response {
    if let Some(refused) = session.refuse(&req) {
        return refused;
    }
    if session.admit(req.headers()) {
        return no_content();
    }
    if !same(bearer(req.headers()), &session.link) {
        return refusal(StatusCode::UNAUTHORIZED, ENDED);
    }
    let headers = [
        (CACHE_CONTROL, "no-store"),
        (HeaderName::from_static(MARK_HEADER), "1"),
    ];
    let full = || {
        refusal(
            StatusCode::TOO_MANY_REQUESTS,
            "all local sessions are in use; sign one out first",
        )
    };
    let Some(ticket) = req.headers().get(SIGN_IN_TICKET) else {
        if session.held().len() >= MAX_SESSIONS {
            return full();
        }
        return match session.confirmation.start() {
            Ok((code, ticket)) => (
                StatusCode::ACCEPTED,
                headers,
                axum::Json(serde_json::json!({ "code": code, "ticket": ticket })),
            )
                .into_response(),
            Err((status, message)) => refusal(status, message),
        };
    };
    if let Err((status, message)) = session.confirmation.wait(ticket.as_bytes()).await {
        return refusal(status, message);
    }
    let fresh = match random_secret() {
        Ok(fresh) => fresh,
        Err(e) => {
            println!("control-app: local session: {e:#}");
            return refusal(StatusCode::INTERNAL_SERVER_ERROR, "no session secret");
        }
    };
    {
        // The previous sign-in may have taken the last slot since this one started.
        let mut held = session.held();
        if held.len() >= MAX_SESSIONS {
            return full();
        }
        held.push(Held {
            secret: fresh.clone(),
            used: Instant::now(),
        });
    }
    (headers, axum::Json(serde_json::json!({ "session": fresh }))).into_response()
}

async fn revoke(Extract(session): Extract<Arc<Session>>, req: Request) -> Response {
    if let Some(refused) = session.refuse(&req) {
        return refused;
    }
    let mut sessions = session.held();
    if let Some(i) = sessions
        .iter()
        .position(|s| same(bearer(req.headers()), &s.secret))
    {
        sessions.swap_remove(i);
        no_content()
    } else {
        refusal(StatusCode::UNAUTHORIZED, ENDED)
    }
}

fn no_content() -> Response {
    (
        StatusCode::NO_CONTENT,
        [
            (CACHE_CONTROL, "no-store"),
            (HeaderName::from_static(MARK_HEADER), "1"),
        ],
    )
        .into_response()
}

fn refusal(status: StatusCode, message: &str) -> Response {
    let body = serde_json::json!({ "message": format!("control-app: {message}") });
    (
        status,
        [
            (CACHE_CONTROL, "no-store"),
            (HeaderName::from_static(MARK_HEADER), "1"),
        ],
        axum::Json(body),
    )
        .into_response()
}

/// Send the page's read on to GitHub with the service's token, and stream
/// the answer back.
async fn proxy(Extract(session): Extract<Arc<Session>>, req: Request) -> Response {
    if let Some(refused) = session.refuse(&req) {
        return refused;
    }
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let rest = parts
        .uri
        .path()
        .strip_prefix(PREFIX)
        .unwrap_or_default()
        .to_owned();
    if !METHODS.contains(&method) {
        return refusal(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    if !session.admit(&parts.headers) {
        return refusal(StatusCode::UNAUTHORIZED, ENDED);
    }
    // Refuse a write before reading its body.
    let query = parts.uri.query();
    let may_read = match method {
        Method::GET => rest != GRAPHQL,
        Method::POST => rest == GRAPHQL && query.is_none(),
        _ => false,
    };
    if !may_read {
        return refusal(StatusCode::FORBIDDEN, READ_ONLY);
    }
    let mut url = session.root.clone();
    let path = format!("{}{rest}", session.root.path().trim_end_matches('/'));
    url.set_path(&path);
    url.set_query(query);
    // The checks above judged `rest`; send nothing the URL rewrote into
    // another path, such as one with dot segments.
    if url.origin() != session.root.origin() || url.path() != path {
        return refusal(StatusCode::BAD_REQUEST, "not a GitHub API path");
    }
    let mut upstream = session.http.request(method.clone(), url);
    // GraphQL gets the JSON body that told a read from a write, read as JSON.
    let graphql = rest == GRAPHQL;
    if graphql {
        upstream = upstream.header(CONTENT_TYPE, "application/json");
    }
    for name in REQUEST_HEADERS
        .iter()
        .filter(|&name| !(graphql && name == CONTENT_TYPE))
        .chain(std::iter::once(&HeaderName::from_static(
            API_VERSION_HEADER,
        )))
    {
        if let Some(value) = parts.headers.get(name) {
            upstream = upstream.header(name, value);
        }
    }
    let body = match tokio::time::timeout(BODY_TIMEOUT, to_bytes(body, MAX_REQUEST_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => {
            return refusal(
                StatusCode::PAYLOAD_TOO_LARGE,
                &format!("request bodies are limited to {MAX_REQUEST_BODY} bytes"),
            );
        }
        Err(_) => {
            return refusal(
                StatusCode::REQUEST_TIMEOUT,
                "the request's body took too long to arrive",
            );
        }
    };
    if !reads(&method, &rest, query, &body) {
        return refusal(StatusCode::FORBIDDEN, READ_ONLY);
    }
    let token = match session.token.token().await {
        Ok(token) => token,
        Err(e) => {
            println!("control-app: GitHub proxy: {e:#}");
            return refusal(StatusCode::BAD_GATEWAY, "no GitHub token");
        }
    };
    // Sign out may have ended the session while the body or token arrived.
    if !session.admit(&parts.headers) {
        return refusal(StatusCode::UNAUTHORIZED, ENDED);
    }
    let sent = upstream
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(USER_AGENT, "control-app")
        .body(body)
        .send()
        .await;
    let answer = match sent {
        Ok(answer) => answer,
        Err(e) => {
            // reqwest's error names the URL, never the token.
            println!("control-app: GitHub proxy: {method} {rest}: {e}");
            return refusal(StatusCode::BAD_GATEWAY, "GitHub didn't answer");
        }
    };
    let mut response = Response::builder()
        .status(answer.status().as_u16())
        .header(CACHE_CONTROL, "no-store")
        .header(MARK_HEADER, "1");
    for name in RESPONSE_HEADERS {
        for value in answer.headers().get_all(name) {
            response = response.header(name, value.as_bytes());
        }
    }
    let chunks = futures_util::stream::unfold(Some(answer), |answer| async move {
        let mut answer = answer?;
        match answer.chunk().await {
            Ok(Some(chunk)) => Some((Ok(chunk), Some(answer))),
            Ok(None) => None,
            // The page sees a cut-off body; there is nothing left to read.
            Err(e) => Some((Err(e), None)),
        }
    });
    response
        .body(Body::from_stream(chunks))
        .unwrap_or_else(|_| refusal(StatusCode::BAD_GATEWAY, "unreadable answer"))
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderMap;
    use axum::http::header::{ETAG, LINK};
    use axum::routing::get;
    use serde_json::Value;

    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const TOKEN: &str = "service-token-fixture";

    /// A confirmation without a terminal; tests type its codes.
    fn confirmation() -> Arc<Confirmation> {
        Arc::new(Confirmation::new(None))
    }

    /// A GitHub that echoes what it was sent, and redirects /moved
    /// within itself and /away elsewhere.
    async fn fake_github() -> String {
        async fn echo(method: Method, headers: HeaderMap, req: Request) -> Response {
            let uri = req.uri().to_string();
            let body = to_bytes(req.into_body(), usize::MAX).await.unwrap();
            let sent = |name: &str| headers.get(name).map(|v| v.to_str().unwrap().to_owned());
            if sent("if-none-match").as_deref() == Some("\"v1\"") {
                return (StatusCode::NOT_MODIFIED, [(ETAG, "\"v1\"")]).into_response();
            }
            let json = serde_json::json!({
                "method": method.as_str(),
                "uri": uri,
                "authorization": sent("authorization"),
                "cookie": sent("cookie"),
                "version": sent("x-github-api-version"),
                "body": String::from_utf8(body.to_vec()).unwrap(),
            });
            (
                [
                    (ETAG, "\"v1\""),
                    (LINK, "<https://api.github.com/x?page=2>; rel=\"next\""),
                    (HeaderName::from_static("x-ratelimit-remaining"), "4999"),
                    (HeaderName::from_static("set-cookie"), "session=github"),
                ],
                axum::Json(json),
            )
                .into_response()
        }
        let app = Router::new()
            .route(
                "/moved",
                get(|| async { axum::response::Redirect::temporary("/repos/o/r") }),
            )
            .route(
                "/away",
                get(|| async { axum::response::Redirect::temporary("http://elsewhere.invalid/") }),
            )
            .fallback(echo);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    /// The service, with only the local session's routes and its Host
    /// check, and the confirmation to type its codes into.
    async fn serve() -> (String, Arc<Confirmation>) {
        let confirm = confirmation();
        let session = Session::with_secret(
            Arc::new(TokenSource::Fixed(TOKEN.into())),
            &fake_github().await,
            SECRET.into(),
            confirm.clone(),
        )
        .unwrap();
        let (_, rx) = tokio::sync::watch::channel(Arc::new(crate::state::State::empty()));
        let app =
            crate::server::router_with_acp(rx, None, Vec::new(), None, Some(Arc::new(session)));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), confirm)
    }

    /// A client whose requests outlast the codes' lifetime, which tests
    /// let pass while a browser waits.
    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(2 * CODE_LIFETIME)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    /// `POST /api/session` from the page at `base`, with `secret`.
    fn session_request(
        http: &reqwest::Client,
        base: &str,
        secret: &str,
    ) -> reqwest::RequestBuilder {
        http.post(format!("{base}{CHECK_PATH}"))
            .bearer_auth(secret)
            .header(ORIGIN, base)
    }

    async fn post_check(http: &reqwest::Client, base: &str, secret: &str) -> reqwest::Response {
        session_request(http, base, secret).send().await.unwrap()
    }

    /// Start a sign-in with the link's secret.
    async fn post_start(http: &reqwest::Client, base: &str) -> reqwest::Response {
        post_check(http, base, SECRET).await
    }

    /// The code and ticket of a sign-in that started, after the previous
    /// one's `CODE_INTERVAL`.
    async fn start(http: &reqwest::Client, base: &str) -> (String, String) {
        advance(CODE_INTERVAL).await;
        let resp = post_start(http, base).await;
        assert_eq!(resp.status(), 202);
        assert_eq!(resp.headers()["cache-control"], "no-store");
        let body: Value = resp.json().await.unwrap();
        let code = body["code"].as_str().unwrap();
        let ticket = body["ticket"].as_str().unwrap();
        assert_eq!(code.len(), 2 * CODE_BYTES);
        assert_eq!(ticket.len(), 2 * SECRET_BYTES);
        (code.to_owned(), ticket.to_owned())
    }

    /// Wait with `ticket` for the terminal's confirmation.
    async fn post_wait(http: &reqwest::Client, base: &str, ticket: &str) -> reqwest::Response {
        session_request(http, base, SECRET)
            .header(SIGN_IN_TICKET, ticket)
            .send()
            .await
            .unwrap()
    }

    /// The session secret in a confirmed sign-in's answer.
    async fn session_of(resp: reqwest::Response) -> String {
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers()["cache-control"], "no-store");
        let body: Value = resp.json().await.unwrap();
        body["session"].as_str().unwrap().to_owned()
    }

    /// The session secret the link's buys, as the page trades it, once
    /// its code is typed.
    async fn exchange(http: &reqwest::Client, base: &str, confirm: &Confirmation) -> String {
        let (code, ticket) = start(http, base).await;
        assert_eq!(confirm.typed(&format!("{code}\n")), Typed::Approved);
        session_of(post_wait(http, base, &ticket).await).await
    }

    /// Wait with `ticket` in the background.
    fn spawn_wait(
        http: &reqwest::Client,
        base: &str,
        ticket: &str,
    ) -> tokio::task::JoinHandle<reqwest::Response> {
        let (http, base, ticket) = (http.clone(), base.to_owned(), ticket.to_owned());
        tokio::spawn(async move { post_wait(&http, &base, &ticket).await })
    }

    /// Let `by` pass for the service's timers.
    async fn advance(by: Duration) {
        tokio::time::pause();
        tokio::time::advance(by).await;
        tokio::time::resume();
    }

    #[test]
    fn secrets_differ_and_link_carries_one() {
        let token = Arc::new(TokenSource::Fixed(TOKEN.into()));
        let confirm = confirmation();
        let a = Session::new(token.clone(), "https://api.github.com", confirm.clone()).unwrap();
        let b = Session::new(token, "https://api.github.com", confirm).unwrap();
        assert_eq!(a.link.len(), 2 * SECRET_BYTES);
        assert!(a.link.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.link, b.link);
        let link = a.link("http://127.0.0.1:8080");
        assert_eq!(link, format!("http://127.0.0.1:8080/#session={}", a.link));
        assert!(!link.contains(TOKEN));
    }

    #[tokio::test]
    async fn a_code_approves_only_the_sign_in_it_was_issued_for() {
        let (base, confirm) = serve().await;
        let http = client();
        // Two browsers wait at once, each with its own code.
        let (first, first_ticket) = start(&http, &base).await;
        let (second, second_ticket) = start(&http, &base).await;
        assert_ne!(first, second);
        let first_trade = spawn_wait(&http, &base, &first_ticket);
        let second_trade = spawn_wait(&http, &base, &second_ticket);
        // Someone who read a code, but holds no ticket, gets nothing.
        let stolen = post_wait(&http, &base, &SECRET.replace('0', "1")).await;
        assert_eq!(stolen.status(), 408);
        // A plain Enter or another code approves nothing.
        for (wrong, typed) in [
            ("\n", Typed::Ignored),
            ("\r\n", Typed::Ignored),
            ("000000000002\n", Typed::NoMatch),
            ("0123\n", Typed::NoMatch),
        ] {
            assert_eq!(confirm.typed(wrong), typed, "{wrong:?}");
        }
        let typed = format!("  {}\r\n", second.to_ascii_uppercase());
        assert_eq!(confirm.typed(&typed), Typed::Approved);
        session_of(second_trade.await.unwrap()).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!first_trade.is_finished());
        // A code approves once, and its ticket bought its one session.
        assert_eq!(confirm.typed(&format!("{second}\n")), Typed::NoMatch);
        assert_eq!(post_wait(&http, &base, &second_ticket).await.status(), 408);

        confirm.close();
        assert_eq!(first_trade.await.unwrap().status(), 503);
        assert_eq!(confirm.typed(&format!("{first}\n")), Typed::NoMatch);
        assert_eq!(post_start(&http, &base).await.status(), 503);
    }

    #[tokio::test]
    async fn codes_are_rate_limited_and_bounded() {
        let (base, confirm) = serve().await;
        let http = client();
        let (oldest, ticket) = start(&http, &base).await;
        let dropped = spawn_wait(&http, &base, &ticket);
        let soon = post_start(&http, &base).await;
        assert_eq!(soon.status(), 429);
        assert!(soon.text().await.unwrap().contains("just started"));
        let mut newest = None;
        for _ in 0..MAX_CODES {
            newest = Some(start(&http, &base).await);
        }
        // The newest code pushed out the oldest.
        assert_eq!(dropped.await.unwrap().status(), 408);
        assert_eq!(confirm.typed(&format!("{oldest}\n")), Typed::NoMatch);
        let (code, ticket) = newest.unwrap();
        assert_eq!(confirm.typed(&format!("{code}\n")), Typed::Approved);
        session_of(post_wait(&http, &base, &ticket).await).await;
    }

    #[tokio::test]
    async fn a_code_typed_before_its_browser_waits_still_counts() {
        let (base, confirm) = serve().await;
        let http = client();
        exchange(&http, &base, &confirm).await;
    }

    #[tokio::test]
    async fn an_expired_sign_in_approves_nothing() {
        let (base, confirm) = serve().await;
        let http = client();
        // Whether or not its browser waits, a sign-in ends on time.
        for wait in [true, false] {
            let (code, ticket) = start(&http, &base).await;
            let trade = wait.then(|| spawn_wait(&http, &base, &ticket));
            tokio::time::sleep(Duration::from_millis(50)).await;
            advance(CODE_LIFETIME).await;
            if let Some(trade) = trade {
                assert_eq!(trade.await.unwrap().status(), 408);
            }
            assert_eq!(post_wait(&http, &base, &ticket).await.status(), 408);

            // The expired code, typed late, must not approve the next sign-in.
            let (fresh, next) = start(&http, &base).await;
            assert_ne!(fresh, code);
            assert_eq!(confirm.typed(&format!("{code}\n")), Typed::NoMatch);
            assert_eq!(confirm.typed(&format!("{fresh}\n")), Typed::Approved);
            session_of(post_wait(&http, &base, &next).await).await;
        }
    }

    #[tokio::test]
    async fn a_browser_that_stops_waiting_ends_its_sign_in() {
        let (base, confirm) = serve().await;
        let http = client();
        let (code, ticket) = start(&http, &base).await;
        let trade = spawn_wait(&http, &base, &ticket);
        tokio::time::sleep(Duration::from_millis(50)).await;
        trade.abort();
        let _ = trade.await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(confirm.typed(&format!("{code}\n")), Typed::NoMatch);
        start(&http, &base).await;
    }

    #[tokio::test]
    async fn idle_sessions_end() {
        let (base, confirm) = serve().await;
        let http = client();
        let mut sessions = Vec::new();
        for _ in 0..MAX_SESSIONS {
            sessions.push(exchange(&http, &base, &confirm).await);
        }
        advance(CODE_INTERVAL).await;
        assert_eq!(post_start(&http, &base).await.status(), 429);
        advance(SESSION_IDLE / 2).await;
        assert_eq!(post_check(&http, &base, &sessions[0]).await.status(), 204);
        advance(SESSION_IDLE / 2).await;
        assert_eq!(post_check(&http, &base, &sessions[0]).await.status(), 204);
        assert_eq!(post_check(&http, &base, &sessions[1]).await.status(), 401);
        exchange(&http, &base, &confirm).await;
    }

    #[tokio::test]
    async fn sessions_are_distinct_bounded_and_revocable() {
        let (base, confirm) = serve().await;
        let http = client();
        let mut sessions = std::collections::HashSet::new();
        for _ in 0..MAX_SESSIONS {
            let fresh = exchange(&http, &base, &confirm).await;
            assert_ne!(fresh, SECRET);
            assert_eq!(fresh.len(), 2 * SECRET_BYTES);
            assert_eq!(post_check(&http, &base, &fresh).await.status(), 204);
            assert!(sessions.insert(fresh));
        }
        assert_eq!(post_start(&http, &base).await.status(), 429);
        let ended = sessions.iter().next().unwrap();
        for (origin, secret, status) in [
            ("http://evil.example", ended.as_str(), 403),
            (&base, SECRET, 401),
            (&base, ended, 204),
            (&base, ended, 401),
        ] {
            let res = http
                .delete(format!("{base}{CHECK_PATH}"))
                .bearer_auth(secret)
                .header(ORIGIN, origin)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), status, "DELETE from {origin}");
            assert_eq!(res.headers()[MARK_HEADER], "1");
        }
        assert_eq!(post_check(&http, &base, ended).await.status(), 401);
        assert_eq!(
            http.get(format!("{base}{PREFIX}/user"))
                .bearer_auth(ended)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        for held in sessions.iter().filter(|s| *s != ended) {
            assert_eq!(post_check(&http, &base, held).await.status(), 204);
        }
        assert!(!sessions.contains(&exchange(&http, &base, &confirm).await));
    }

    #[tokio::test]
    async fn admits_only_this_page_with_the_secret() {
        let (base, confirm) = serve().await;
        let http = client();
        let port = base.rsplit_once(':').unwrap().1;
        let session = exchange(&http, &base, &confirm).await;
        let secret = format!("Bearer {session}");
        let link = format!("Bearer {SECRET}");
        let flipped = if session.starts_with('0') { "1" } else { "0" };
        let wrong = format!("Bearer {flipped}{}", &session[1..]);
        let token = format!("Bearer {TOKEN}");
        let localhost = format!("localhost:{port}");
        let ipv6 = format!("[::1]:{port}");
        let lan = format!("10.0.0.2:{port}");
        let other_port = format!("http://127.0.0.1:{}", port.parse::<u16>().unwrap() ^ 1);
        let api = format!("{PREFIX}/user");
        let graphql = format!("{PREFIX}/graphql");
        let check = CHECK_PATH.to_owned();
        let auth = |value: &str| ("authorization", value.to_owned());
        let origin = |value: &str| ("origin", value.to_owned());
        let host = |value: &str| ("host", value.to_owned());
        let fetch_site = |value: &str| ("sec-fetch-site", value.to_owned());
        let cases = [
            (Method::GET, &api, vec![], 401),
            (Method::GET, &api, vec![auth(&wrong)], 401),
            (Method::GET, &api, vec![auth(&token)], 401),
            (Method::GET, &api, vec![auth(&session)], 401),
            (Method::GET, &api, vec![auth(&link), origin(&base)], 401),
            (Method::GET, &api, vec![auth(&secret)], 200),
            (
                Method::GET,
                &api,
                vec![auth(&secret), host(&localhost)],
                200,
            ),
            (Method::GET, &api, vec![auth(&secret), host(&ipv6)], 200),
            // Plain HTTP over a network, even to this service's own address.
            (Method::GET, &api, vec![auth(&secret), host(&lan)], 403),
            // Another site's page, even one that somehow had the secret.
            (
                Method::GET,
                &api,
                vec![auth(&secret), fetch_site("cross-site")],
                403,
            ),
            (
                Method::GET,
                &api,
                vec![auth(&secret), fetch_site("same-origin")],
                200,
            ),
            (Method::GET, &api, vec![auth(&secret), origin(&base)], 200),
            (
                Method::GET,
                &api,
                vec![auth(&secret), origin("http://evil.example")],
                403,
            ),
            (
                Method::GET,
                &api,
                vec![auth(&secret), origin(&other_port)],
                403,
            ),
            (Method::POST, &graphql, vec![auth(&secret)], 403),
            // Not a GraphQL query, so a write.
            (
                Method::POST,
                &graphql,
                vec![auth(&secret), origin(&base)],
                403,
            ),
            (Method::HEAD, &api, vec![auth(&secret), origin(&base)], 405),
            (
                Method::POST,
                &check,
                vec![auth(&secret), origin(&base)],
                204,
            ),
            (Method::POST, &check, vec![origin(&base)], 401),
            (Method::POST, &check, vec![auth(&wrong), origin(&base)], 401),
            (Method::POST, &check, vec![auth(&link), origin(&base)], 202),
            (
                Method::POST,
                &check,
                vec![auth(&link), origin("http://evil.example")],
                403,
            ),
            (Method::POST, &check, vec![auth(&secret)], 403),
            (
                Method::POST,
                &check,
                vec![auth(&secret), origin("http://evil.example")],
                403,
            ),
        ];
        // For the case that starts a sign-in.
        advance(CODE_INTERVAL).await;
        for (method, path, headers, status) in cases {
            let what = format!("{method} {path} {headers:?}");
            let mut req = http.request(method, format!("{base}{path}"));
            for (name, value) in headers {
                req = req.header(name, value);
            }
            let resp = req.send().await.unwrap();
            assert_eq!(resp.status(), status, "{what}");
            assert_eq!(resp.headers()[MARK_HEADER], "1", "{what}");
            if status == 401 {
                let body: Value = resp.json().await.unwrap();
                assert!(
                    body["message"].as_str().unwrap().contains("open the link"),
                    "{what}: {body}"
                );
            }
        }
        // DNS rebinding: the existing Host check covers this route too.
        let rebound = http
            .get(format!("{base}{api}"))
            .header("authorization", &secret)
            .header("host", "evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(rebound.status(), 403);
    }

    #[tokio::test]
    async fn forwards_with_the_service_token() {
        let (base, confirm) = serve().await;
        let http = client();
        let auth = format!("Bearer {}", exchange(&http, &base, &confirm).await);
        let resp = http
            .get(format!("{base}{PREFIX}/repos/o/r/pulls?state=open&page=2"))
            .header(AUTHORIZATION, &auth)
            .header("sec-fetch-site", "same-origin")
            .header("x-github-api-version", "2022-11-28")
            .header("cookie", "browser=yes")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let headers = resp.headers().clone();
        assert_eq!(headers["etag"], "\"v1\"");
        assert_eq!(headers["x-ratelimit-remaining"], "4999");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(headers[MARK_HEADER], "1");
        assert!(headers["link"].to_str().unwrap().contains("rel=\"next\""));
        assert!(headers.get("set-cookie").is_none());
        let echo: Value = resp.json().await.unwrap();
        assert_eq!(echo["method"], "GET");
        assert_eq!(echo["uri"], "/repos/o/r/pulls?state=open&page=2");
        assert_eq!(echo["authorization"], format!("Bearer {TOKEN}"));
        assert_eq!(echo["cookie"], Value::Null);
        assert_eq!(echo["version"], "2022-11-28");

        // A path that would name another host stays a path on GitHub's.
        for path in [
            "//elsewhere.invalid/x",
            "/..%2f..%2fx",
            "/@elsewhere.invalid/x",
        ] {
            let echo: Value = http
                .get(format!("{base}{PREFIX}{path}"))
                .header(AUTHORIZATION, &auth)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(echo["authorization"], format!("Bearer {TOKEN}"), "{path}");
        }

        let posted: Value = http
            .post(format!("{base}{PREFIX}/graphql"))
            .header(AUTHORIZATION, &auth)
            .header("origin", &base)
            .header("content-type", "application/json")
            .body(r#"{"query":"query{viewer{login}}"}"#)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(posted["method"], "POST");
        assert_eq!(posted["body"], r#"{"query":"query{viewer{login}}"}"#);

        let unchanged = http
            .get(format!("{base}{PREFIX}/user"))
            .header(AUTHORIZATION, &auth)
            .header("if-none-match", "\"v1\"")
            .send()
            .await
            .unwrap();
        assert_eq!(unchanged.status(), 304);

        let too_big = http
            .post(format!("{base}{PREFIX}/graphql"))
            .header(AUTHORIZATION, &auth)
            .header("origin", &base)
            .body(vec![b'x'; MAX_REQUEST_BODY + 1])
            .send()
            .await
            .unwrap();
        assert_eq!(too_big.status(), 413);

        // A redirect within GitHub is followed with the token; one
        // elsewhere is handed back unfollowed.
        let moved: Value = http
            .get(format!("{base}{PREFIX}/moved"))
            .header(AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(moved["uri"], "/repos/o/r");
        let away = http
            .get(format!("{base}{PREFIX}/away"))
            .header(AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap();
        assert_eq!(away.status(), 307);
        assert!(away.headers().get("location").is_none());
    }

    #[test]
    fn only_gets_and_graphql_queries_read() {
        let graphql = |body: &str| reads(&Method::POST, GRAPHQL, None, body.as_bytes());
        assert!(reads(&Method::GET, "/repos/o/r", Some("page=2"), b""));
        assert!(graphql(r#"{"query":"query{viewer{login}}"}"#));
        assert!(graphql(
            r#"{"query":" query Q($n: Int) { a(n: $n) { mutations } }","variables":{"n":1}}"#
        ));
        for body in [
            r#"{"query":"mutation{a}"}"#,
            r#"{"query":"query{a} mutation{b}"}"#,
            r#"{"query":"query{a}\nmutation{b}"}"#,
            r#"{"query":"query{a}","query":"mutation{b}"}"#,
            r#"{"query":"queryx{a}"}"#,
            r#"{"query":"{viewer{login}}"}"#,
            r#"{"query":"subscription{a}"}"#,
            r#"[{"query":"query{a}"}]"#,
            "",
            "query{a}",
        ] {
            assert!(!graphql(body), "{body}");
        }
        let query = br#"{"query":"query{a}"}"#;
        let mutation = Some("query=mutation{a}");
        for (method, path, url_query, body) in [
            (Method::POST, GRAPHQL, mutation, &query[..]),
            (Method::GET, GRAPHQL, mutation, b""),
            (Method::GET, GRAPHQL, None, query),
            (Method::GET, "/repos/o/r", None, query),
            (Method::POST, "/graphql/", None, query),
            (Method::POST, "/repos/o/r/issues", None, query),
            (Method::PUT, GRAPHQL, None, query),
            (Method::DELETE, "/repos/o/r", None, b""),
        ] {
            assert!(
                !reads(&method, path, url_query, body),
                "{method} {path} {url_query:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_session_only_reads() {
        let (base, confirm) = serve().await;
        let http = client();
        let session = exchange(&http, &base, &confirm).await;
        let comment = format!("{base}{PREFIX}/repos/o/r/issues/1/comments");
        let graphql = format!("{base}{PREFIX}/graphql");
        let send = |method: Method, url: &str, body: &str| {
            http.request(method, url)
                .bearer_auth(&session)
                .header(ORIGIN, &base)
                .body(body.to_owned())
                .send()
        };
        let query = r#"{"query":"query{viewer{login}}"}"#;
        let mutation = r#"{"query":"mutation{addComment(input:{}){clientMutationId}}"}"#;
        assert_eq!(
            send(Method::POST, &graphql, query).await.unwrap().status(),
            200
        );
        let in_url = format!("{graphql}?query=mutation%7Ba%7D");
        for (method, url, body) in [
            (Method::POST, &comment, "{}"),
            (Method::PATCH, &comment, "{}"),
            (Method::DELETE, &comment, ""),
            (Method::POST, &graphql, mutation),
            (Method::POST, &in_url, query),
        ] {
            let refused = send(method.clone(), url, body).await.unwrap();
            assert_eq!(refused.status(), 403, "{method} {url} {body}");
            let message: Value = refused.json().await.unwrap();
            assert!(message["message"].as_str().unwrap().contains("only reads"));
        }
        // A path that only becomes GraphQL's on the way is not a read either.
        for path in [
            "/x/%2e%2e/graphql",
            "/x/.%2E/graphql",
            "/repos/%2e%2e/%2e%2e/graphql",
        ] {
            // Sent as is: an HTTP client would resolve the dot segments.
            use tokio::io::AsyncWriteExt;
            let host = base.strip_prefix("http://").unwrap();
            let mut stream = tokio::net::TcpStream::connect(host).await.unwrap();
            let request = format!(
                "GET {PREFIX}{path}?query=mutation%7Ba%7D HTTP/1.1\r\nHost: {host}\r\n\
                 Authorization: Bearer {session}\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            let status = status_line(&mut stream).await;
            assert!(status.contains(" 400 "), "GET {path}: {status}");
        }
        for (url, body) in [(&in_url, ""), (&graphql, mutation)] {
            let refused = http
                .get(url)
                .bearer_auth(&session)
                .body(body.to_owned())
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), 403, "GET {url} {body}");
        }
    }

    /// The GraphQL query a slow request sends.
    const SLOW_QUERY: &str = r#"{"query":"query{a}"}"#;

    /// Start a GraphQL query whose body has yet to arrive in full: all but
    /// its last byte.
    async fn slow_query(base: &str, session: &str) -> tokio::net::TcpStream {
        use tokio::io::AsyncWriteExt;
        let host = base.strip_prefix("http://").unwrap();
        let mut stream = tokio::net::TcpStream::connect(host).await.unwrap();
        let head = format!(
            "POST {PREFIX}{GRAPHQL} HTTP/1.1\r\nHost: {host}\r\n\
             Origin: {base}\r\nAuthorization: Bearer {session}\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{}",
            SLOW_QUERY.len(),
            &SLOW_QUERY[..SLOW_QUERY.len() - 1],
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        stream
    }

    /// The status line of the answer on `stream`.
    async fn status_line(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).await.unwrap();
        let answer = String::from_utf8_lossy(&answer);
        answer.lines().next().unwrap().to_owned()
    }

    #[tokio::test]
    async fn sign_out_stops_a_query_still_arriving() {
        use tokio::io::AsyncWriteExt;
        let (base, confirm) = serve().await;
        let http = client();
        let session = exchange(&http, &base, &confirm).await;

        let mut slow = slow_query(&base, &session).await;
        advance(BODY_TIMEOUT).await;
        assert!(status_line(&mut slow).await.contains(" 408 "));

        let mut revoked = slow_query(&base, &session).await;
        let signed_out = http
            .delete(format!("{base}{CHECK_PATH}"))
            .bearer_auth(&session)
            .header(ORIGIN, &base)
            .send()
            .await
            .unwrap();
        assert_eq!(signed_out.status(), 204);
        revoked.write_all(b"}").await.unwrap();
        assert!(status_line(&mut revoked).await.contains(" 401 "));
    }
}
