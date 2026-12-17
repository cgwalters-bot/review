//! control-app: builds the control app's state from GitHub queries on
//! a timer and serves it with the app, plus opt-in ACP attachments.
//! See service/README.md.

mod acp;
mod board;
mod forgejo;
mod github;
mod kubernetes;
mod local;
mod server;
mod state;
mod token;
mod version;

use std::io::{IsTerminal, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;

use crate::github::Client;
use crate::state::State;
use crate::token::{OctoSts, TokenSource};

const USAGE: &str = "Usage: control-app [OPTION...]

Build the control app's state from GitHub queries every --interval
seconds and serve it read-only: /api/state, /api/repos/OWNER/REPO,
/api/events (server-sent events) and /healthz, with the built app at /.

  --listen ADDR            where to listen (default 0.0.0.0:8080)
  --allow-host NAME        a host name requests may use besides localhost
                           and IP addresses, such as the proxy's; repeatable
  --static DIR             the built app to serve (default dist)
  --interval SECONDS       refresh period, 30 to 3600 (default 60)
  --board-config PATH      opt in to one bounded board-forge preview per refresh
  --board-once PATH        print one board preview as state JSON and exit;
                           accepts only token options, never starts a server
  --acp-config PATH        opt in to configured session WebSocket attachments

The GitHub token, which needs only read access, comes from one of:

  --github-token-file PATH  a file holding it, reread for every request
                            (default $GITHUB_TOKEN_FILE)
  --octo-sts-scope OWNER[/REPO] --octo-sts-identity NAME
  --octo-sts-token-file PATH
                            an Octo STS exchange of the service-account
                            token in PATH (audience octo-sts.dev) for an
                            installation token, under trust policy NAME
  (none of these)           $GH_TOKEN, then $GITHUB_TOKEN, then
                            `gh auth token`, for local and container runs;
                            without --allow-host, on loopback (or the
                            wildcard address with $CONTROL_APP_CONTAINER=1,
                            which the image sets), and with the service in
                            the foreground of a terminal, a link printed at
                            start lets the page read with it after you type
                            the page's code into that terminal

A Forgejo section, off unless --forgejo-url is given, reads with GETs:

  --forgejo-url URL         the instance's base URL
  --forgejo-token-file PATH a file holding its read-only token, reread
                            for every request
  --forgejo-org ORG         an organization to search for labeled open
                            issues, with --forgejo-label; repeatable (10)
  --forgejo-label LABEL     a label those issues carry, any of them;
                            repeatable (20)
  --forgejo-reviewer USER   the token's user, whose requested reviews on
                            open PRs are read

A Kubernetes section, off unless a namespace is given, lists with GETs
the cluster's Flux Kustomizations, Deployments, and crash-looping,
restarting or pending pods, using in-cluster config:

  --kubernetes-namespace NS a namespace to list in; repeatable (10)
";

const DEFAULT_LISTEN: &str = "0.0.0.0:8080";

const DEFAULT_STATIC: &str = "dist";

const TOKEN_FILE_ENV: &str = "GITHUB_TOKEN_FILE";

/// Set to 1 by the image (service/Containerfile): the wildcard address is
/// then the container's own, which only published ports reach.
const CONTAINER_ENV: &str = "CONTROL_APP_CONTAINER";

/// Each refresh makes three searches, and search allows 30 a minute.
const INTERVAL_SECS: std::ops::RangeInclusive<u64> = 30..=3600;

const DEFAULT_INTERVAL_SECS: u64 = 60;

#[derive(Debug, PartialEq)]
enum TokenConfig {
    Gh,
    File(PathBuf),
    OctoSts {
        scope: String,
        identity: String,
        token_file: PathBuf,
    },
}

struct Args {
    listen: SocketAddr,
    allowed_hosts: Vec<String>,
    static_dir: PathBuf,
    interval: Duration,
    token: TokenConfig,
    board_config: Option<PathBuf>,
    board_once: bool,
    acp_config: Option<PathBuf>,
    forgejo: Option<forgejo::Config>,
    kubernetes: Option<kubernetes::Config>,
}

/// The arguments, with `token_file_env` the value of $GITHUB_TOKEN_FILE.
fn parse_args(
    mut args: impl Iterator<Item = String>,
    token_file_env: Option<String>,
) -> Result<Option<Args>> {
    let mut listen = DEFAULT_LISTEN.to_owned();
    let mut allowed_hosts = Vec::new();
    let mut static_dir = PathBuf::from(DEFAULT_STATIC);
    let mut interval = DEFAULT_INTERVAL_SECS;
    let mut token_file = token_file_env.filter(|f| !f.is_empty());
    let mut board_config = None;
    let mut board_once = false;
    let mut service_options = false;
    let mut acp_config = None;
    let (mut forgejo_url, mut forgejo_token_file, mut forgejo_reviewer) = (None, None, None);
    let (mut forgejo_orgs, mut forgejo_labels) = (Vec::new(), Vec::new());
    let mut kubernetes_namespaces = Vec::new();
    let (mut sts_scope, mut sts_identity, mut sts_token_file) = (None, None, None);
    while let Some(a) = args.next() {
        let (flag, inline) = match a.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_owned(), Some(v.to_owned())),
            _ => (a.clone(), None),
        };
        if flag == "-h" || flag == "--help" {
            return Ok(None);
        }
        let Some(value) = inline.or_else(|| args.next()) else {
            bail!("{flag} needs a value");
        };
        service_options |= !matches!(
            flag.as_str(),
            "--board-once"
                | "--github-token-file"
                | "--octo-sts-scope"
                | "--octo-sts-identity"
                | "--octo-sts-token-file"
        );
        match flag.as_str() {
            "--listen" => listen = value,
            "--allow-host" => allowed_hosts.push(value),
            "--static" => static_dir = value.into(),
            "--board-config" => board_config = Some(value.into()),
            "--board-once" => {
                board_once = true;
                board_config = Some(value.into());
            }
            "--acp-config" => acp_config = Some(value.into()),
            "--interval" => {
                interval = value
                    .parse()
                    .with_context(|| format!("--interval {value:?} is not a number of seconds"))?
            }
            "--github-token-file" => token_file = Some(value),
            "--octo-sts-scope" => sts_scope = Some(value),
            "--octo-sts-identity" => sts_identity = Some(value),
            "--octo-sts-token-file" => sts_token_file = Some(value),
            "--forgejo-url" => forgejo_url = Some(value),
            "--forgejo-token-file" => forgejo_token_file = Some(value.into()),
            "--forgejo-org" => forgejo_orgs.push(value),
            "--forgejo-label" => forgejo_labels.push(value),
            "--forgejo-reviewer" => forgejo_reviewer = Some(value),
            "--kubernetes-namespace" => kubernetes_namespaces.push(value),
            _ => bail!("unknown option {flag:?}"),
        }
    }
    if board_once && service_options {
        bail!("--board-once accepts only GitHub token options");
    }
    if !INTERVAL_SECS.contains(&interval) {
        bail!(
            "--interval must be {} to {} seconds",
            INTERVAL_SECS.start(),
            INTERVAL_SECS.end()
        );
    }
    let listen = listen
        .parse()
        .with_context(|| format!("--listen {listen:?} is not an address and port"))?;
    let token = match (sts_scope, sts_identity, sts_token_file) {
        (None, None, None) => match token_file {
            Some(f) => TokenConfig::File(f.into()),
            None => TokenConfig::Gh,
        },
        (Some(scope), Some(identity), Some(file)) => {
            if token_file.is_some() {
                bail!("give either a token file or Octo STS, not both");
            }
            TokenConfig::OctoSts {
                scope,
                identity,
                token_file: file.into(),
            }
        }
        _ => bail!(
            "Octo STS needs all of --octo-sts-scope, --octo-sts-identity and --octo-sts-token-file"
        ),
    };
    let forgejo = match forgejo_url {
        Some(url) => Some(forgejo::Config::new(
            &url,
            forgejo_token_file,
            forgejo_orgs,
            forgejo_labels,
            forgejo_reviewer,
        )?),
        None if forgejo_token_file.is_some()
            || forgejo_reviewer.is_some()
            || !forgejo_orgs.is_empty()
            || !forgejo_labels.is_empty() =>
        {
            bail!("the --forgejo-* options need --forgejo-url")
        }
        None => None,
    };
    let kubernetes = if kubernetes_namespaces.is_empty() {
        None
    } else {
        Some(kubernetes::Config::new(kubernetes_namespaces)?)
    };
    Ok(Some(Args {
        listen,
        allowed_hosts,
        static_dir,
        interval: Duration::from_secs(interval),
        token,
        board_config,
        board_once,
        acp_config,
        forgejo,
        kubernetes,
    }))
}

