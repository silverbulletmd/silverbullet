//! Whether headless Chrome runs inside its own sandbox. It does unless it
//! cannot: Chrome refuses its sandbox as root, and in a container whose
//! seccomp profile blocks user namespaces it finds no usable one. The first
//! launch that gets an answer finds out: when Chrome says the sandbox is why
//! it could not start, it falls back to `--no-sandbox` with one warning
//! naming the reason, and every later launch follows that answer. Any other
//! launch failure is returned as is and decides nothing.

use std::path::Path;
use std::sync::Mutex as StdMutex;

use silverbullet_server::runtime::ChromeSandbox;

use crate::config::ChromeConfig;
use crate::supervisor::{launch_browser, OwnedBrowser};

pub(crate) struct SandboxChoice {
    decided: StdMutex<Option<ChromeSandbox>>,
    /// Held by the launch that finds out, so that it is found out once.
    deciding: tokio::sync::Mutex<()>,
}

impl SandboxChoice {
    /// Decided up front when `runtime.chromeNoSandbox` is set.
    pub(crate) fn new(config: &ChromeConfig) -> Self {
        let decided = config
            .no_sandbox
            .then(|| unsandboxed("runtime.chromeNoSandbox is set in server.json".to_owned()));
        SandboxChoice {
            decided: StdMutex::new(decided),
            deciding: tokio::sync::Mutex::new(()),
        }
    }

