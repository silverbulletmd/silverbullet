use std::collections::BTreeSet;
use std::path::Path;

use crate::multi::config::{Binding, MountConfig, MultiConfig, SpaceConfig};
use crate::multi::mounts::validate::{introduced_mount_problems, validate_mounts};
use crate::multi::validate::{validate_for_primary, FieldError};

fn space(name: &str, prefix: &str) -> SpaceConfig {
    SpaceConfig::test(
        name,
        Binding::Prefix {
            prefix: prefix.into(),
        },
    )
}

fn mount(source: &str, folder: &str) -> MountConfig {
    MountConfig {
        source: source.into(),
        folder: folder.into(),
    }
}

fn config(spaces: Vec<(&str, SpaceConfig)>) -> MultiConfig {
    MultiConfig {
        spaces: spaces
            .into_iter()
            .map(|(id, s)| (id.to_string(), s))
            .collect(),
    }
}

fn mount_errors(config: &MultiConfig) -> Vec<FieldError> {
    let mut errors = Vec::new();
    validate_mounts(config, &mut errors);
    errors
}

#[test]
fn mounts_round_trip_and_are_omitted_when_empty() {
    let src = r#"{"host":{"name":"Design","binding":{"prefix":"/design"},
        "mounts":[{"source":"lib","folder":"Shared/"}]}}"#;
    let config = MultiConfig::from_json(src).unwrap();
    assert_eq!(config.spaces["host"].mounts, vec![mount("lib", "Shared/")]);
    let json = serde_json::to_value(&config.spaces["host"]).unwrap();
    assert_eq!(
        json["mounts"][0],
        serde_json::json!({"source": "lib", "folder": "Shared/"})
    );

    let plain = serde_json::to_value(space("Support", "/support")).unwrap();
    assert!(!plain.as_object().unwrap().contains_key("mounts"));
}

#[test]
fn folders_are_normalized() {
    let mut host = space("Design", "/design");
    host.mounts = vec![
        mount("lib", "/Shared"),
        mount("lib", "Notes/Team"),
        mount("lib", " Specs/ "),
    ];
    host.normalize();
    let folders: Vec<&str> = host.mounts.iter().map(|m| m.folder.as_str()).collect();
    assert_eq!(folders, vec!["Shared/", "Notes/Team/", "Specs/"]);
}

#[test]
fn a_mount_must_name_another_existing_space() {
    let mut host = space("Design", "/design");
    host.mounts = vec![mount("nope", "Shared/")];
    let errors = mount_errors(&config(vec![("host", host)]));
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].field, "host.mounts");
    assert!(errors[0].message.contains("unknown space"), "{errors:?}");

    let mut host = space("Design", "/design");
    host.mounts = vec![mount("host", "Shared/")];
    let errors = mount_errors(&config(vec![("host", host)]));
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].field, "host.mounts");
    assert!(
        errors[0].message.contains("a space can't mount itself"),
        "{errors:?}"
    );
}

#[test]
fn two_spaces_cant_mount_each_other() {
    let mut host = space("Design", "/design");
    host.mounts = vec![mount("lib", "Shared/")];
    let mut lib = space("Team Library", "/lib");
    lib.mounts = vec![mount("host", "Design/")];
    let errors = mount_errors(&config(vec![("host", host), ("lib", lib)]));
    let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
    assert!(fields.contains(&"host.mounts"), "{errors:?}");
    assert!(fields.contains(&"lib.mounts"), "{errors:?}");
}

#[test]
fn folders_cant_overlap_across_mounts() {
    let lib = space("Team Library", "/lib");
    let other = space("Shared", "/shared");
    for (mounts, message) in [
        (
            vec![mount("lib", "Shared/"), mount("lib", "Shared/Team/")],
            "folders Shared/ and Shared/Team/ overlap",
        ),
        (
            vec![mount("lib", "Shared/Team/"), mount("other", "Shared/")],
            "folders Shared/ and Shared/Team/ overlap",
        ),
        (
            vec![mount("lib", "Shared/"), mount("other", "/Shared")],
            "folders Shared/ and Shared/ overlap",
        ),
    ] {
        let mut host = space("Design", "/design");
        host.mounts = mounts;
        host.normalize();
        let errors = mount_errors(&config(vec![
            ("host", host),
            ("lib", lib.clone()),
            ("other", other.clone()),
        ]));
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(errors[0].field, "host.mounts");
        assert!(errors[0].message.contains(message), "{errors:?}");
    }
}

/// One source mounted twice, with folders that don't overlap.
#[test]
fn a_source_can_be_mounted_twice_with_separate_folders() {
    let mut host = space("Design", "/design");
    host.mounts = vec![mount("lib", "Shared/"), mount("lib", "SharedNotes/")];
    let errors = mount_errors(&config(vec![
        ("host", host),
        ("lib", space("Team Library", "/lib")),
    ]));
    assert!(errors.is_empty(), "{errors:?}");
}

#[test]
fn folders_cant_be_dot_or_root_or_config() {
    for bad in [
        "",
        "/",
        ".trash/",
        "Notes/.hidden/",
        "Library/Config.md",
        "CONFIG.md",
        "Shared//Team/",
    ] {
        let mut host = space("Design", "/design");
        host.mounts = vec![mount("lib", bad)];
        host.normalize();
        let errors = mount_errors(&config(vec![
            ("host", host),
            ("lib", space("Team Library", "/lib")),
        ]));
        assert_eq!(errors.len(), 1, "{bad:?}: {errors:?}");
        assert_eq!(errors[0].field, "host.mounts");
    }
}