/// The configured source, else the environment's `env` or `gh`'s token.
fn token_source(
    config: TokenConfig,
    env: impl Fn(&str) -> Option<String>,
    gh: impl FnOnce() -> Result<String>,
) -> Result<TokenSource> {
    Ok(match config {
        TokenConfig::Gh => TokenSource::local(env, gh)?,
        TokenConfig::File(path) => TokenSource::File(path),
        TokenConfig::OctoSts {
            scope,
            identity,
            token_file,
        } => TokenSource::OctoSts(OctoSts::new(
            token::OCTO_STS_ROOT,
            scope,
            identity,
            token_file,
        )?),
    })
}

/// Whether the page opened through the start link may read with the token
/// (local.rs): only the operator's own, from the environment or `gh`, on a
/// run no proxy shares, listening on loopback or, in a `container`, on the
/// wildcard address, with a terminal to print the link and confirm each
/// sign-in. On a host, the wildcard address takes connections from the
/// network, so it gets no link.
fn lends_token(
    args: &Args,
    container: bool,
    stdin_foreground: bool,
    stdout_terminal: bool,
) -> bool {
    let ip = args.listen.ip();
    args.token == TokenConfig::Gh
        && args.allowed_hosts.is_empty()
        && (ip.is_loopback() || (container && ip.is_unspecified()))
        && stdin_foreground
        && stdout_terminal
}

