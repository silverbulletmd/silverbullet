use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

mod common;
use common::snapshot;

fn run(cwd: &Path, folder: Option<&Path>, requests: &[Value]) -> Vec<Value> {
    let mut command = Command::new(env!("CARGO_BIN_EXE_silverbullet"));
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("SB_") {
            command.env_remove(key);
        }
    }
    command
        .arg("mcp-stdio")
        .current_dir(cwd)
        .env("SB_FOLDER", cwd.join("not-the-space"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(folder) = folder {
        command.arg(folder);
    }
    let mut child = command.spawn().unwrap();
    {
        let input = child.stdin.as_mut().unwrap();
        for request in requests {
            writeln!(input, "{request}").unwrap();
        }
    }
    drop(child.stdin.take());
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).expect("stdout must contain only JSON-RPC"))
        .collect()
}

fn request(id: u32, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

#[test]
fn read_only_stdio_serves_the_requested_folder_without_writing() {
    let content = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    std::fs::write(content.path().join("Notes.md"), "# Notes\nrareorchid\n").unwrap();
    std::fs::write(
        content.path().join("Garden.md"),
        "---\ntags: meta/skill\ndescription: Local garden skill.\n---\nBody",
    )
    .unwrap();
    let before = snapshot(content.path());
    let replies = run(
        cwd.path(),
        Some(content.path()),
        &[
            request(
                1,
                "initialize",
                json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}),
            ),
            json!({"jsonrpc":"2.0", "method":"notifications/initialized"}),
            request(2, "tools/list", json!({})),
            request(3, "tools/call", json!({"name":"help", "arguments":{}})),
            request(
                4,
                "tools/call",
                json!({"name":"read", "arguments":{"space":"site","page":"Notes"}}),
            ),
            request(
                5,
                "tools/call",
                json!({"name":"search", "arguments":{"space":"site","text":"rareorchid"}}),
            ),
            request(
                6,
                "tools/call",
                json!({"name":"write", "arguments":{"space":"site","page":"New","content":"bad"}}),
            ),
            request(
                7,
                "tools/call",
                json!({"name":"lua", "arguments":{"space":"site","code":"1+1"}}),
            ),
            request(
                8,
                "tools/call",
                json!({"name":"edit", "arguments":{"space":"site","page":"Notes","edits":[{"oldText":"rareorchid","newText":"changed"}]}}),
            ),
            request(
                9,
                "tools/call",
                json!({"name":"read", "arguments":{"space":"site","page":"Notes","rendered":true}}),
            ),
        ],
    );
    assert_eq!(replies.len(), 9);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-11-25");
    let tools: Vec<_> = replies[1]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(tools, ["help", "read", "search"]);
    assert_ne!(replies[2]["result"]["isError"], true, "{:?}", replies[2]);
    assert!(
        replies[2]["result"]
            .to_string()
            .contains("Local garden skill"),
        "{:?}",
        replies[2]
    );
    assert!(
        replies[3]["result"].to_string().contains("rareorchid"),
        "{:?}",
        replies[3]
    );
    assert!(
        replies[4]["result"].to_string().contains("Notes"),
        "{:?}",
        replies[4]
    );
    assert_eq!(replies[5]["result"]["isError"], true);
    assert_eq!(replies[6]["result"]["isError"], true);
    assert_eq!(replies[7]["result"]["isError"], true);
    assert_eq!(replies[8]["result"]["isError"], true);
    assert_eq!(snapshot(content.path()), before);
}

#[test]
fn defaults_to_current_directory() {
    let cwd = tempfile::tempdir().unwrap();
    std::fs::write(cwd.path().join("Local.md"), "local content").unwrap();
    let replies = run(
        cwd.path(),
        None,
        &[request(
            1,
            "tools/call",
            json!({"name":"read", "arguments":{"space":"site","page":"Local"}}),
        )],
    );
    assert!(
        replies[0]["result"].to_string().contains("local content"),
        "{:?}",
        replies[0]
    );
}

#[test]
fn responds_before_eof_and_sees_external_changes() {
    use std::io::{BufRead, BufReader};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let cwd = tempfile::tempdir().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_silverbullet"));
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("SB_") {
            command.env_remove(key);
        }
    }
    let mut child = Child(
        command
            .arg("mcp-stdio")
            .current_dir(cwd.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let stdout = child.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let line = line.unwrap();
            tx.send(serde_json::from_str::<Value>(&line).unwrap())
                .unwrap();
        }
    });
    let input = child.0.stdin.as_mut().unwrap();
    writeln!(input, "{}", request(1, "ping", json!({}))).unwrap();
    input.flush().unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap()["id"], 1);

    std::fs::write(cwd.path().join("New.md"), "neworchid").unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        writeln!(
            input,
            "{}",
            request(
                2,
                "tools/call",
                json!({"name":"search", "arguments":{"space":"site","text":"neworchid"}})
            )
        )
        .unwrap();
        input.flush().unwrap();
        let reply = rx.recv_timeout(Duration::from_secs(30)).unwrap();
        if reply["result"].to_string().contains("New") {
            break;
        }
        assert!(Instant::now() < deadline, "change was not indexed: {reply}");
        std::thread::sleep(Duration::from_millis(100));
    }
}