#[test]
fn validate_for_primary_runs_the_mount_checks() {
    let mut host = space("Design", "/design");
    host.mounts = vec![mount("nope", "Shared/")];
    let errors = validate_for_primary(&config(vec![("host", host)]), None, &BTreeSet::new(), None);
    assert!(
        errors.iter().any(|e| e.field == "host.mounts"),
        "{errors:?}"
    );
}

fn write(root: &Path, rel: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "x").unwrap();
}

#[test]
fn a_new_mount_over_host_files_is_refused_with_the_files_listed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "spaces/host/Shared/Plan.md");
    write(root, "spaces/host/Shared/.hidden/Secret.md");
    write(root, "spaces/host/Library/Config.md");
    write(root, "spaces/host/CONFIG.md");
    write(root, "spaces/host/Other/Note.md");
    write(root, "spaces/lib/Shared/Lib.md");
    write(root, "spaces/lib/Library/Lib.md");

    let before = config(vec![
        ("host", space("Design", "/design")),
        ("lib", space("Team Library", "/lib")),
    ]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Shared/")];

    let errors = introduced_mount_problems(&before, &after, root);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].field, "host.mounts");
    assert!(errors[0].message.contains("Shared/Plan.md"), "{errors:?}");
    assert!(!errors[0].message.contains("Secret.md"), "{errors:?}");
    assert!(errors[0].message.contains("move them first"), "{errors:?}");

    // An existing clash is allowed.
    assert!(introduced_mount_problems(&after, &after, root).is_empty());

    // The config files under a mount of `Library/` don't count.
    let mut libs = before.clone();
    libs.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Library/")];
    assert!(introduced_mount_problems(&before, &libs, root).is_empty());
}

#[test]
fn many_clashing_files_are_summarised() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for i in 0..12 {
        write(root, &format!("spaces/host/Shared/Page{i:02}.md"));
    }
    write(root, "spaces/lib/Shared/Lib.md");
    let before = config(vec![
        ("host", space("Design", "/design")),
        ("lib", space("Team Library", "/lib")),
    ]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Shared/")];
    let errors = introduced_mount_problems(&before, &after, root);
    assert!(errors[0].message.contains("and 2 more"), "{errors:?}");
}

/// The host's index page always stays the host's (it is never hidden), so
/// a mount over it is no clash, as the Mounts section doesn't list it either.
#[test]
fn the_hosts_index_page_under_a_new_mount_is_no_clash() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "spaces/host/Shared/Home.md");
    write(root, "spaces/lib/Shared/Lib.md");
    let mut host = space("Design", "/design");
    host.index_page = "Shared/Home".into();
    let before = config(vec![("host", host), ("lib", space("Team Library", "/lib"))]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Shared/")];
    let errors = introduced_mount_problems(&before, &after, root);
    assert!(errors.is_empty(), "{errors:?}");
}

#[test]
fn a_new_mount_of_a_folder_the_source_doesnt_have_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "spaces/lib/Other/Note.md");
    // Only hidden files: a dot folder never counts.
    write(root, "spaces/lib/.Shared/Note.md");
    let before = config(vec![
        ("host", space("Design", "/design")),
        ("lib", space("Team Library", "/lib")),
    ]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Shared/")];
    let errors = introduced_mount_problems(&before, &after, root);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].field, "host.mounts");
    assert_eq!(
        errors[0].message,
        r#"folder Shared/ doesn't exist in "Team Library""#
    );
}

#[test]
fn a_new_mount_of_an_existing_source_folder_is_accepted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "spaces/lib/Shared/Team/Note.md");
    // An empty folder is a folder too.
    std::fs::create_dir_all(root.join("spaces/lib/Empty")).unwrap();
    let before = config(vec![
        ("host", space("Design", "/design")),
        ("lib", space("Team Library", "/lib")),
    ]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts =
        vec![mount("lib", "Shared/Team/"), mount("lib", "Empty/")];
    let errors = introduced_mount_problems(&before, &after, root);
    assert!(errors.is_empty(), "{errors:?}");
}

/// Mounts don't chain: a folder the source itself mounts from elsewhere
/// isn't the source's to mount, even when its own disk has it.
#[test]
fn a_folder_the_source_mounts_itself_cant_be_mounted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "spaces/lib/Kb/Old.md");
    let mut lib = space("Team Library", "/lib");
    lib.mounts = vec![mount("wiki", "Kb/")];
    let before = config(vec![
        ("host", space("Design", "/design")),
        ("lib", lib),
        ("wiki", space("Wiki", "/wiki")),
    ]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().mounts = vec![mount("lib", "Kb/")];
    let errors = introduced_mount_problems(&before, &after, root);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(errors[0].message.contains("doesn't exist"), "{errors:?}");
}

/// A source folder deleted after it was mounted doesn't block the host's
/// other changes.
#[test]
fn a_kept_mount_of_a_since_deleted_folder_doesnt_block_other_changes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut host = space("Design", "/design");
    host.mounts = vec![mount("lib", "Gone/")];
    let before = config(vec![("host", host), ("lib", space("Team Library", "/lib"))]);
    let mut after = before.clone();
    after.spaces.get_mut("host").unwrap().name = "Design Team".into();
    let errors = introduced_mount_problems(&before, &after, root);
    assert!(errors.is_empty(), "{errors:?}");
}
