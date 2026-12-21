//! Mounts and the manager: what a delete does to the spaces that mounted it.
use super::*;
use crate::multi::config::MountConfig;
use tower::ServiceExt;

#[tokio::test]
async fn deleting_a_source_removes_it_from_every_host() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot(dir.path());
    let (lib, _) = m
        .create(
            payload(
                "Team Library",
                Binding::Prefix {
                    prefix: "/lib".into(),
                },
            ),
            PreparedStarter::None,
        )
        .unwrap();
    let mut hosts = Vec::new();
    for (name, prefix, folder) in [
        ("Design", "/design", "Shared/"),
        ("Support", "/support", "Kb/"),
    ] {
        let mut cfg = payload(
            name,
            Binding::Prefix {
                prefix: prefix.into(),
            },
        );
        cfg.mounts = vec![MountConfig {
            source: lib.clone(),
            folder: folder.into(),
        }];
        crate::multi::mounts::tests::ensure_source_folders(&m, &cfg.mounts);
        hosts.push(m.create(cfg, PreparedStarter::None).unwrap().0);
    }

    m.delete(&lib).unwrap();

    let inner = m.state.lock().unwrap();
    for id in &hosts {
        assert!(inner.config.spaces[id].mounts.is_empty(), "{id}");
        assert!(inner.instances.contains_key(id), "{id} not running");
    }
    let saved = std::fs::read_to_string(dir.path().join("spaces.json")).unwrap();
    assert!(!saved.contains(&lib));
}

/// A manager whose extension leaves mounts off, as in the standalone Server.
fn boot_mounts_disabled(root: &std::path::Path) -> std::sync::Arc<MultiManager> {
    let deps = InstanceDeps {
        access_extension: std::sync::Arc::new(crate::multi::policy::NoAccessExtension),
        ..deps(root)
    };
    MultiManager::boot(root.to_path_buf(), deps, BTreeSet::new()).unwrap()
}

fn prefixed(name: &str, prefix: &str) -> SpaceConfig {
    payload(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    )
}

#[tokio::test]
async fn disabled_mounts_are_kept_but_not_served() {
    let dir = tempfile::tempdir().unwrap();
    let (lib, design) = {
        let m = boot(dir.path());
        let lib = m
            .create(prefixed("Team Library", "/lib"), PreparedStarter::None)
            .unwrap()
            .0;
        let lib_folder = dir.path().join("spaces").join(&lib).join("Shared");
        std::fs::create_dir_all(&lib_folder).unwrap();
        std::fs::write(lib_folder.join("Plan.md"), "plan").unwrap();
        let mut cfg = prefixed("Design", "/design");
        cfg.mounts = vec![MountConfig {
            source: lib.clone(),
            folder: "Shared/".into(),
        }];
        let design = m.create(cfg, PreparedStarter::None).unwrap().0;
        (lib, design)
    };

    let m = boot_mounts_disabled(dir.path());
    let instance = m.instance(&design).unwrap();
    assert!(instance.mounts.is_none());
    let response = instance
        .router
        .clone()
        .unwrap()
        .oneshot(
            axum::http::Request::get("/.fs")
                .header("X-Sync-Mode", "true")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let files: Vec<serde_json::Value> = serde_json::from_slice(&bytes).unwrap();
    assert!(
        files.iter().all(|f| f["name"] != "Shared/Plan.md"),
        "{files:?}"
    );
    assert_eq!(
        m.state.lock().unwrap().config.spaces[&design].mounts,
        vec![MountConfig {
            source: lib.clone(),
            folder: "Shared/".into(),
        }]
    );
    let saved = std::fs::read_to_string(dir.path().join("spaces.json")).unwrap();
    assert!(saved.contains("\"Shared/\""), "{saved}");
}

#[tokio::test]
async fn disabled_mounts_refuse_new_mounts() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_mounts_disabled(dir.path());
    let lib = m
        .create(prefixed("Team Library", "/lib"), PreparedStarter::None)
        .unwrap()
        .0;
    let design = m
        .create(prefixed("Design", "/design"), PreparedStarter::None)
        .unwrap()
        .0;
    let mounts = vec![MountConfig {
        source: lib.clone(),
        folder: "Shared/".into(),
    }];
    crate::multi::mounts::tests::ensure_source_folders(&m, &mounts);

    let patch = serde_json::json!({ "mounts": mounts });
    let error = m
        .patch(&design, patch.as_object().unwrap().clone())
        .unwrap_err();
    let ApiError::Validation(errors) = error else {
        panic!("{error:?}")
    };
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].field, format!("{design}.mounts"));
    assert_eq!(errors[0].message, "Mounts aren't available on this server.");
    assert!(m.state.lock().unwrap().config.spaces[&design]
        .mounts
        .is_empty());
}

/// An access extension that refuses every mount change, recording what it
/// was asked about.
/// A space id with the mounts it went from and to.
type MountChange = (String, Vec<MountConfig>, Vec<MountConfig>);

#[derive(Default)]
struct RefusingMounts {
    asked: std::sync::Mutex<Vec<MountChange>>,
}

impl crate::multi::policy::AccessExtension for RefusingMounts {
    fn mounts_enabled(&self) -> bool {
        true
    }
    fn check_mounts(
        &self,
        space_id: &str,
        current: &[MountConfig],
        proposed: &[MountConfig],
    ) -> Vec<crate::multi::validate::FieldError> {
        self.asked.lock().unwrap().push((
            space_id.to_string(),
            current.to_vec(),
            proposed.to_vec(),
        ));
        vec![crate::multi::validate::FieldError {
            field: "mounts.0.folder".into(),
            message: "not here".into(),
        }]
    }
}

