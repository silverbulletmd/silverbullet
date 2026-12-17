//! Runs the real CLI against isolated runtimes on a multi-space server.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ADMIN_USER: &str = "admin";
const ADMIN_PASSWORD: &str = "adminpw1";

#[path = "../../silverbullet/tests/common/mod.rs"]
mod common;
use common::{
    free_port, kill_browsers, kill_group, leftover_browsers, own_process_group, stop_server,
    terminate, test_chrome_or_skip,
};

/// Stops the server and its Chrome processes on drop, including after test
/// panics. Drain logs continuously: two headless clients can fill the pipe buffer
/// and block the server before the test completes.
struct Server {
    child: Child,
    log: Arc<Mutex<String>>,
    readers: Vec<std::thread::JoinHandle<()>>,
}

/// Continuously copy `reader` into `log` until EOF/error (the process exited
/// and closed the pipe).
fn drain(mut reader: impl Read, log: Arc<Mutex<String>>) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => log
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push_str(&String::from_utf8_lossy(&buf[..n])),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        stop_server(&mut self.child);
    }
}

impl Server {
    /// Spawn `cmd` with piped stdout/stderr, immediately handing both to
    /// dedicated reader threads so the child never blocks on a full pipe.
    fn spawn(mut cmd: Command) -> Self {
        let mut child = own_process_group(&mut cmd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn silverbullet");
        let log = Arc::new(Mutex::new(String::new()));
        let mut readers = Vec::with_capacity(2);
        if let Some(out) = child.stdout.take() {
            let log = log.clone();
            readers.push(std::thread::spawn(move || drain(out, log)));
        }
        if let Some(err) = child.stderr.take() {
            let log = log.clone();
            readers.push(std::thread::spawn(move || drain(err, log)));
        }
        Server {
            child,
            log,
            readers,
        }
    }

    /// Stop the server and return everything captured. Joining the reader
    /// threads (rather than sleeping a guessed amount) blocks exactly until
    /// each has drained its pipe to EOF, which follows promptly once `wait()`
    /// confirms the process has exited and closed its ends.
    ///
    /// Returns the log, plus what the server left behind when it exited on its
    /// own after SIGTERM: browsers still running for `profile_root` (they are
    /// killed afterwards either way). `None` means it ignored SIGTERM.
    fn finish(mut self, profile_root: &std::path::Path) -> (Option<Vec<String>>, String) {
        let leftovers = terminate(&mut self.child, Duration::from_secs(10))
            .then(|| leftover_browsers(profile_root));
        kill_group(&mut self.child);
        kill_browsers(profile_root);
        for r in self.readers.drain(..) {
            let _ = r.join();
        }
        let log = self.log.lock().unwrap_or_else(|e| e.into_inner()).clone();
        (leftovers, log)
    }
}

fn sb_bin() -> &'static str {
    env!("CARGO_BIN_EXE_sb")
}

/// Find the sibling server binary. Missing binaries fail CI to prevent
/// release gates from silently skipping this test; local runs may skip.
fn server_bin_or_skip() -> Option<PathBuf> {
    let dir = PathBuf::from(sb_bin()).parent()?.to_path_buf();
    let name = if cfg!(windows) {
        "silverbullet.exe"
    } else {
        "silverbullet"
    };
    let p = dir.join(name);
    if p.exists() {
        return Some(p);
    }
    if std::env::var("CI").is_ok() {
        panic!(
            "runtime_multi_e2e: no `silverbullet` server binary at {} — this test drives the \
             real server, so it cannot run without one. Refusing to skip in CI: run the suite as \
             `cargo test --workspace --all-features`, which builds every bin into that directory.",
            p.display()
        );
    }
    eprintln!("skipping runtime_multi_e2e: silverbullet server binary not built");
    None
}