/// Whether $CONTROL_APP_CONTAINER says this runs in the image.
fn in_container(value: Option<std::ffi::OsString>) -> bool {
    value.is_some_and(|v| v == "1")
}

/// The GitHub API the token goes to.
#[cfg(not(feature = "fixture-api"))]
fn github_api() -> Result<String> {
    Ok(github::API_ROOT.to_owned())
}

/// The GitHub API the token goes to: in a build for the image check, a
/// stand-in on this machine's loopback at $CONTROL_APP_FIXTURE_API_PORT,
/// reached without a proxy (github::http_builder).
#[cfg(feature = "fixture-api")]
fn github_api() -> Result<String> {
    const PORT_ENV: &str = "CONTROL_APP_FIXTURE_API_PORT";
    let port = std::env::var(PORT_ENV).with_context(|| format!("reading ${PORT_ENV}"))?;
    let port: u16 = port
        .parse()
        .with_context(|| format!("${PORT_ENV} {port:?} is not a port"))?;
    Ok(format!(
        "http://{}",
        SocketAddr::from((Ipv4Addr::LOCALHOST, port))
    ))
}

/// The page's address for a server bound to `listen`: loopback for an
/// unspecified address, which is what a browser on this machine reaches.
fn page_base(listen: SocketAddr) -> String {
    let ip = match listen.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    format!("http://{}", SocketAddr::new(ip, listen.port()))
}

fn now() -> String {
    humantime::format_rfc3339_seconds(SystemTime::now()).to_string()
}

/// The same decision envelope as HTTP/SSE, without unrelated source reads or
/// a listener. Unread sections remain explicitly incomplete, not empty success.
async fn preview_once(reader: &board::Reader, clock: impl Fn() -> String) -> State {
    let mut state = State::empty();
    state.generation = 1;
    state.decision = Some(reader.refresh(None, &clock()).await);
    state.decision_refresh = Some(reader.status());
    state.refreshed_at = Some(clock());
    state
}

fn write_preview(state: &State, mut output: impl Write) -> Result<()> {
    serde_json::to_writer(&mut output, state).context("writing board preview")?;
    writeln!(output).context("writing board preview")?;
    output.flush().context("writing board preview")?;
    if !state
        .decision
        .as_ref()
        .is_some_and(|d| d.complete && d.error.is_none())
    {
        bail!("board preview incomplete; inspect the emitted decision section");
    }
    Ok(())
}

/// Compute one whole generation before the watch channel exposes any of it.
/// Each source gets its own observation clock; publication is not validation.
async fn refresh_generation<S: github::Source, F: github::Source, K: github::Source>(
    client: &S,
    board: Option<&board::Reader>,
    forgejo: Option<(&F, &forgejo::Config)>,
    kubernetes: Option<(&K, &kubernetes::Config)>,
    prev: &State,
    clock: impl Fn() -> String,
) -> State {
    let at = clock();
    // Forgejo and Kubernetes are read alongside GitHub, so a slow one delays
    // the publication of GitHub's sections by its own reads at most.
    let forgejo_read = async {
        match forgejo {
            Some((src, config)) => {
                Some(forgejo::refresh(src, config, prev.forgejo.as_ref(), &clock()).await)
            }
            None => None,
        }
    };
    let kubernetes_read = async {
        match kubernetes {
            Some((src, config)) => {
                Some(kubernetes::refresh(src, config, prev.kubernetes.as_ref(), &clock()).await)
            }
            None => None,
        }
    };
    let (mut next, forgejo_section, kubernetes_section) = tokio::join!(
        state::refresh(client, prev, &at),
        forgejo_read,
        kubernetes_read
    );
    next.forgejo = forgejo_section;
    next.kubernetes = kubernetes_section;
    if let Some(board) = board {
        next.decision = Some(board.refresh(prev.decision.as_ref(), &clock()).await);
        next.decision_refresh = Some(board.status());
    }
    next.refreshed_at = Some(clock());
    next
}

