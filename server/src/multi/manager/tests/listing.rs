//! Which spaces an account sees: `list_accessible`, `list_openable`, unlisted
//! spaces and admins who gave up access.
use super::*;

#[tokio::test]
async fn visible_space_omits_sensitive_config() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["bob"]);
    let mut cfg = payload(
        "Private",
        Binding::Prefix {
            prefix: "/priv".into(),
        },
    );
    cfg.access = Some(SpaceAccess::None);
    cfg.members.insert("bob".into(), Default::default());
    cfg.description = "Team notes".into();
    m.create(cfg, PreparedStarter::None).unwrap();

    let visible = m.list_accessible("bob", false);
    assert_eq!(visible.len(), 1);
    let json = serde_json::to_value(&visible[0]).unwrap();
    let obj = json.as_object().unwrap();
    let mut keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
    keys.sort();
    assert_eq!(
        keys,
        vec![
            "access",
            "binding",
            "canOpen",
            "description",
            "id",
            "listed",
            "name"
        ]
    );
    assert_eq!(obj["description"], "Team notes");
    // Named explicitly so a regression names the leaked field.
    for leaked in ["folder", "members", "shell", "runtimeApi", "logPush"] {
        assert!(!obj.contains_key(leaked), "leaked `{leaked}`");
    }
}

#[tokio::test]
async fn list_accessible_visibility_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["bob", "carol"]);

    let mut public = payload(
        "Public",
        Binding::Prefix {
            prefix: "/pub".into(),
        },
    );
    public.access = Some(SpaceAccess::Write);
    m.create(public, PreparedStarter::None).unwrap();

    let mut bobs = payload(
        "Bobs",
        Binding::Prefix {
            prefix: "/bob".into(),
        },
    );
    bobs.access = Some(SpaceAccess::None);
    bobs.members.insert("bob".into(), Default::default());
    m.create(bobs, PreparedStarter::None).unwrap();

    let mut carols = payload(
        "Carols",
        Binding::Prefix {
            prefix: "/carol".into(),
        },
    );
    carols.access = Some(SpaceAccess::None);
    carols.members.insert("carol".into(), Default::default());
    m.create(carols, PreparedStarter::None).unwrap();

    let names = |v: Vec<VisibleSpace>| {
        let mut n: Vec<String> = v.into_iter().map(|s| s.name).collect();
        n.sort();
        n
    };
    assert_eq!(names(m.list_accessible("bob", false)), ["Bobs", "Public"]);
    assert_eq!(
        names(m.list_accessible("carol", false)),
        ["Carols", "Public"]
    );
    assert_eq!(
        names(m.list_accessible("admin", true)),
        ["Bobs", "Carols", "Public"]
    );
}

fn unlisted_member() -> crate::multi::config::MemberEntry {
    crate::multi::config::MemberEntry {
        listed: false,
        ..Default::default()
    }
}

#[tokio::test]
async fn list_accessible_hides_unlisted_spaces_from_members() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["bob"]);
    let mut library = payload(
        "Team Library",
        Binding::Prefix {
            prefix: "/lib".into(),
        },
    );
    library.access = Some(SpaceAccess::None);
    library.members.insert("bob".into(), unlisted_member());
    m.create(library, PreparedStarter::None).unwrap();

    assert!(m.list_accessible("bob", false).is_empty());
}

#[tokio::test]
async fn list_accessible_shows_unlisted_spaces_to_admins_marked() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["admin"]);
    let mut library = payload(
        "Team Library",
        Binding::Prefix {
            prefix: "/lib".into(),
        },
    );
    library.access = Some(SpaceAccess::None);
    library.members.insert("admin".into(), unlisted_member());
    m.create(library, PreparedStarter::None).unwrap();
    let mut recipes = payload(
        "Recipes",
        Binding::Prefix {
            prefix: "/recipes".into(),
        },
    );
    recipes.access = Some(SpaceAccess::None);
    m.create(recipes, PreparedStarter::None).unwrap();

    let listed: Vec<(String, bool)> = m
        .list_accessible("admin", true)
        .into_iter()
        .map(|s| (s.name, s.listed))
        .collect();
    assert_eq!(
        listed,
        [
            ("Recipes".to_string(), true),
            ("Team Library".to_string(), false)
        ]
    );
}

