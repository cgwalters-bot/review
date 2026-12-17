//! A local run turns its terminal's echo off while it waits for sign-in
//! codes (src/local.rs). Whatever ends or stops it, the echo must come back.

use std::fs::File;
use std::io::Read;
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rustix::fs::{Mode, OFlags};
use rustix::pty::OpenptFlags;
use rustix::termios::LocalModes;

const DEADLINE: Duration = Duration::from_secs(10);

/// The service in the foreground of a new terminal, and that terminal.
struct Run {
    child: Child,
    terminal: OwnedFd,
    output: Arc<Mutex<String>>,
}

impl Run {
    fn start() -> Self {
        let master = rustix::pty::openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).unwrap();
        rustix::pty::grantpt(&master).unwrap();
        rustix::pty::unlockpt(&master).unwrap();
        let name = rustix::pty::ptsname(&master, Vec::new()).unwrap();
        let terminal = rustix::fs::open(
            name.as_c_str(),
            OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .unwrap();
        let stdio = || Stdio::from(terminal.try_clone().unwrap());
        let mut command = Command::new(env!("CARGO_BIN_EXE_control-app"));
        command
            .args(["--listen", "127.0.0.1:0"])
            .env_clear()
            .env("GH_TOKEN", "terminal-echo-dummy-token")
            // Its refreshes fail at once instead of reaching GitHub.
            .env("HTTPS_PROXY", "http://127.0.0.1:9")
            .stdin(stdio())
            .stdout(stdio())
            .stderr(stdio());
        // SAFETY: setsid and ioctl are async-signal-safe. The new session
        // takes the terminal on stdin as its controlling terminal, with
        // the service's process group in its foreground.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn().unwrap();
        let output = Arc::new(Mutex::new(String::new()));
        let mut reader = File::from(master);
        let seen = output.clone();
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                seen.lock()
                    .unwrap()
                    .push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        let run = Self {
            child,
            terminal,
            output,
        };
        run.until("the start link", || {
            run.output.lock().unwrap().contains("control-app: open")
        });
        run.until("echo off", || !run.echo());
        run
    }

    fn echo(&self) -> bool {
        rustix::termios::tcgetattr(&self.terminal)
            .unwrap()
            .local_modes
            .contains(LocalModes::ECHO)
    }

    fn signal(&self, signal: libc::c_int) {
        // SAFETY: kill only sends a signal to the child.
        assert_eq!(unsafe { libc::kill(self.child.id() as i32, signal) }, 0);
    }

    fn until(&self, what: &str, done: impl FnMut() -> bool) {
        until(&self.output, what, done);
    }

    fn exited(&mut self) {
        let child = &mut self.child;
        until(&self.output, "exit", || child.try_wait().unwrap().is_some());
    }

    /// Wait for the child to stop.
    fn stopped(&self) {
        let pid = self.child.id() as i32;
        self.until("stop", || {
            let mut status = 0;
            // SAFETY: waitpid on our own child; WUNTRACED reports a stop
            // without reaping it, which Child::try_wait does later.
            let r = unsafe { libc::waitpid(pid, &mut status, libc::WUNTRACED | libc::WNOHANG) };
            r == pid && libc::WIFSTOPPED(status)
        });
    }
}

/// Wait for `done`, showing the terminal's `output` if it doesn't come.
fn until(output: &Mutex<String>, what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(
            start.elapsed() < DEADLINE,
            "no {what} within {DEADLINE:?}; the terminal showed:\n{}",
            output.lock().unwrap()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn ending_the_service_restores_echo() {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGQUIT] {
        let mut run = Run::start();
        run.signal(signal);
        run.exited();
        assert!(run.echo(), "signal {signal} left the echo off");
    }
}

#[test]
fn suspending_the_service_restores_echo_until_it_continues() {
    let mut run = Run::start();
    run.signal(libc::SIGTSTP);
    run.stopped();
    assert!(run.echo(), "^Z left the echo off");
    run.signal(libc::SIGCONT);
    run.until("echo off again", || !run.echo());
    run.signal(libc::SIGTERM);
    run.exited();
    assert!(run.echo());
}