#[tokio::test]
async fn extension_refuses_mount_changes() {
    let dir = tempfile::tempdir().unwrap();
    let extension = std::sync::Arc::new(RefusingMounts::default());
    let deps = InstanceDeps {
        access_extension: extension.clone(),
        ..deps(dir.path())
    };
    let m = MultiManager::boot(dir.path().to_path_buf(), deps, BTreeSet::new()).unwrap();
    let lib = m
        .create(prefixed("Team Library", "/lib"), PreparedStarter::None)
        .unwrap()
        .0;
    let design = m
        .create(prefixed("Design", "/design"), PreparedStarter::None)
        .unwrap()
        .0;
    // Changes that leave mounts alone never ask the extension.
    m.patch(
        &design,
        serde_json::json!({ "name": "Design Team" })
            .as_object()
            .unwrap()
            .clone(),
    )
    .unwrap();
    assert!(extension.asked.lock().unwrap().is_empty());

    let mounts = vec![MountConfig {
        source: lib.clone(),
        folder: "Shared/".into(),
    }];
    crate::multi::mounts::tests::ensure_source_folders(&m, &mounts);
    let patch = serde_json::json!({ "mounts": mounts });
    let error = m
        .patch(&design, patch.as_object().unwrap().clone())
        .unwrap_err();
    let ApiError::Validation(errors) = error else {
        panic!("{error:?}")
    };
    assert_eq!(errors[0].message, "not here");
    assert_eq!(
        *extension.asked.lock().unwrap(),
        vec![(design.clone(), Vec::new(), mounts.clone())]
    );
    assert!(m.state.lock().unwrap().config.spaces[&design]
        .mounts
        .is_empty());

    // A new space with mounts is asked about too, against no mounts.
    let mut cfg = prefixed("Support", "/support");
    cfg.mounts = mounts.clone();
    assert!(m.create(cfg, PreparedStarter::None).is_err());
    assert_eq!(extension.asked.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn deleting_a_source_is_not_a_mount_change_the_extension_can_refuse() {
    let dir = tempfile::tempdir().unwrap();
    let lib = {
        let m = boot(dir.path());
        let lib = m
            .create(prefixed("Team Library", "/lib"), PreparedStarter::None)
            .unwrap()
            .0;
        let mut cfg = prefixed("Design", "/design");
        cfg.mounts = vec![MountConfig {
            source: lib.clone(),
            folder: "Shared/".into(),
        }];
        crate::multi::mounts::tests::ensure_source_folders(&m, &cfg.mounts);
        m.create(cfg, PreparedStarter::None).unwrap();
        lib
    };
    let extension = std::sync::Arc::new(RefusingMounts::default());
    let deps = InstanceDeps {
        access_extension: extension.clone(),
        ..deps(dir.path())
    };
    let m = MultiManager::boot(dir.path().to_path_buf(), deps, BTreeSet::new()).unwrap();

    m.delete(&lib).unwrap();

    assert!(extension.asked.lock().unwrap().is_empty());
    let inner = m.state.lock().unwrap();
    assert!(!inner.config.spaces.contains_key(&lib));
    assert!(inner.config.spaces.values().all(|s| s.mounts.is_empty()));
}

/// The next resync `events` carries within a second, skipping other events
/// (the source's watcher may still report its creation).
async fn next_resync(events: &mut tokio::sync::broadcast::Receiver<crate::watcher::FsEvent>) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        let event = tokio::time::timeout_at(deadline, events.recv())
            .await
            .expect("no resync within a second")
            .unwrap();
        if event.action == crate::watcher::FsAction::Resync {
            return;
        }
    }
}

#[tokio::test]
async fn permission_change_resyncs_space_and_its_hosts() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot(dir.path());
    let lib = m
        .create(prefixed("Team Library", "/lib"), PreparedStarter::None)
        .unwrap()
        .0;
    let mut cfg = prefixed("Design", "/design");
    cfg.mounts = vec![MountConfig {
        source: lib.clone(),
        folder: "Shared/".into(),
    }];
    crate::multi::mounts::tests::ensure_source_folders(&m, &cfg.mounts);
    let design = m.create(cfg, PreparedStarter::None).unwrap().0;
    let other = m
        .create(prefixed("Support", "/support"), PreparedStarter::None)
        .unwrap()
        .0;
    let (lib_instance, design_instance, other_instance) = (
        m.instance(&lib).unwrap(),
        m.instance(&design).unwrap(),
        m.instance(&other).unwrap(),
    );
    let mut lib_events = lib_instance.own_events.as_ref().unwrap().subscribe();
    let mut design_events = design_instance
        .mounts
        .as_ref()
        .unwrap()
        .served_events()
        .subscribe();
    let mut other_events = other_instance.own_events.as_ref().unwrap().subscribe();
    // Stop the mount relays, so design's resync can only come from the
    // announcement itself, not from lib's resync relayed into design.
    m.relays.restart(&std::collections::HashMap::new());

    m.announce_permission_change(&lib);

    next_resync(&mut lib_events).await;
    next_resync(&mut design_events).await;
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), other_events.recv())
            .await
            .is_err(),
        "an unrelated space was told"
    );
    // Nothing was rebuilt.
    assert!(std::sync::Arc::ptr_eq(
        &lib_instance,
        &m.instance(&lib).unwrap()
    ));
    assert!(std::sync::Arc::ptr_eq(
        &design_instance,
        &m.instance(&design).unwrap()
    ));
}