#[tokio::test]
async fn public_space_unlisted_for_one_member_only() {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["bob", "carol"]);
    let mut library = payload(
        "Team Library",
        Binding::Prefix {
            prefix: "/lib".into(),
        },
    );
    library.access = Some(SpaceAccess::Read);
    library.members.insert("bob".into(), unlisted_member());
    m.create(library, PreparedStarter::None).unwrap();

    assert!(m.list_accessible("bob", false).is_empty());
    assert_eq!(m.list_accessible("carol", false).len(), 1);
}

/// One private space (member "zef" only) and one `access: read` space
/// open to any account. Returns the `TempDir` guard alongside the
/// manager: `boot` writes `spaces.json` under it and `create` seeds index
/// pages and starts a live fs watcher per instance, so the directory must
/// outlive the caller's use of the manager rather than being dropped here.
fn manager_with_private_and_public() -> (tempfile::TempDir, std::sync::Arc<MultiManager>) {
    let dir = tempfile::tempdir().unwrap();
    let m = boot_with_users(dir.path(), &["zef"]);

    let mut work = payload(
        "Work",
        Binding::Prefix {
            prefix: "/work".into(),
        },
    );
    work.access = Some(SpaceAccess::None);
    work.members.insert("zef".into(), Default::default());
    m.create(work, PreparedStarter::None).unwrap();

    let mut wiki = payload(
        "Public Wiki",
        Binding::Prefix {
            prefix: "/wiki".into(),
        },
    );
    wiki.access = Some(SpaceAccess::Read);
    m.create(wiki, PreparedStarter::None).unwrap();

    (dir, m)
}

#[tokio::test]
async fn a_read_public_space_is_listed_for_every_account() {
    let (_dir, manager) = manager_with_private_and_public();
    let names: Vec<_> = manager
        .list_accessible("sam", false)
        .into_iter()
        .map(|s| s.name)
        .collect();
    assert_eq!(names, vec!["Public Wiki".to_string()]);
}

#[tokio::test]
async fn admin_with_none_entry_is_manage_only() {
    use crate::multi::users::{Profile, UserStore};

    let dir = tempfile::tempdir().unwrap();
    let mut d = deps(dir.path());
    let users = UserStore::create_empty(dir.path()).unwrap();
    users
        .create_user("root", "rootpw12345", true, Profile::default())
        .unwrap();
    d.auth = InstanceAuth::Accounts {
        users,
        authenticator: Arc::new(crate::auth::Authenticator::from_secret_bytes(
            vec![8; 32],
            "v1".into(),
        )),
        session: crate::multi::access::SessionPolicy::default(),
    };
    let m = MultiManager::boot(
        dir.path().to_path_buf(),
        d,
        BTreeSet::from(["root".to_string()]),
    )
    .unwrap();

    m.create(
        SpaceConfig {
            members: BTreeMap::from([(
                "root".to_string(),
                crate::multi::config::MemberEntry::with_role(
                    crate::multi::config::MemberRole::None,
                ),
            )]),
            access: Some(SpaceAccess::None),
            ..payload(
                "Denied",
                Binding::Prefix {
                    prefix: "/denied".into(),
                },
            )
        },
        PreparedStarter::None,
    )
    .unwrap();
    m.create(
        SpaceConfig {
            members: BTreeMap::from([(
                "root".to_string(),
                crate::multi::config::MemberEntry::with_role(
                    crate::multi::config::MemberRole::None,
                ),
            )]),
            access: Some(SpaceAccess::Read),
            ..payload(
                "Readable",
                Binding::Prefix {
                    prefix: "/readable".into(),
                },
            )
        },
        PreparedStarter::None,
    )
    .unwrap();
    m.create(
        SpaceConfig {
            members: BTreeMap::from([(
                "root".to_string(),
                crate::multi::config::MemberEntry::with_role(
                    crate::multi::config::MemberRole::None,
                ),
            )]),
            access: Some(SpaceAccess::Write),
            ..payload(
                "Writable",
                Binding::Prefix {
                    prefix: "/writable".into(),
                },
            )
        },
        PreparedStarter::None,
    )
    .unwrap();

    let visible = m.list_accessible("root", true);
    let by_name: HashMap<String, bool> =
        visible.into_iter().map(|s| (s.name, s.can_open)).collect();
    assert_eq!(by_name.get("Denied"), Some(&false));
    assert_eq!(by_name.get("Readable"), Some(&true));
    assert_eq!(by_name.get("Writable"), Some(&true));
}
