mod support;

use axum::http::{Method, StatusCode};
use serde_json::{json, Value};
use silverbullet_server::auth::access::AccessLevel;
use silverbullet_server::auth::mcp::grants::{
    GrantAccess, GrantAttribution, GrantSpace, GrantUpdate,
};
use silverbullet_server::auth::McpOrigin;
use silverbullet_server_mcp::{
    Caller, CallerCredential, HostError, McpHost, SpaceRequest, ToolSet, Tools,
};
use support::{Fixture, RESOURCE};

fn get(path: &str) -> SpaceRequest {
    SpaceRequest {
        method: Method::GET,
        path_and_query: path.into(),
        body: Vec::new(),
        headers: Vec::new(),
    }
}

fn put(path: &str, body: &str) -> SpaceRequest {
    SpaceRequest {
        method: Method::PUT,
        path_and_query: path.into(),
        body: body.as_bytes().to_vec(),
        headers: Vec::new(),
    }
}

fn space(fixture: &Fixture, name: &str, prefix: &str, members: Value) -> String {
    fixture.space(name, prefix, "none", members)
}

fn writable(fixture: &Fixture, name: &str, prefix: &str) -> String {
    space(
        fixture,
        name,
        prefix,
        json!({"writer-one": {"role": "write"}}),
    )
}

fn hidden() -> GrantAttribution {
    GrantAttribution::default()
}

fn shown(label: &str) -> GrantAttribution {
    GrantAttribution {
        show: true,
        label: label.into(),
    }
}

/// A grant to `user` of `spaces`, and the caller `/.mcp` authenticates its
/// token as.
fn connect(
    fixture: &Fixture,
    user: &str,
    spaces: &[(&str, GrantAccess)],
    attribution: GrantAttribution,
) -> (String, Caller) {
    let (token, _) = fixture.grant_with(user, spaces, attribution, RESOURCE);
    let caller = fixture.authenticate(&token);
    (token, caller)
}

fn grant_id(caller: &Caller) -> String {
    match &caller.credential {
        CallerCredential::Grant { grant_id, .. } => grant_id.clone(),
        CallerCredential::Local => unreachable!(),
    }
}

fn granted(caller: &Caller) -> Vec<(String, AccessLevel)> {
    match &caller.credential {
        CallerCredential::Grant { spaces, .. } => spaces
            .iter()
            .map(|(id, level)| (id.clone(), *level))
            .collect(),
        CallerCredential::Local => unreachable!(),
    }
}

#[tokio::test]
async fn read_grant_forwards_read_cap() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (_, caller) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Read)],
        hidden(),
    );
    assert_eq!(granted(&caller), [(alpha.clone(), AccessLevel::Read)]);
    assert_eq!(
        fixture.host.forward_origin(&caller, &alpha).unwrap(),
        McpOrigin {
            agent: None,
            level_cap: Some(AccessLevel::Read),
        }
    );
}

#[tokio::test]
async fn write_grant_forwards_no_cap() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (_, caller) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Write)],
        hidden(),
    );
    assert_eq!(granted(&caller), [(alpha.clone(), AccessLevel::Write)]);
    assert_eq!(
        fixture.host.forward_origin(&caller, &alpha).unwrap(),
        McpOrigin::default()
    );
}

#[tokio::test]
async fn shown_attribution_forwards_label() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (_, caller) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Write)],
        shown("Notes Helper"),
    );
    assert_eq!(caller.agent.as_deref(), Some("Notes Helper"));
    assert_eq!(
        fixture.host.forward_origin(&caller, &alpha).unwrap(),
        McpOrigin {
            agent: Some("Notes Helper".into()),
            level_cap: None,
        }
    );
}

#[tokio::test]
async fn hidden_attribution_forwards_none() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (_, caller) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Read)],
        GrantAttribution {
            show: false,
            label: "Notes Helper".into(),
        },
    );
    assert_eq!(caller.agent, None);
    assert_eq!(
        fixture.host.forward_origin(&caller, &alpha).unwrap().agent,
        None
    );
}