/// Run `sb` with an isolated config home and capture stdout/stderr/exit code.
fn run_sb(args: &[&str], config_home: &std::path::Path) -> (i32, String, String) {
    let out = Command::new(sb_bin())
        .args(args)
        .env("XDG_CONFIG_HOME", config_home)
        .output()
        .expect("spawn sb");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

/// A multi-space server under `root`, with the runtime API enabled for each
/// of `spaces` (name, URL prefix, folder): the server, its base URL and an
/// admin token.
fn boot_multi(
    server: &std::path::Path,
    chrome: &str,
    root: &std::path::Path,
    spaces: &[(&str, &str, &str)],
) -> (Server, String, String) {
    let chrome_data = root.join(".chrome-data");

    // Provision the root through the real `setup` subcommand: admin account +
    // spaces.json, no first space (the spaces are created over the admin API).
    let out = Command::new(server)
        .arg("setup")
        .arg(root)
        .arg("--admin")
        .arg(format!("{ADMIN_USER}:{ADMIN_PASSWORD}"))
        .output()
        .expect("spawn silverbullet setup");
    assert!(
        out.status.success(),
        "setup failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let port = free_port();
    let mut cmd = Command::new(server);
    cmd.arg(root)
        .args(["-p", &port.to_string(), "-L", "127.0.0.1"])
        .env_remove("SB_MULTI_SPACE")
        .env("RUST_LOG", "info")
        .env("SB_DISABLE_SERVICE_WORKER", "1")
        .env("SB_CHROME_PATH", chrome)
        .env("SB_CHROME_DATA_DIR", &chrome_data);
    let server_proc = Server::spawn(cmd);

    let base = format!("http://127.0.0.1:{port}");

    // Wait for the multi stack: the admin API answers 401 once it's mounted.
    let probe = silverbullet_server_common::http_client::blocking_client_builder()
        .build()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(r) = probe
            .get(format!("{base}/.dashboard/api/admin/spaces"))
            .send()
        {
            if r.status().as_u16() == 401 {
                break;
            }
        }
        assert!(Instant::now() < deadline, "server did not boot in time");
        std::thread::sleep(Duration::from_millis(200));
    }

    let admin = silverbullet_server_common::http_client::blocking_client_builder()
        .cookie_store(true)
        .build()
        .unwrap();
    let r = admin
        .post(format!("{base}/.dashboard/api/login"))
        .json(&serde_json::json!({ "username": ADMIN_USER, "password": ADMIN_PASSWORD }))
        .send()
        .unwrap_or_else(|error| {
            panic!(
                "admin login request failed: {error}; server log: {}",
                server_proc.log.lock().unwrap()
            )
        });
    assert!(r.status().is_success(), "admin login failed");

    for (name, prefix, folder) in spaces {
        let r = admin
            .post(format!("{base}/.dashboard/api/admin/spaces"))
            .json(&serde_json::json!({
                "name": name,
                "folder": folder,
                "binding": { "prefix": prefix },
                "runtimeApi": true
            }))
            .send()
            .unwrap();
        assert!(
            r.status().is_success(),
            "creating space {name} failed: {}",
            r.text().unwrap_or_default()
        );
    }

    let r = admin
        .post(format!(
            "{base}/.dashboard/api/admin/users/{ADMIN_USER}/tokens"
        ))
        .json(&serde_json::json!({ "name": "e2e" }))
        .send()
        .unwrap();
    assert!(r.status().is_success(), "token creation failed");
    let token = r.json::<serde_json::Value>().unwrap()["token"]
        .as_str()
        .expect("token in response")
        .to_string();

    (server_proc, base, token)
}

#[test]
fn runtime_api_serves_two_spaces_from_isolated_chrome() {
    let Some(chrome) = test_chrome_or_skip("runtime_multi_e2e") else {
        return;
    };
    let Some(server) = server_bin_or_skip() else {
        return;
    };

    let root = tempfile::tempdir().unwrap();
    let sb_config = tempfile::tempdir().unwrap();
    let chrome_data = root.path().join(".chrome-data");
    let (server_proc, base, token) = boot_multi(
        &server,
        &chrome,
        root.path(),
        &[
            ("Root", "/root", "spaceRoot"),
            ("Notes", "/notes", "spaceNotes"),
        ],
    );

    // A distinguishing page per space, written before any runtime call so the
    // headless client picks it up on its initial sync.
    std::fs::write(
        root.path().join("spaceRoot").join("Marker.md"),
        "marker-from-root-space\n",
    )
    .unwrap();
    std::fs::write(
        root.path().join("spaceNotes").join("Marker.md"),
        "marker-from-notes-space\n",
    )
    .unwrap();

    let root_url = format!("{base}/root");
    let (code, _, stderr) = run_sb(&["--url", &root_url, "eval", "1 + 1"], sb_config.path());
    assert_ne!(code, 0, "anonymous eval should fail");
    assert!(
        stderr.contains("401")
            || stderr.to_lowercase().contains("unauthor")
            || stderr.contains("authentication required"),
        "expected an auth error, got: {stderr}"
    );

    // Each space answers with its own marker. The first call also pays for the
    // browser launch and the client's first sync, so allow a generous window.
    for (prefix, expected) in [
        ("/root", "marker-from-root-space"),
        ("/notes", "marker-from-notes-space"),
    ] {
        let url = format!("{base}{prefix}");
        // Must stay comfortably above the pool's LAUNCH_TIMEOUT (120s in
        // server-runtime-chrome/src/pool.rs): the first space's eval pays for
        // the browser launch plus a full client boot and sync.
        let deadline = Instant::now() + Duration::from_secs(180);
        #[allow(unused_assignments)]
        let mut last = String::new();
        loop {
            let (code, stdout, stderr) = run_sb(
                &[
                    "--url",
                    &url,
                    "--token",
                    &token,
                    "eval",
                    "space.readPage(\"Marker\")",
                ],
                sb_config.path(),
            );
            if code == 0 && stdout.contains(expected) {
                break;
            }
            last = format!("code={code} stdout={stdout:?} stderr={stderr:?}");
            if Instant::now() >= deadline {
                let (_, log) = server_proc.finish(&chrome_data);
                panic!(
                    "space at {url:?} never returned {expected:?}\nlast: {last}\n\
                     --- server log ---\n{log}"
                );
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }

    // Stop the server before asserting on its Chrome: a server that leaves its
    // browsers running after SIGTERM leaks them in production too.
    let (leftovers, log) = server_proc.finish(&chrome_data);
    let leftovers =
        leftovers.unwrap_or_else(|| panic!("server ignored SIGTERM\n--- server log ---\n{log}"));
    assert!(
        leftovers.is_empty(),
        "Chrome outlived the server:\n{}\n--- server log ---\n{log}",
        leftovers.join("\n")
    );
    let launches = log.matches("launching isolated headless Chrome").count();
    assert_eq!(
        launches, 2,
        "expected one isolated Chrome launch per space, saw {launches}\n--- server log ---\n{log}"
    );
}

/// Runs `sb` against `url` with `token` until `sb lua` answers, which pays for
/// the browser launch and the client's first sync.
fn wait_for_runtime(url: &str, token: &str, config_home: &std::path::Path) {
    // Above the pool's LAUNCH_TIMEOUT (120s in server-runtime-chrome/src/pool.rs).
    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        let (code, stdout, stderr) = run_sb(
            &["--url", url, "--token", token, "lua", "1 + 1"],
            config_home,
        );
        if code == 0 && stdout.trim() == "2" {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "runtime at {url} never answered: code={code} stdout={stdout:?} stderr={stderr:?}"
        );
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// Runs `sb fs write <path> --create` with `content` on stdin.
fn write_page(
    url: &str,
    token: &str,
    path: &str,
    content: &str,
    config_home: &std::path::Path,
) -> (i32, String, String) {
    let mut child = Command::new(sb_bin())
        .args([
            "--url",
            url,
            "--token",
            token,
            "--timeout",
            "60",
            "--text",
            "fs",
            "write",
            path,
            "--create",
            "--file",
            "-",
        ])
        .env("XDG_CONFIG_HOME", config_home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn sb");
    std::io::Write::write_all(&mut child.stdin.take().unwrap(), content.as_bytes()).unwrap();
    let out = child.wait_with_output().expect("wait for sb");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn script_write_reports_its_load_error() {
    let Some(chrome) = test_chrome_or_skip("runtime_multi_e2e") else {
        return;
    };
    let Some(server) = server_bin_or_skip() else {
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let sb_config = tempfile::tempdir().unwrap();
    let chrome_data = root.path().join(".chrome-data");
    let (server_proc, base, token) = boot_multi(
        &server,
        &chrome,
        root.path(),
        &[("Notes", "/notes", "spaceNotes")],
    );
    let url = format!("{base}/notes");
    wait_for_runtime(&url, &token, sb_config.path());

    let (code, stdout, stderr) = write_page(
        &url,
        &token,
        "Library/Tools.md",
        "# Tools\n```space-lua\nfunction tools_ping() return 1 end\n```\n",
        sb_config.path(),
    );
    let clean = (code, stdout, stderr);

    let (code, stdout, stderr) = write_page(
        &url,
        &token,
        "Library/Broken.md",
        "# Broken\n```space-lua\nlocal x = = 1\n```\n",
        sb_config.path(),
    );
    let (_, log) = server_proc.finish(&chrome_data);

    assert_eq!(
        clean.0, 0,
        "clean write: {clean:?}\n--- server log ---\n{log}"
    );
    assert!(
        clean.1.starts_with("Wrote Library/Tools.md (revision "),
        "{clean:?}"
    );
    assert_eq!(
        clean.2, "Its Space Lua and Space Style were reloaded without errors.\n",
        "{clean:?}\n--- server log ---\n{log}"
    );

    assert_eq!(
        code, 9,
        "stdout={stdout:?} stderr={stderr:?}\n--- server log ---\n{log}"
    );
    assert!(
        stdout.starts_with("Wrote Library/Broken.md (revision "),
        "{stdout}"
    );
    assert!(
        stderr.contains("reloaded, but have problems") && stderr.contains("Load errors:"),
        "{stderr}\n--- server log ---\n{log}"
    );
    assert!(
        stderr.ends_with(
            "Exit code 9: Library/Broken.md was written, but its Space Lua/Style has problems.\n"
        ),
        "{stderr}"
    );
    assert_eq!(
        std::fs::read_to_string(root.path().join("spaceNotes").join("Library/Broken.md")).unwrap(),
        "# Broken\n```space-lua\nlocal x = = 1\n```\n"
    );
}
