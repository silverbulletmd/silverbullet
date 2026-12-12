use super::*;
use tempfile::tempdir;

fn new_grant(username: &str) -> NewGrant {
    NewGrant {
        username: username.into(),
        client_id: "https://notes-client.example.test/client.json".into(),
        client_name: "Notes Client".into(),
        client_kind: ClientKind::Cimd,
        verified_host: Some("notes-client.example.test".into()),
        redirect_host: "localhost".into(),
        resource: "https://notes.example.test/.mcp".into(),
        spaces: vec![GrantSpace {
            id: "space-1".into(),
            access: GrantAccess::Write,
        }],
        scope: "mcp".into(),
        attribution: GrantAttribution {
            show: true,
            label: "Notes Client".into(),
        },
        credential_version: Some("v1".into()),
    }
}

#[test]
fn create_get_and_reload() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    assert_eq!(grant.id.len(), 32);
    assert!(grant.id.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(grant.refresh_gen, 0);
    assert_eq!(grant.expires_at, now + REFRESH_TTL_SECS);
    assert_eq!(grant.resource, "https://notes.example.test/.mcp");
    assert_eq!(store.get_live(&grant.id, now), Some(grant.clone()));
    let restored = GrantStore::load(dir.path()).unwrap();
    assert_eq!(restored.get_live(&grant.id, now), Some(grant));
    let text = std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
    assert!(text.contains("\"clientKind\":\"cimd\""));
    assert!(text.contains("\"refreshGen\":0"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(FILE_NAME))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn rotate_advances_generation_and_slides_expiry() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    let later = now + 1000;
    let rotated = store.rotate(&grant.id, 0, later).unwrap();
    assert_eq!(rotated.refresh_gen, 1);
    assert_eq!(rotated.rotated_at, later);
    assert_eq!(rotated.expires_at, later + 7_776_000);
    let restored = GrantStore::load(dir.path()).unwrap();
    assert_eq!(restored.get_live(&grant.id, later).unwrap().refresh_gen, 1);
}

#[test]
fn previous_generation_within_grace_is_accepted_without_revoking() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    store.rotate(&grant.id, 0, now + 10).unwrap();
    let retried = store.rotate(&grant.id, 0, now + 40).unwrap();
    assert_eq!(retried.refresh_gen, 1);
    assert_eq!(retried.rotated_at, now + 10);
    assert!(store.get_live(&grant.id, now + 40).is_some());
    assert_eq!(store.rotate(&grant.id, 1, now + 41).unwrap().refresh_gen, 2);
}

#[test]
fn previous_generation_after_grace_revokes() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    store.rotate(&grant.id, 0, now + 10).unwrap();
    assert!(matches!(
        store.rotate(&grant.id, 0, now + 41),
        Err(RotateError::Reused)
    ));
    assert!(store.get_live(&grant.id, now + 41).is_none());
    assert!(matches!(
        store.rotate(&grant.id, 1, now + 42),
        Err(RotateError::Unknown)
    ));
    let restored = GrantStore::load(dir.path()).unwrap();
    assert!(restored.get_live(&grant.id, now + 42).is_none());
}

#[test]
fn older_generation_revokes_immediately() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    store.rotate(&grant.id, 0, now + 1).unwrap();
    store.rotate(&grant.id, 1, now + 2).unwrap();
    assert!(matches!(
        store.rotate(&grant.id, 0, now + 3),
        Err(RotateError::Reused)
    ));
    assert!(store.get_live(&grant.id, now + 3).is_none());

    let other = store.create(new_grant("river"), now).unwrap();
    assert!(matches!(
        store.rotate(&other.id, 5, now + 1),
        Err(RotateError::Reused)
    ));
    assert!(store.get_live(&other.id, now + 1).is_none());
    assert!(matches!(
        store.rotate("missing", 0, now),
        Err(RotateError::Unknown)
    ));
}