    /// `None` until the first launch.
    pub(crate) fn get(&self) -> Option<ChromeSandbox> {
        self.decided
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn set(&self, sandbox: ChromeSandbox) {
        *self.decided.lock().unwrap_or_else(|e| e.into_inner()) = Some(sandbox);
    }

    /// Launches a browser on `profile`: sandboxed unless that was found not
    /// to work. The first launch tries the sandbox, and starts without it
    /// only when the sandboxed launch fails for a reason that is the
    /// sandbox's (see [`sandbox_failure`]) and one without it works.
    pub(crate) async fn launch(
        &self,
        config: &ChromeConfig,
        profile: &Path,
    ) -> Result<OwnedBrowser, String> {
        self.launch_with(
            |sandboxed| launch_browser(config, profile, sandboxed),
            || {
                // The failed launch may have left its lock in the profile.
                crate::pool::clear_singleton_markers(profile)
            },
        )
        .await
    }

    /// [`Self::launch`] over any launcher, so the decision can be tested
    /// without a Chrome. `launch(true)` starts sandboxed; `before_retry`
    /// runs between a failed sandboxed launch and the retry without it.
    async fn launch_with<B, F, Fut>(
        &self,
        launch: F,
        before_retry: impl FnOnce(),
    ) -> Result<B, String>
    where
        F: Fn(bool) -> Fut,
        Fut: std::future::Future<Output = Result<B, String>>,
    {
        if let Some(decided) = self.get() {
            return launch(decided == ChromeSandbox::Sandboxed).await;
        }
        let _deciding = self.deciding.lock().await;
        if let Some(decided) = self.get() {
            return launch(decided == ChromeSandbox::Sandboxed).await;
        }
        match launch(true).await {
            Ok(browser) => {
                tracing::info!("headless Chrome runs sandboxed");
                self.set(ChromeSandbox::Sandboxed);
                Ok(browser)
            }
            Err(error) => {
                // Not the sandbox's fault (a timeout, a full disk, a stale
                // lock): report it and try the sandbox again next time,
                // rather than turning it off for good.
                let Some(reason) = sandbox_failure(&error) else {
                    return Err(error);
                };
                before_retry();
                // Neither starts: something else is wrong too, so nothing is
                // decided.
                let browser = launch(false).await.map_err(|_| error.clone())?;
                self.set(unsandboxed(reason));
                Ok(browser)
            }
        }
    }
}

/// Logs the one warning that Chrome runs without its sandbox.
fn unsandboxed(reason: String) -> ChromeSandbox {
    tracing::warn!("headless Chrome runs without its sandbox: {reason}");
    ChromeSandbox::Unsandboxed { reason }
}

/// Why a sandboxed launch failed, when what Chrome said shows the sandbox
/// is the reason; `None` for any other failure.
fn sandbox_failure(error: &str) -> Option<String> {
    if error.contains("Running as root without --no-sandbox") {
        Some("Chrome runs as root, where it cannot use its sandbox".into())
    } else if error.contains("No usable sandbox")
        || error.contains("Failed to move to new namespace")
        // The zygote's namespace sandbox refused (seen on Railway): a fatal
        // check in the zygote host or in the sandbox's credential setup.
        || (error.contains("FATAL:zygote_host_impl_linux.cc")
            && error.contains("Operation not permitted"))
        || error.contains("sandbox/linux/services/credentials.cc")
    {
        Some(
            "Chrome found no usable sandbox (user namespaces are unavailable; \
             Docker's default seccomp profile blocks them)"
                .into(),
        )
    } else if error.contains("SUID sandbox helper binary") {
        Some("Chrome's setuid sandbox helper is not set up correctly".into())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::pool::ChromePool;

    #[derive(Clone, Default)]
    struct Logs(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Logs {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Logs {
        fn sandbox_warnings(&self) -> Vec<String> {
            String::from_utf8_lossy(&self.0.lock().unwrap())
                .lines()
                .filter(|line| line.contains("WARN") && line.contains("sandbox"))
                .map(str::to_owned)
                .collect()
        }
    }

    /// The Chrome the server would use here; `None` (the test is skipped)
    /// without one.
    fn real_chrome() -> Option<String> {
        let env = |key| std::env::var(key).ok().filter(|v: &String| !v.is_empty());
        let chrome = env("SB_CHROME_PATH")
            .or_else(|| env("CHROMIUM_PATH"))
            .or_else(crate::config::find_chrome);
        if chrome.is_none() {
            eprintln!("skipping: no Chrome or Chromium found");
        }
        chrome
    }

    #[cfg(unix)]
    fn is_root() -> bool {
        std::process::Command::new("id")
            .arg("-u")
            .output()
            .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).trim() == "0")
    }

    fn has_no_sandbox_flag(browser: &OwnedBrowser) -> bool {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
        let (pid, _) = browser.identity.expect("the browser's process");
        let pid = Pid::from_u32(pid);
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        let process = system.process(pid).expect("the browser is running");
        assert!(!process.cmd().is_empty(), "no command line for {pid}");
        process.cmd().iter().any(|arg| arg == "--no-sandbox")
    }

    struct Launched {
        /// What the pool reports after the launches.
        sandbox: Option<ChromeSandbox>,
        /// Per launch: whether it ran with `--no-sandbox`.
        no_sandbox_flags: Vec<bool>,
        warnings: Vec<String>,
    }

    /// Launches `count` browsers, one after another, through one pool's
    /// sandbox choice.
    fn launch(chrome: String, no_sandbox: bool, count: usize) -> Launched {
        let profiles = tempfile::tempdir().unwrap();
        let config = ChromeConfig {
            chrome_path: chrome,
            user_data_dir: profiles.path().to_string_lossy().into_owned(),
            show: false,
            log_console: false,
            no_sandbox,
        };
        let logs = Logs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .finish();
        let (sandbox, no_sandbox_flags) = tracing::subscriber::with_default(subscriber, || {
            let pool = ChromePool::new(config.clone()).unwrap();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut flags = Vec::new();
            for i in 0..count {
                let profile = profiles.path().join(format!("profile-{i}"));
                std::fs::create_dir_all(&profile).unwrap();
                let mut browser = rt.block_on(pool.sandbox.launch(&config, &profile)).unwrap();
                flags.push(has_no_sandbox_flag(&browser));
                rt.block_on(browser.shutdown(false)).unwrap();
            }
            (pool.sandbox(), flags)
        });
        Launched {
            sandbox,
            no_sandbox_flags,
            warnings: logs.sandbox_warnings(),
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn chrome_starts_sandboxed_when_possible() {
        if cfg!(target_os = "linux") && is_root() {
            eprintln!("skipping: Chrome has no sandbox as root");
            return;
        }
        let Some(chrome) = real_chrome() else {
            return;
        };
        let launched = launch(chrome, false, 2);
        if let Some(ChromeSandbox::Unsandboxed { reason }) = &launched.sandbox {
            // Chrome's own verdict: no user namespaces here (a container
            // under Docker's default seccomp profile, or Ubuntu's AppArmor
            // restriction). Run with SB_REQUIRE_CHROME_SANDBOX=1 where the
            // sandbox must work.
            let required = std::env::var("SB_REQUIRE_CHROME_SANDBOX").is_ok_and(|v| v == "1");
            if cfg!(target_os = "linux") && reason.contains("no usable sandbox") && !required {
                eprintln!("skipping: {reason}");
                return;
            }
        }
        assert_eq!(launched.sandbox, Some(ChromeSandbox::Sandboxed));
        assert_eq!(launched.no_sandbox_flags, [false, false]);
        assert!(launched.warnings.is_empty(), "{:?}", launched.warnings);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn chrome_falls_back_without_sandbox_as_root() {
        if !is_root() {
            eprintln!("skipping: not root");
            return;
        }
        let Some(chrome) = real_chrome() else {
            return;
        };
        let launched = launch(chrome, false, 2);
        let Some(ChromeSandbox::Unsandboxed { reason }) = launched.sandbox else {
            panic!("{:?}", launched.sandbox);
        };
        assert!(reason.contains("root"), "{reason}");
        assert_eq!(launched.no_sandbox_flags, [true, true]);
        assert_eq!(launched.warnings.len(), 1, "{:?}", launched.warnings);
        assert!(
            launched.warnings[0].contains(&reason),
            "{:?}",
            launched.warnings
        );
    }

    #[test]
    fn chrome_no_sandbox_setting_forces_fallback() {
        let reason = "runtime.chromeNoSandbox is set in server.json".to_owned();
        let expected = Some(ChromeSandbox::Unsandboxed {
            reason: reason.clone(),
        });
        let config = ChromeConfig {
            chrome_path: "/nonexistent/chrome".into(),
            user_data_dir: "/tmp/sb-sandbox-test".into(),
            show: false,
            log_console: false,
            no_sandbox: true,
        };
        assert_eq!(SandboxChoice::new(&config).get(), expected);
        let Some(chrome) = real_chrome() else {
            return;
        };
        let launched = launch(chrome, true, 2);
        assert_eq!(launched.sandbox, expected);
        assert_eq!(launched.no_sandbox_flags, [true, true]);
        assert_eq!(launched.warnings.len(), 1, "{:?}", launched.warnings);
        assert!(
            launched.warnings[0].contains(&reason),
            "{:?}",
            launched.warnings
        );
    }

    #[test]
    fn the_reason_names_what_chrome_said() {
        assert_eq!(
            sandbox_failure("browser launch: exited, stderr: \"[0:ERROR] Running as root without --no-sandbox is not supported.\"").as_deref(),
            Some("Chrome runs as root, where it cannot use its sandbox")
        );
        assert!(sandbox_failure("... FATAL ... No usable sandbox! ...")
            .is_some_and(|reason| reason.contains("seccomp")));
        assert!(sandbox_failure("zygote_host_impl_linux.cc: Failed to move to new namespace: errno = Operation not permitted").is_some());
        assert!(sandbox_failure(
            "The SUID sandbox helper binary was found, but is not configured correctly"
        )
        .is_some());
        // Railway: the zygote cannot set up the namespace sandbox.
        for railway in [
            "browser launch: exited, stderr: \"[1:1:1214/140156.123456:FATAL:zygote_host_impl_linux.cc(211)] Check failed: . : Operation not permitted (1)\"",
            "[7:7:1214/140156.123456:FATAL:sandbox/linux/services/credentials.cc:306] Check failed: . : Permission denied (13)",
        ] {
            assert!(
                sandbox_failure(railway).is_some_and(|reason| reason.contains("no usable sandbox")),
                "{railway}"
            );
        }
        assert_eq!(sandbox_failure("browser launch: timed out\nmore"), None);
        assert_eq!(sandbox_failure("SingletonLock: File exists"), None);
    }

    /// A launcher that fails with each of `failures` in turn (`None` starts),
    /// recording whether each launch was sandboxed.
    struct FakeChrome {
        outcomes: Mutex<std::collections::VecDeque<Option<&'static str>>>,
        sandboxed: Mutex<Vec<bool>>,
    }

    impl FakeChrome {
        fn new(outcomes: &[Option<&'static str>]) -> Self {
            FakeChrome {
                outcomes: Mutex::new(outcomes.iter().copied().collect()),
                sandboxed: Mutex::new(Vec::new()),
            }
        }

        async fn launch(&self, sandboxed: bool) -> Result<(), String> {
            self.sandboxed.lock().unwrap().push(sandboxed);
            match self.outcomes.lock().unwrap().pop_front().flatten() {
                None => Ok(()),
                Some(error) => Err(error.to_owned()),
            }
        }
    }

    fn choice() -> SandboxChoice {
        SandboxChoice::new(&ChromeConfig {
            chrome_path: "/nonexistent/chrome".into(),
            user_data_dir: "/tmp/sb-sandbox-test".into(),
            show: false,
            log_console: false,
            no_sandbox: false,
        })
    }

    #[test]
    fn a_failure_that_is_not_the_sandboxs_keeps_the_sandbox() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let chrome = FakeChrome::new(&[Some("browser launch: timed out"), None]);
        let choice = choice();
        let retried = std::cell::Cell::new(false);
        let first = rt.block_on(choice.launch_with(|s| chrome.launch(s), || retried.set(true)));
        assert_eq!(first, Err("browser launch: timed out".to_owned()));
        assert!(!retried.get(), "no retry without the sandbox");
        assert_eq!(choice.get(), None, "nothing is decided");
        // The next launch tries the sandbox again, and it works.
        rt.block_on(choice.launch_with(|s| chrome.launch(s), || ()))
            .unwrap();
        assert_eq!(choice.get(), Some(ChromeSandbox::Sandboxed));
        assert_eq!(*chrome.sandboxed.lock().unwrap(), [true, true]);
    }

    #[test]
    fn a_sandbox_failure_falls_back_and_is_kept() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let chrome = FakeChrome::new(&[Some("FATAL: No usable sandbox!"), None, None]);
        let choice = choice();
        let retried = std::cell::Cell::new(false);
        rt.block_on(choice.launch_with(|s| chrome.launch(s), || retried.set(true)))
            .unwrap();
        assert!(retried.get());
        assert!(matches!(
            choice.get(),
            Some(ChromeSandbox::Unsandboxed { reason }) if reason.contains("no usable sandbox")
        ));
        rt.block_on(choice.launch_with(|s| chrome.launch(s), || ()))
            .unwrap();
        assert_eq!(*chrome.sandboxed.lock().unwrap(), [true, false, false]);
    }

    #[test]
    fn a_sandbox_failure_whose_retry_fails_decides_nothing() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let chrome = FakeChrome::new(&[
            Some("Running as root without --no-sandbox is not supported"),
            Some("disk full"),
        ]);
        let choice = choice();
        let result = rt.block_on(choice.launch_with(|s| chrome.launch(s), || ()));
        assert_eq!(
            result,
            Err("Running as root without --no-sandbox is not supported".to_owned())
        );
        assert_eq!(choice.get(), None);
    }
}