#[tokio::test]
async fn read_grant_write_is_read_only_error() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (_, caller) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Read)],
        hidden(),
    );
    let read = fixture
        .host
        .request(&caller, &alpha, get("/.fs/index.md"))
        .await
        .unwrap();
    assert_eq!(read.status, StatusCode::OK);
    match fixture
        .host
        .request(&caller, &alpha, put("/.fs/Garden.md", "# Garden"))
        .await
    {
        Err(HostError::ReadOnly(message)) => {
            assert_eq!(message, "Space \"Alpha\" is read-only for this connection.")
        }
        Err(other) => panic!("expected ReadOnly, got {other}"),
        Ok(response) => panic!("write answered {}", response.status),
    }

    let tools = Tools::new(fixture.host.clone(), "2.12.1");
    let result = tools
        .call(
            &caller,
            "write",
            json!({"space": alpha, "page": "Garden", "content": "# Garden"}),
        )
        .await;
    assert_eq!(result["isError"], true, "{result}");
    assert!(
        result.to_string().contains("read-only for this connection"),
        "{result}"
    );
    let missing = fixture
        .host
        .request(&caller, &alpha, get("/.fs/Garden.md"))
        .await
        .unwrap();
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn grant_space_person_lost_is_not_available() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let (token, _) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Write)],
        hidden(),
    );

    let mut config = fixture.config(&alpha);
    config.members = serde_json::from_value(json!({"writer-one": {"role": "read"}})).unwrap();
    fixture.manager.update(&alpha, config).unwrap();
    let demoted = fixture.authenticate(&token);
    let spaces = fixture.host.spaces(&demoted);
    assert_eq!(spaces.len(), 1);
    assert!(spaces[0].read_only);
    assert!(fixture
        .host
        .request(&demoted, &alpha, get("/.fs/index.md"))
        .await
        .is_ok());
    assert!(matches!(
        fixture
            .host
            .request(&demoted, &alpha, put("/.fs/Garden.md", "# Garden"))
            .await,
        Err(HostError::ReadOnly(_))
    ));

    let mut config = fixture.config(&alpha);
    config.members = serde_json::from_value(json!({})).unwrap();
    fixture.manager.update(&alpha, config).unwrap();
    let removed = fixture.authenticate(&token);
    assert!(fixture.host.spaces(&removed).is_empty());
    assert!(matches!(
        fixture
            .host
            .request(&removed, &alpha, get("/.fs/index.md"))
            .await,
        Err(HostError::NotAvailable(_))
    ));
}

#[tokio::test]
async fn reader_can_use_read_grant() {
    let fixture = Fixture::new();
    let alpha = space(
        &fixture,
        "Alpha",
        "/alpha",
        json!({"reader": {"role": "read"}}),
    );
    let (_, caller) = connect(&fixture, "reader", &[(&alpha, GrantAccess::Read)], hidden());
    let spaces = fixture.host.spaces(&caller);
    assert_eq!(spaces.len(), 1);
    assert_eq!(spaces[0].id, alpha);
    assert!(spaces[0].read_only);
    assert!(!spaces[0].runtime);

    let tools = Tools::new(fixture.host.clone(), "2.12.1");
    let result = tools
        .call(&caller, "read", json!({"space": alpha, "page": "index"}))
        .await;
    assert_ne!(result["isError"], true, "{result}");
    assert!(
        result.to_string().contains("Welcome to your new space"),
        "{result}"
    );
}

#[tokio::test]
async fn grant_edit_applies_next_call() {
    let fixture = Fixture::new();
    let alpha = writable(&fixture, "Alpha", "/alpha");
    let beta = writable(&fixture, "Beta", "/beta");
    let (token, before) = connect(
        &fixture,
        "writer-one",
        &[(&alpha, GrantAccess::Write)],
        hidden(),
    );
    assert!(matches!(
        fixture
            .host
            .request(&before, &beta, get("/.fs/index.md"))
            .await,
        Err(HostError::NotAvailable(_))
    ));

    fixture
        .grants
        .update(
            &grant_id(&before),
            "writer-one",
            GrantUpdate {
                spaces: Some(vec![
                    GrantSpace {
                        id: alpha.clone(),
                        access: GrantAccess::Read,
                    },
                    GrantSpace {
                        id: beta.clone(),
                        access: GrantAccess::Write,
                    },
                ]),
                attribution: Some(shown("Notes Helper")),
            },
        )
        .unwrap()
        .unwrap();

    let after = fixture.authenticate(&token);
    assert_eq!(after.agent.as_deref(), Some("Notes Helper"));
    let mut expected = vec![
        (alpha.clone(), AccessLevel::Read),
        (beta.clone(), AccessLevel::Write),
    ];
    expected.sort();
    assert_eq!(granted(&after), expected);
    let beta_reply = fixture
        .host
        .request(&after, &beta, get("/.fs/index.md"))
        .await
        .unwrap();
    assert_eq!(beta_reply.status, StatusCode::OK);
    assert!(matches!(
        fixture
            .host
            .request(&after, &alpha, put("/.fs/Garden.md", "# Garden"))
            .await,
        Err(HostError::ReadOnly(_))
    ));
}