#[test]
fn expired_grant_is_not_live() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    assert!(store.get_live(&grant.id, grant.expires_at - 1).is_some());
    assert!(store.get_live(&grant.id, grant.expires_at).is_none());
    assert!(!store.has_live_grant_for_client(&grant.client_id, grant.expires_at));
    assert!(store.has_live_grant_for_client(&grant.client_id, now));
    assert!(matches!(
        store.rotate(&grant.id, 0, grant.expires_at),
        Err(RotateError::Unknown)
    ));

    let mut stale = grant.clone();
    stale.id = "0".repeat(32);
    stale.expires_at = 2;
    let records = BTreeMap::from([(stale.id.clone(), stale)]);
    std::fs::write(
        dir.path().join(FILE_NAME),
        serde_json::to_vec(&records).unwrap(),
    )
    .unwrap();
    let restored = GrantStore::load(dir.path()).unwrap();
    assert!(restored.list_all().is_empty());
    assert_eq!(
        std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap(),
        "{}"
    );
}

#[test]
fn touch_persists_at_most_hourly() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    let writes = store.writes();
    // The first use is always recorded.
    store.touch(&grant.id, now + 60);
    assert_eq!(store.writes(), writes + 1);
    assert_eq!(
        store.get_live(&grant.id, now + 60).unwrap().last_used_at,
        now + 60
    );
    store.touch(&grant.id, now + 3660);
    assert_eq!(store.writes(), writes + 1);
    let restored = GrantStore::load(dir.path()).unwrap();
    assert_eq!(
        restored.get_live(&grant.id, now).unwrap().last_used_at,
        now + 60
    );
    store.touch(&grant.id, now + 3661);
    assert_eq!(store.writes(), writes + 2);
    let restored = GrantStore::load(dir.path()).unwrap();
    assert_eq!(
        restored.get_live(&grant.id, now).unwrap().last_used_at,
        now + 3661
    );
    store.touch(&grant.id, now + 3700);
    store.touch("missing", now + 9000);
    assert_eq!(store.writes(), writes + 2);
}

#[test]
fn revoke_for_user_removes_only_theirs() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let first = store.create(new_grant("river"), now).unwrap();
    let second = store
        .create(
            NewGrant {
                client_id: "https://other-client.example.test/client.json".into(),
                ..new_grant("river")
            },
            now,
        )
        .unwrap();
    let other = store.create(new_grant("sky"), now).unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(store.list_for_user("river").len(), 2);
    assert_eq!(store.revoke_for_user("river").unwrap(), 2);
    assert!(store.list_for_user("river").is_empty());
    assert_eq!(store.list_all(), vec![other.clone()]);
    assert!(store.revoke(&other.id).unwrap());
    assert!(!store.revoke(&other.id).unwrap());
    let restored = GrantStore::load(dir.path()).unwrap();
    assert!(restored.list_all().is_empty());
}

#[test]
fn new_grant_has_never_been_used() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let grant = store.create(new_grant("river"), now_secs()).unwrap();
    assert_eq!(grant.last_used_at, 0);
}

#[test]
fn create_replaces_the_same_apps_grant() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let first = store.create(new_grant("river"), now).unwrap();
    let other_resource = store
        .create(
            NewGrant {
                resource: "https://other.example.test/.mcp".into(),
                ..new_grant("river")
            },
            now,
        )
        .unwrap();
    let other_client = store
        .create(
            NewGrant {
                client_id: "https://other-client.example.test/client.json".into(),
                ..new_grant("river")
            },
            now,
        )
        .unwrap();
    let other_user = store.create(new_grant("sky"), now).unwrap();
    let second = store.create(new_grant("river"), now + 5).unwrap();
    assert_ne!(first.id, second.id);
    assert!(store.get_live(&first.id, now + 5).is_none());
    for kept in [&second, &other_resource, &other_client, &other_user] {
        assert!(store.get_live(&kept.id, now + 5).is_some());
    }
    assert_eq!(store.list_for_user("river").len(), 3);
    let restored = GrantStore::load(dir.path()).unwrap();
    assert!(restored.get_live(&first.id, now + 5).is_none());
}