/// Refresh the state every `interval`, publishing each result.
async fn refresher(
    client: Client,
    board: Option<board::Reader>,
    forgejo: Option<(Client, forgejo::Config)>,
    kubernetes: Option<(Client, kubernetes::Config)>,
    tx: watch::Sender<Arc<State>>,
    interval: Duration,
) {
    periodic(interval, || async {
        let prev = tx.borrow().clone();
        let forgejo_ref = forgejo.as_ref().map(|(c, config)| (c, config));
        let kubernetes_ref = kubernetes.as_ref().map(|(c, config)| (c, config));
        let next = refresh_generation(
            &client,
            board.as_ref(),
            forgejo_ref,
            kubernetes_ref,
            &prev,
            now,
        )
        .await;
        for c in std::iter::once(&client)
            .chain(forgejo.iter().map(|(c, _)| c))
            .chain(kubernetes.iter().map(|(c, _)| c))
        {
            c.sweep();
        }
        let forgejo_error = next.forgejo.as_ref().and_then(|s| s.error.as_ref());
        let kubernetes_error = next.kubernetes.as_ref().and_then(|s| s.error.as_ref());
        for (name, error) in [
            ("runs", next.runs.error.as_ref()),
            ("prs", next.prs.error.as_ref()),
            ("waiting", next.waiting.error.as_ref()),
            ("forgejo", forgejo_error),
            ("kubernetes", kubernetes_error),
        ] {
            if let Some(e) = error {
                println!("control-app: {name}: {e}");
            }
        }
        tx.send_replace(Arc::new(next));
    })
    .await;
}

/// One serialized loop, initially ready, then spaced from completion. Dropping
/// it drops the active refresh; slow passes never accumulate catch-up work.
async fn periodic<F: Future<Output = ()>>(interval: Duration, mut refresh: impl FnMut() -> F) {
    loop {
        refresh().await;
        tokio::time::sleep(interval).await;
    }
}

