//! Its own test binary: it sets proxy environment variables for the whole
//! process.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use reqwest::{Method, Url};
use silverbullet_server_common::egress::{EgressPolicy, Resolver};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Answers every request on the first read with `body`, counting connections.
async fn one_shot_server(body: &'static str) -> (u16, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let accepted = Arc::new(AtomicUsize::new(0));
    let count = accepted.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                let _ = stream.read(&mut chunk).await;
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    (port, accepted)
}

#[tokio::test]
async fn an_environment_proxy_never_sees_a_pinned_request() {
    let (proxy_port, proxy_hits) = one_shot_server("via-proxy").await;
    let (target_port, _) = one_shot_server("direct").await;
    let proxy = format!("http://127.0.0.1:{proxy_port}");
    for var in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "all_proxy",
    ] {
        std::env::set_var(var, &proxy);
    }
    std::env::remove_var("NO_PROXY");
    std::env::remove_var("no_proxy");

    let loopback: Resolver =
        Arc::new(|_| Box::pin(async { Ok(vec!["127.0.0.1".parse().unwrap()]) }));
    let policy = EgressPolicy::with_resolver(vec!["nas.test".into()], loopback);
    let resp = policy
        .send(
            Method::GET,
            Url::parse(&format!("http://nas.test:{target_port}/x")).unwrap(),
            &[],
            None,
        )
        .await
        .unwrap();
    assert_eq!(resp.text().await.unwrap(), "direct");
    assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);
}