#[test]
fn create_is_capped_per_user() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let client = |i: usize| format!("https://client-{i}.example.test/client.json");
    let for_client = |i: usize| NewGrant {
        client_id: client(i),
        ..new_grant("river")
    };
    for i in 0..MAX_GRANTS_PER_USER {
        store.create(for_client(i), now).unwrap();
    }
    let resource = "https://notes.example.test/.mcp";
    assert!(!store.has_room_for("river", &client(MAX_GRANTS_PER_USER), resource, now));
    let refused = store
        .create(for_client(MAX_GRANTS_PER_USER), now)
        .unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::QuotaExceeded);
    assert_eq!(store.list_for_user("river").len(), MAX_GRANTS_PER_USER);
    // Re-consenting an app already connected replaces it, so it still fits.
    assert!(store.has_room_for("river", &client(0), resource, now));
    store.create(for_client(0), now).unwrap();
    assert_eq!(store.list_for_user("river").len(), MAX_GRANTS_PER_USER);
    assert!(store.has_room_for("sky", &client(0), resource, now));
    store.create(new_grant("sky"), now).unwrap();
}

#[test]
fn create_is_capped() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let template = store.create(new_grant("river"), now).unwrap();
    let records: BTreeMap<_, _> = (0..MAX_GRANTS)
        .map(|i| {
            let id = format!("{i:032x}");
            (
                id.clone(),
                Grant {
                    id,
                    username: format!("user-{i}"),
                    ..template.clone()
                },
            )
        })
        .collect();
    std::fs::write(
        dir.path().join(FILE_NAME),
        serde_json::to_vec(&records).unwrap(),
    )
    .unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    assert!(store.create(new_grant("river"), now).is_err());
    assert!(store.get_live(&format!("{:032x}", 0), now).is_some());
}

#[test]
fn legacy_grant_loads_as_hidden_write() {
    let dir = tempdir().unwrap();
    let now = now_secs();
    let id = "1".repeat(32);
    let record = serde_json::json!({
        id.clone(): {
            "id": id,
            "username": "river",
            "clientId": "https://notes-client.example.test/client.json",
            "clientName": "Notes Client",
            "clientKind": "cimd",
            "verifiedHost": "notes-client.example.test",
            "redirectHost": "localhost",
            "resource": "https://notes.example.test/.mcp",
            "spaces": ["s1"],
            "scope": "mcp",
            "access": "write",
            "credentialVersion": "v1",
            "createdAt": now,
            "lastUsedAt": 0,
            "expiresAt": now + 1000,
            "refreshGen": 0,
            "rotatedAt": now,
        }
    });
    std::fs::write(dir.path().join(FILE_NAME), record.to_string()).unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let grant = store.get_live(&id, now).unwrap();
    assert_eq!(
        grant.spaces,
        vec![GrantSpace {
            id: "s1".into(),
            access: GrantAccess::Write,
        }]
    );
    // Hidden, but with the label a new grant would start with.
    assert_eq!(
        grant.attribution,
        GrantAttribution {
            show: false,
            label: "Notes Client".into()
        }
    );
    let stored: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.path().join(FILE_NAME)).unwrap()).unwrap();
    assert!(stored[&id].get("access").is_none());
    assert_eq!(
        stored[&id]["spaces"],
        serde_json::json!([{"id": "s1", "access": "write"}])
    );
}

