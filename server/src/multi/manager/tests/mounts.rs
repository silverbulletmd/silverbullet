//! Mounts and the manager: what a delete does to the spaces that mounted it.
use super::*;
use crate::multi::config::MountConfig;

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