/// SIGTERM, as Kubernetes sends, or ^C.
/// The end of the service: SIGTERM, ^C or, with `quit`, ^\. The handlers
/// are in place once this returns, before it is awaited, so the default
/// actions, which would leave the terminal without echo, are gone by then.
fn terminated(quit: bool) -> Result<impl Future<Output = ()>> {
    let mut term = signal(SignalKind::terminate()).context("handling SIGTERM")?;
    let mut interrupt = signal(SignalKind::interrupt()).context("handling ^C")?;
    let mut quit = quit
        .then(|| signal(SignalKind::quit()))
        .transpose()
        .context("handling ^\\")?;
    Ok(async move {
        let quit = async {
            match &mut quit {
                Some(quit) => quit.recv().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = term.recv() => {}
            _ = interrupt.recv() => {}
            _ = quit => {}
        }
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let Some(args) = parse_args(std::env::args().skip(1), std::env::var(TOKEN_FILE_ENV).ok())
        .inspect_err(|_| eprint!("{USAGE}"))?
    else {
        print!("{USAGE}");
        return Ok(());
    };
    let lend = lends_token(
        &args,
        in_container(std::env::var_os(CONTAINER_ENV)),
        local::stdin_in_foreground(),
        std::io::stdout().is_terminal(),
    );
    let acp = match args.acp_config {
        Some(path) => Some(acp::Bridge::load(&path).await?),
        None => None,
    };
    let token = Arc::new(token_source(
        args.token,
        |name| std::env::var(name).ok(),
        token::gh_auth_token,
    )?);
    let board = match args.board_config {
        Some(path) => Some(board::Reader::new(&path, token.clone()).await?),
        None => None,
    };
    if args.board_once {
        let reader = board.context("--board-once requires board configuration")?;
        let interrupted = terminated(false)?;
        let state = tokio::select! {
            state = preview_once(&reader, now) => state,
            () = interrupted => bail!("board preview interrupted"),
        };
        return write_preview(&state, std::io::stdout().lock());
    }
    // Before the terminal's echo first changes, so no signal's default
    // action ends the service with it off; Confirmation::terminal handles ^Z.
    let shutdown = terminated(lend)?;
    let confirmation = lend.then(local::Confirmation::terminal).transpose()?;
    // However this returns, end sign-ins and turn the terminal's echo back on.
    let _closing = confirmation.clone().map(local::Closing);
    let api = github_api()?;
    let local = confirmation
        .as_ref()
        .map(|confirm| local::Session::new(token.clone(), &api, confirm.clone()).map(Arc::new))
        .transpose()?;
    let client = Client::new(token, &api)?;
    let forgejo = match args.forgejo {
        Some(config) => {
            let token = TokenSource::File(config.token_file.clone());
            Some((Client::forgejo(token, &config.api_root())?, config))
        }
        None => None,
    };
    let kubernetes = match args.kubernetes {
        Some(config) => {
            let root = kubernetes::in_cluster_root(
                std::env::var(kubernetes::HOST_ENV).ok(),
                std::env::var(kubernetes::PORT_ENV).ok(),
            )?;
            let ca = std::fs::read(kubernetes::CA_FILE)
                .with_context(|| format!("reading {}", kubernetes::CA_FILE))?;
            let token = TokenSource::File(kubernetes::TOKEN_FILE.into());
            Some((Client::kubernetes(token, &root, &ca)?, config))
        }
        None => None,
    };
    if !args.static_dir.is_dir() {
        println!(
            "control-app: {} is not a directory; build the app (npm run build) to serve it",
            args.static_dir.display()
        );
    }
    let mut initial = State::empty();
    if board.is_some() {
        initial.decision = Some(Default::default());
    }
    if forgejo.is_some() {
        initial.forgejo = Some(Default::default());
    }
    if kubernetes.is_some() {
        initial.kubernetes = Some(Default::default());
    }
    let (tx, rx) = watch::channel(Arc::new(initial));
    let refresher = tokio::spawn(refresher(
        client,
        board,
        forgejo,
        kubernetes,
        tx,
        args.interval,
    ));
    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .with_context(|| format!("listening on {}", args.listen))?;
    match &local {
        Some(session) => {
            let bound = listener.local_addr().context("reading the bound address")?;
            println!("control-app: open {}", session.link(&page_base(bound)));
            println!(
                "control-app: then type the code the page shows here and press Enter; while control-app runs in the foreground, this terminal doesn't echo"
            );
        }
        None => println!("control-app: serving http://{}", args.listen),
    }
    let closing = confirmation.clone();
    axum::serve(
        listener,
        server::router_with_acp(rx, Some(args.static_dir), args.allowed_hosts, acp, local),
    )
    .with_graceful_shutdown(async move {
        shutdown.await;
        println!("control-app: shutting down");
        // Ends waiting sign-ins and turns the terminal's echo back on.
        if let Some(confirmation) = closing {
            confirmation.close();
        }
        // Dropping the state's sender ends the event streams, which would
        // otherwise hold the graceful shutdown open.
        refresher.abort();
        // Await the abort so the preview's cancellation guard has run before
        // graceful HTTP/SSE shutdown proceeds.
        let _ = refresher.await;
    })
    .await
    .context("serving")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn slow_ticks_are_serialized_without_catchup_and_shutdown_drops_work() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let starts = Arc::new(AtomicUsize::new(0));
        let active = Arc::new(AtomicUsize::new(0));
        struct Active(Arc<AtomicUsize>);
        impl Drop for Active {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let task = tokio::spawn({
            let starts = starts.clone();
            let active = active.clone();
            async move {
                periodic(Duration::from_secs(30), || async {
                    assert_eq!(active.fetch_add(1, Ordering::SeqCst), 0);
                    let _active = Active(active.clone());
                    starts.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_secs(100)).await;
                })
                .await;
            }
        });
        tokio::task::yield_now().await;
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_secs(100)).await;
        tokio::task::yield_now().await;
        assert_eq!(active.load(Ordering::SeqCst), 0);
        tokio::time::advance(Duration::from_secs(29)).await;
        tokio::task::yield_now().await;
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(starts.load(Ordering::SeqCst), 2);
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(active.load(Ordering::SeqCst), 0);
        tokio::time::advance(Duration::from_secs(1000)).await;
        assert_eq!(starts.load(Ordering::SeqCst), 2);
    }

    fn parse_env(args: &[&str], env: Option<&str>) -> Result<Option<Args>> {
        parse_args(args.iter().map(|s| s.to_string()), env.map(str::to_owned))
    }

    fn parse(args: &[&str]) -> Result<Option<Args>> {
        parse_env(args, None)
    }

    #[test]
    fn only_a_local_unshared_token_is_lent() {
        let parsed = |args: &[&str]| lends_token(&parse(args).unwrap().unwrap(), false, true, true);
        let loopback = ["--listen", "127.0.0.1:8080"];
        assert!(parsed(&loopback));
        assert!(parsed(&["--listen", "[::1]:8080"]));
        // On a host, the wildcard address is reachable from the network.
        for wildcard in ["0.0.0.0:8080", "[::]:8080"] {
            assert!(!parsed(&["--listen", wildcard]));
            let args = parse(&["--listen", wildcard]).unwrap().unwrap();
            assert!(lends_token(&args, true, true, true));
        }
        // So is the default.
        assert!(!parsed(&[]));
        assert!(!parsed(&["--listen", "192.0.2.7:8080"]));
        assert!(!parsed(&["--listen", "[2001:db8::7]:8080"]));
        for container in [false, true] {
            let args = parse(&["--listen", "192.0.2.7:8080"]).unwrap().unwrap();
            assert!(!lends_token(&args, container, true, true));
        }
        for (stdin, stdout) in [(false, false), (true, false), (false, true), (true, true)] {
            assert_eq!(
                lends_token(&parse(&loopback).unwrap().unwrap(), false, stdin, stdout),
                stdin && stdout
            );
        }
        let parsed = |args: &[&str]| {
            let args = [&loopback[..], args].concat();
            lends_token(&parse(&args).unwrap().unwrap(), true, true, true)
        };
        assert!(!parsed(&["--allow-host", "review.example.ts.net"]));
        assert!(!parsed(&["--github-token-file", "/run/secrets/token"]));
        assert!(!parsed(&[
            "--octo-sts-scope",
            "o",
            "--octo-sts-identity",
            "i",
            "--octo-sts-token-file",
            "/run/sa",
        ]));
        let from_env = parse_env(&loopback, Some("/run/secrets/token"))
            .unwrap()
            .unwrap();
        assert!(!lends_token(&from_env, true, true, true));
    }

    #[test]
    fn only_one_marks_a_container() {
        for (value, container) in [
            (None, false),
            (Some(""), false),
            (Some("0"), false),
            (Some("1"), true),
        ] {
            assert_eq!(in_container(value.map(Into::into)), container, "{value:?}");
        }
    }

    #[test]
    fn page_base_is_reachable_from_this_machine() {
        for (listen, want) in [
            ("0.0.0.0:8080", "http://127.0.0.1:8080"),
            ("[::]:9000", "http://[::1]:9000"),
            ("127.0.0.1:8080", "http://127.0.0.1:8080"),
        ] {
            assert_eq!(page_base(listen.parse().unwrap()), want);
        }
    }

    #[test]
    fn token_source_order() {
        let file = || TokenConfig::File("f".into());
        let sts = || TokenConfig::OctoSts {
            scope: "o".into(),
            identity: "i".into(),
            token_file: "s".into(),
        };
        let both = [("GH_TOKEN", "gh-env"), ("GITHUB_TOKEN", "github-env")];
        type Env<'a> = &'a [(&'a str, &'a str)];
        // (configured, environment, `gh auth token`, the source or error)
        let cases: [(TokenConfig, Env, Option<&str>, &str); 8] = [
            (file(), &both, Some("gh"), "file f"),
            (sts(), &both, Some("gh"), "octo-sts"),
            (TokenConfig::Gh, &both, Some("gh"), "fixed gh-env"),
            (TokenConfig::Gh, &both[1..], Some("gh"), "fixed github-env"),
            (
                TokenConfig::Gh,
                &[("GH_TOKEN", ""), ("GITHUB_TOKEN", "github-env")],
                Some("gh"),
                "fixed github-env",
            ),
            (
                TokenConfig::Gh,
                &[("GH_TOKEN", " "), ("GITHUB_TOKEN", "")],
                Some("gh"),
                "fixed gh",
            ),
            (TokenConfig::Gh, &[], Some("gh"), "fixed gh"),
            (
                TokenConfig::Gh,
                &[("GH_TOKEN", "")],
                None,
                "no GitHub token: give --github-token-file (or $GITHUB_TOKEN_FILE), \
                 the --octo-sts-* options, $GH_TOKEN or $GITHUB_TOKEN, \
                 or log in with `gh auth login`: gh failed",
            ),
        ];
        for (config, env, gh, want) in cases {
            let got = token_source(
                config,
                |name| {
                    env.iter()
                        .find(|(n, _)| *n == name)
                        .map(|(_, v)| v.to_string())
                },
                || gh.map(str::to_owned).context("gh failed"),
            );
            let got = match got {
                Ok(TokenSource::Fixed(t)) => format!("fixed {t}"),
                Ok(TokenSource::File(p)) => format!("file {}", p.display()),
                Ok(TokenSource::OctoSts(_)) => "octo-sts".to_owned(),
                Err(e) => format!("{e:#}"),
            };
            assert_eq!(got, want, "{env:?}");
        }
    }

    #[test]
    fn args() {
        let a = parse(&[]).unwrap().unwrap();
        assert_eq!(a.listen.to_string(), DEFAULT_LISTEN);
        assert_eq!(a.interval, Duration::from_secs(DEFAULT_INTERVAL_SECS));
        assert_eq!(a.token, TokenConfig::Gh);
        assert!(a.allowed_hosts.is_empty());
        assert!(a.board_config.is_none(), "board reads are off by default");
        assert!(!a.board_once);
        assert!(a.acp_config.is_none(), "ACP attachments are off by default");
        assert_eq!(
            parse(&["--acp-config=sessions.json"])
                .unwrap()
                .unwrap()
                .acp_config,
            Some(PathBuf::from("sessions.json"))
        );
        assert_eq!(
            parse(&["--board-config=board.json"])
                .unwrap()
                .unwrap()
                .board_config,
            Some(PathBuf::from("board.json"))
        );
        let a = parse(&[
            "--listen=127.0.0.1:9000",
            "--static",
            "x",
            "--interval",
            "30",
            "--allow-host",
            "a.example",
            "--allow-host=b.example",
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            (a.listen.port(), a.static_dir, a.interval.as_secs()),
            (9000, PathBuf::from("x"), 30)
        );
        assert_eq!(a.allowed_hosts, ["a.example", "b.example"]);
        assert!(parse(&["--help"]).unwrap().is_none());
        for (bad, why) in [
            (
                &["--interval", "5"][..],
                "--interval must be 30 to 3600 seconds",
            ),
            (&["--interval"], "--interval needs a value"),
            (
                &["--listen", "localhost"],
                "--listen \"localhost\" is not an address and port",
            ),
            (&["--write", "1"], "unknown option \"--write\""),
            (
                &["--octo-sts-scope", "o"],
                "Octo STS needs all of --octo-sts-scope, --octo-sts-identity and --octo-sts-token-file",
            ),
            (
                &[
                    "--github-token-file=t",
                    "--octo-sts-scope=o",
                    "--octo-sts-identity=i",
                    "--octo-sts-token-file=f",
                ],
                "give either a token file or Octo STS, not both",
            ),
        ] {
            assert_eq!(
                parse(bad).err().map(|e| e.to_string()).as_deref(),
                Some(why)
            );
        }
    }

    #[test]
    fn board_once_accepts_only_its_config_and_token_options() {
        let a = parse(&["--board-once=board.json", "--github-token-file", "token"])
            .unwrap()
            .unwrap();
        assert!(a.board_once);
        assert_eq!(a.board_config, Some("board.json".into()));
        assert_eq!(a.token, TokenConfig::File("token".into()));
        for flag in [
            "--listen",
            "--static",
            "--interval",
            "--board-config",
            "--acp-config",
            "--forgejo-url",
            "--kubernetes-namespace",
            "--allow-host",
        ] {
            let value = if flag == "--interval" { "60" } else { "unused" };
            for args in [
                vec!["--board-once", "board.json", flag, value],
                vec![flag, value, "--board-once", "board.json"],
            ] {
                assert_eq!(
                    parse(&args).err().unwrap().to_string(),
                    "--board-once accepts only GitHub token options"
                );
            }
        }
        assert!(parse(&["--board-once"]).is_err());
    }

    #[test]
    fn preview_output_requires_complete_error_free_evidence_and_successful_write() {
        let mut state = State::empty();
        state.decision = Some(state::Section {
            complete: true,
            ..Default::default()
        });
        let mut bytes = Vec::new();
        write_preview(&state, &mut bytes).unwrap();
        assert_eq!(bytes.last(), Some(&b'\n'));
        assert!(serde_json::from_slice::<serde_json::Value>(&bytes).is_ok());
        assert!(write_preview(&state, &mut [0u8; 1][..]).is_err());
        state.decision.as_mut().unwrap().error = Some("unavailable".into());
        assert!(write_preview(&state, Vec::new()).is_err());
        state.decision = None;
        assert!(write_preview(&state, Vec::new()).is_err());
    }

    #[test]
    fn forgejo_args() {
        assert!(
            parse(&[]).unwrap().unwrap().forgejo.is_none(),
            "Forgejo reads are off by default"
        );
        let a = parse(&[
            "--forgejo-url=https://forge.example",
            "--forgejo-token-file=/run/forgejo-token",
            "--forgejo-org=o1",
            "--forgejo-org=o2",
            "--forgejo-label=l",
            "--forgejo-reviewer=u",
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            a.forgejo,
            Some(forgejo::Config {
                url: "https://forge.example".into(),
                token_file: "/run/forgejo-token".into(),
                orgs: vec!["o1".into(), "o2".into()],
                labels: vec!["l".into()],
                reviewer: Some("u".into()),
            })
        );
        assert_eq!(
            parse(&["--forgejo-reviewer=u"])
                .err()
                .map(|e| e.to_string())
                .as_deref(),
            Some("the --forgejo-* options need --forgejo-url")
        );
    }

    #[tokio::test]
    async fn forgejo_section_only_when_configured() {
        use crate::state::tests::Recorded;
        let github = Recorded::fixture();
        let forge = Recorded::from_fixture(include_str!("../fixtures/forgejo.json"));
        let config = forgejo::Config::new(
            "https://forge.example",
            Some("t".into()),
            vec![],
            vec![],
            Some("operator".into()),
        )
        .unwrap();
        let clock = || "2026-11-10T12:00:00Z".to_owned();
        let empty = State::empty();
        let off = refresh_generation(&github, None, NO_FORGEJO, NO_KUBERNETES, &empty, clock);
        let off = serde_json::to_value(off.await).unwrap();
        assert!(off.get("forgejo").is_none());
        let forgejo = Some((&forge, &config));
        let on = refresh_generation(&github, None, forgejo, NO_KUBERNETES, &empty, clock);
        let on = on.await.forgejo.unwrap();
        assert_eq!((on.items.len(), on.complete), (2, true));
    }

    const NO_FORGEJO: Option<(&state::tests::Recorded, &forgejo::Config)> = None;

    const NO_KUBERNETES: Option<(&state::tests::Recorded, &kubernetes::Config)> = None;

    #[test]
    fn kubernetes_args() {
        let a = parse(&[]).unwrap().unwrap();
        assert!(
            a.kubernetes.is_none(),
            "Kubernetes reads are off by default"
        );
        let a = parse(&["--kubernetes-namespace=a", "--kubernetes-namespace", "b"]);
        assert_eq!(
            a.unwrap().unwrap().kubernetes,
            Some(kubernetes::Config {
                namespaces: vec!["a".into(), "b".into()]
            })
        );
    }

    #[tokio::test]
    async fn kubernetes_section_only_when_configured() {
        use crate::state::tests::Recorded;
        let github = Recorded::fixture();
        let cluster = Recorded::from_fixture(include_str!("../fixtures/kubernetes.json"));
        let config = kubernetes::Config::new(vec!["apps".into()]).unwrap();
        let clock = || "2026-11-10T12:00:00Z".to_owned();
        let empty = State::empty();
        let off = refresh_generation(&github, None, NO_FORGEJO, NO_KUBERNETES, &empty, clock);
        let off = serde_json::to_value(off.await).unwrap();
        assert!(off.get("kubernetes").is_none());
        let kubernetes = Some((&cluster, &config));
        let on = refresh_generation(&github, None, NO_FORGEJO, kubernetes, &empty, clock);
        let on = on.await.kubernetes.unwrap();
        assert_eq!((on.items.len(), on.complete), (5, true));
    }

    #[test]
    fn token_args() {
        let token = |args: &[&str], env| parse_env(args, env).unwrap().unwrap().token;
        let file = |f: &str| TokenConfig::File(f.into());
        assert_eq!(token(&[], Some("/run/t")), file("/run/t"));
        assert_eq!(token(&[], Some("")), TokenConfig::Gh);
        assert_eq!(
            token(&["--github-token-file", "/a"], Some("/run/t")),
            file("/a"),
            "the flag wins"
        );
        assert_eq!(
            token(
                &[
                    "--octo-sts-scope=cgwalters-forge",
                    "--octo-sts-identity=control-plane",
                    "--octo-sts-token-file=/var/run/secrets/tokens/octo-sts",
                ],
                None
            ),
            TokenConfig::OctoSts {
                scope: "cgwalters-forge".into(),
                identity: "control-plane".into(),
                token_file: "/var/run/secrets/tokens/octo-sts".into(),
            }
        );
    }
}