#[test]
fn update_changes_spaces_and_label() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    let spaces = vec![
        GrantSpace {
            id: "space-1".into(),
            access: GrantAccess::Read,
        },
        GrantSpace {
            id: "space-2".into(),
            access: GrantAccess::Write,
        },
    ];
    let updated = store
        .update(
            &grant.id,
            "river",
            GrantUpdate {
                spaces: Some(spaces.clone()),
                attribution: None,
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated.spaces, spaces);
    assert_eq!(updated.attribution, grant.attribution);

    let renamed = GrantAttribution {
        show: true,
        label: "Notes Helper".into(),
    };
    let updated = store
        .update(
            &grant.id,
            "river",
            GrantUpdate {
                spaces: None,
                attribution: Some(renamed.clone()),
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated.spaces, spaces);
    assert_eq!(updated.attribution, renamed);
    assert_eq!(updated.refresh_gen, grant.refresh_gen);
    assert_eq!(updated.expires_at, grant.expires_at);

    let restored = GrantStore::load(dir.path()).unwrap();
    assert_eq!(restored.get_live(&grant.id, now), Some(updated));
}

#[test]
fn update_refuses_other_users_grant() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    let writes = store.writes();
    let change = || GrantUpdate {
        spaces: Some(Vec::new()),
        attribution: None,
    };
    assert_eq!(store.update(&grant.id, "sky", change()).unwrap(), None);
    assert_eq!(store.update("missing", "river", change()).unwrap(), None);
    assert_eq!(store.writes(), writes);
    assert_eq!(store.get_live(&grant.id, now), Some(grant));
}

#[test]
fn labels_are_checked_when_chosen() {
    assert_eq!(clean_label("   "), None);
    assert_eq!(clean_label(""), None);
    assert_eq!(clean_label(&"x".repeat(41)), None);
    assert_eq!(clean_label(&"x".repeat(40)), Some("x".repeat(40)));
    assert_eq!(clean_label(&"é".repeat(40)), Some("é".repeat(40)));
    assert_eq!(
        clean_label("  Notes Helper "),
        Some("Notes Helper".to_string())
    );
    // A label becomes a git author name or `Co-authored-by` trailer, and the
    // revision log splits on control characters.
    for bad in [
        "Helper\nCo-authored-by: Ada",
        "Helper\rNotes",
        "Notes\u{1f}Helper",
        "Notes\u{1e}Helper",
        "Notes\u{1d}Helper",
        "Notes <ada@example.org>",
        "Notes > Helper",
    ] {
        assert_eq!(clean_label(bad), None, "{bad:?}");
    }
    assert_eq!(
        label_from_name("H\nCo-authored-by: Ada <ada@example.org>"),
        Some("H Co-authored-by: Ada ada@example.org".to_string())
    );
    assert_eq!(label_from_name("\u{1f}<>\n"), None);
    assert_eq!(
        default_label("\u{1f}<>", Some("notes-client.example.test")),
        "notes-client.example.test"
    );

    let choose = |show, label: &str| GrantAttribution::choose(show, label, "Notes".into());
    for bad in ["   ", &"x".repeat(41)] {
        assert_eq!(choose(true, bad), Err(BAD_LABEL));
    }
    assert_eq!(
        choose(true, "  Notes Helper "),
        Ok(GrantAttribution {
            show: true,
            label: "Notes Helper".into()
        })
    );
    assert_eq!(
        choose(false, "  "),
        Ok(GrantAttribution {
            show: false,
            label: "Notes".into()
        })
    );
}

#[test]
fn update_survives_rotate() {
    let dir = tempdir().unwrap();
    let store = GrantStore::load(dir.path()).unwrap();
    let now = now_secs();
    let grant = store.create(new_grant("river"), now).unwrap();
    let spaces = vec![GrantSpace {
        id: "space-2".into(),
        access: GrantAccess::Read,
    }];
    store
        .update(
            &grant.id,
            "river",
            GrantUpdate {
                spaces: Some(spaces.clone()),
                attribution: None,
            },
        )
        .unwrap()
        .unwrap();
    let rotated = store.rotate(&grant.id, 0, now + 5).unwrap();
    assert_eq!(rotated.spaces, spaces);
    assert_eq!(rotated.refresh_gen, 1);
    let restored = GrantStore::load(dir.path()).unwrap();
    let live = restored.get_live(&grant.id, now + 5).unwrap();
    assert_eq!(live.spaces, spaces);
    assert_eq!(live.refresh_gen, 1);
}

#[test]
fn corrupt_store_fails_closed() {
    let dir = tempdir().unwrap();
    std::fs::write(dir.path().join(FILE_NAME), b"invalid json").unwrap();
    assert!(GrantStore::load(dir.path()).is_err());
}
