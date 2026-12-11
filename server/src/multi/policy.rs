use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use crate::auth::{AccessLevel, AccessPolicy};
use crate::multi::config::{MemberEntry, MemberRole, MountConfig, SpaceAccess, SpaceConfig};
use crate::multi::users::UserStore;
use crate::multi::validate::FieldError;

/// What a host binary may add to the standard access rules. Every method is
/// read on each check, so a host's own state (a license, a group edit) takes
/// effect without rebuilding any space.
pub trait AccessExtension: Send + Sync {
    /// Access `username` holds on `space_id` beyond the space's own members.
    fn grants(&self, _space_id: &str, _username: &str) -> Vec<MemberEntry> {
        Vec::new()
    }
    /// Everyone `grants` admits to `space_id`, for the space's roster.
    fn grantees(&self, _space_id: &str) -> BTreeSet<String> {
        BTreeSet::new()
    }
    /// Folders of `space_id` that `username` can't write, whatever their
    /// access level: no trailing slash, `""` for the whole space. Never
    /// grants anything.
    fn read_only_folders(&self, _space_id: &str, _username: Option<&str>) -> Vec<String> {
        Vec::new()
    }
    /// Called under the manager's lock when an account is deleted, so a
    /// recreated account of the same name inherits nothing: once before the
    /// account goes (a failure keeps it) and once after. Must be idempotent.
    fn forget_user(&self, _username: &str) -> Result<(), String> {
        Ok(())
    }
    /// Called under the manager's lock when a space is deleted.
    fn forget_space(&self, _space_id: &str) -> Result<(), String> {
        Ok(())
    }
    /// Whether spaces serve the folders they mount from other spaces. Off in
    /// the standalone Server: a space's `mounts` stay in its config but are
    /// not overlaid, and [`Self::check_mounts`] refuses new ones.
    fn mounts_enabled(&self) -> bool {
        false
    }
    /// What's wrong with `space_id` going from the mounts `current` (none
    /// for a new space) to `proposed`. Called under the manager's lock,
    /// before anything is saved, for every space whose mounts a change
    /// alters, whatever the request; any error refuses the whole change.
    /// By default, any mount `current` doesn't have is refused: mounts a
    /// space already has are kept.
    fn check_mounts(
        &self,
        space_id: &str,
        current: &[MountConfig],
        proposed: &[MountConfig],
    ) -> Vec<FieldError> {
        if proposed.iter().all(|mount| current.contains(mount)) {
            return Vec::new();
        }
        vec![FieldError {
            field: format!("{space_id}.mounts"),
            message: "Mounts aren't available on this server.".into(),
        }]
    }
}

/// The standalone Server's rules: nothing is added.
pub struct NoAccessExtension;

impl AccessExtension for NoAccessExtension {}

/// The standalone Server's rules with mounts on, for tests of mounts.
#[cfg(test)]
pub(crate) struct MountsOn;

#[cfg(test)]
impl AccessExtension for MountsOn {
    fn mounts_enabled(&self) -> bool {
        true
    }
    fn check_mounts(&self, _: &str, _: &[MountConfig], _: &[MountConfig]) -> Vec<FieldError> {
        Vec::new()
    }
}

/// Resolves the effective access level for one space: the maximum of what the
/// public gets and what each of this account's entries (its member role and
/// any extension grants) gets -- then capped by the space's freeze. An admin
/// without a member entry counts as a full-access member; an admin's own entry,
/// `none` included, replaces that.
///
/// Admin status and extension grants are read live, so promoting an account
/// or editing a grant takes effect without rebuilding the space. `access` and
/// `members` come from the space config, which rebuilds the instance when it
/// changes.
pub struct SpaceAccessPolicy {
    space_id: String,
    users: Arc<UserStore>,
    access: SpaceAccess,
    members: BTreeMap<String, MemberEntry>,
    frozen: bool,
    extension: Arc<dyn AccessExtension>,
}

impl SpaceAccessPolicy {
    pub fn new(
        space_id: String,
        config: &SpaceConfig,
        users: Arc<UserStore>,
        extension: Arc<dyn AccessExtension>,
    ) -> Self {
        Self {
            space_id,
            users,
            access: config.access(),
            members: config.members.clone(),
            frozen: config.read_only,
            extension,
        }
    }

    /// The accounts this space lists to its members: everyone with an own
    /// entry (admins without one included) and the extension's grantees.
    pub fn roster(&self) -> BTreeSet<String> {
        let mut names: BTreeSet<String> = self
            .members
            .keys()
            .cloned()
            .chain(self.users.usernames())
            .filter(|name| self.own_entry(name).is_some())
            .collect();
        names.extend(self.extension.grantees(&self.space_id));
        names
    }

    /// The account's own grant on this space. An admin without a member entry
    /// gets full access; a `none` entry only gives that up, so it grants
    /// nothing.
    fn own_entry(&self, username: &str) -> Option<MemberEntry> {
        match self.members.get(username) {
            None if self.users.is_admin(username) => Some(MemberEntry::default()),
            Some(entry) if entry.role == MemberRole::None => None,
            entry => entry.cloned(),
        }
    }

    /// Everything this account holds: extension grants and its own entry.
    fn entries(&self, username: &str) -> Vec<MemberEntry> {
        let mut entries = self.extension.grants(&self.space_id, username);
        entries.extend(self.own_entry(username));
        entries
    }
}

fn level_of(access: SpaceAccess) -> AccessLevel {
    match access {
        SpaceAccess::None => AccessLevel::None,
        SpaceAccess::Read => AccessLevel::Read,
        SpaceAccess::Write => AccessLevel::Write,
    }
}

fn level_of_role(role: MemberRole) -> AccessLevel {
    match role {
        MemberRole::None => AccessLevel::None,
        MemberRole::Read => AccessLevel::Read,
        MemberRole::Write => AccessLevel::Write,
    }
}

impl AccessPolicy for SpaceAccessPolicy {
    fn runtime_allowed(&self, username: Option<&str>) -> bool {
        if self.level_for(username) != AccessLevel::Write {
            return false;
        }
        let Some(username) = username else {
            return true;
        };
        if self.users.credential_version(username).is_none() {
            return false;
        }
        // The account's own entry is the most specific setting, so its opt-out
        // wins over any grant. Read entries carry a meaningless default.
        if self.own_entry(username).is_some_and(|m| !m.runtime_api) {
            return false;
        }
        let mut writes = self
            .entries(username)
            .into_iter()
            .filter(|entry| entry.role == MemberRole::Write)
            .peekable();
        writes.peek().is_none() || writes.any(|entry| entry.runtime_api)
    }

    /// Listed unless every grant this account holds says otherwise. Public
    /// access isn't a grant, so it stays listed.
    fn listed_for(&self, username: Option<&str>) -> bool {
        let Some(username) = username else {
            return true;
        };
        let entries = self.entries(username);
        entries.is_empty() || entries.iter().any(|entry| entry.listed)
    }

    fn read_only_folders(&self, username: Option<&str>) -> Vec<String> {
        self.extension.read_only_folders(&self.space_id, username)
    }

    fn level_for(&self, username: Option<&str>) -> AccessLevel {
        let mut level = level_of(self.access);
        if let Some(username) = username {
            for entry in self.entries(username) {
                level = level.max(level_of_role(entry.role));
            }
        }
        if self.frozen {
            level = level.min(AccessLevel::Read);
        }
        level
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multi::config::Binding;
    use crate::multi::users::Profile;

    /// Temp `UserStore` with admin `root`, non-admins `zef` and `sam`.
    fn store() -> (tempfile::TempDir, Arc<UserStore>) {
        let dir = tempfile::tempdir().unwrap();
        let store = UserStore::create_empty(dir.path()).unwrap();
        store
            .create_user("root", "rootpw123", true, Profile::default())
            .unwrap();
        store
            .create_user("zef", "zefpw12345", false, Profile::default())
            .unwrap();
        store
            .create_user("sam", "sampw12345", false, Profile::default())
            .unwrap();
        (dir, store)
    }

    fn policy(
        access: SpaceAccess,
        members: &[(&str, MemberRole)],
        frozen: bool,
    ) -> SpaceAccessPolicy {
        let (_dir, store) = store();
        let members = members
            .iter()
            .map(|(name, role)| ((*name).to_string(), MemberEntry::with_role(*role)))
            .collect();
        with_extension(store, access, members, frozen, Arc::new(NoAccessExtension))
    }

    fn with_extension(
        users: Arc<UserStore>,
        access: SpaceAccess,
        members: BTreeMap<String, MemberEntry>,
        frozen: bool,
        extension: Arc<dyn AccessExtension>,
    ) -> SpaceAccessPolicy {
        let config = SpaceConfig {
            access: Some(access),
            members,
            read_only: frozen,
            ..SpaceConfig::test(
                "s",
                Binding::Prefix {
                    prefix: "/s".into(),
                },
            )
        };
        SpaceAccessPolicy::new("s".into(), &config, users, extension)
    }

    /// `grants` apply to space `s` only.
    struct TestExtension {
        grants: Vec<(&'static str, MemberEntry)>,
    }

    impl AccessExtension for TestExtension {
        fn grants(&self, space_id: &str, username: &str) -> Vec<MemberEntry> {
            self.grants
                .iter()
                .filter(|(name, _)| space_id == "s" && *name == username)
                .map(|(_, entry)| entry.clone())
                .collect()
        }
        fn grantees(&self, space_id: &str) -> BTreeSet<String> {
            self.grants
                .iter()
                .filter(|_| space_id == "s")
                .map(|(name, _)| (*name).to_string())
                .collect()
        }
    }

    fn unlisted(role: MemberRole) -> MemberEntry {
        MemberEntry {
            listed: false,
            ..MemberEntry::with_role(role)
        }
    }

    #[test]
    fn listed_for_is_true_without_grants() {
        let p = policy(SpaceAccess::Read, &[], false);
        assert!(p.listed_for(Some("zef")));
        assert!(p.listed_for(Some("root")));
    }

    #[test]
    fn listed_for_is_false_when_the_only_grant_is_unlisted() {
        let (_dir, store) = store();
        let members = BTreeMap::from([("zef".to_string(), unlisted(MemberRole::Read))]);
        let p = with_extension(
            store,
            SpaceAccess::None,
            members,
            false,
            Arc::new(NoAccessExtension),
        );
        assert!(!p.listed_for(Some("zef")));
        assert!(p.listed_for(Some("sam")));
    }

    #[test]
    fn any_listed_grant_lists_the_space() {
        let (_dir, store) = store();
        let members = BTreeMap::from([("zef".to_string(), unlisted(MemberRole::Write))]);
        let extension = TestExtension {
            grants: vec![("zef", MemberEntry::default())],
        };
        let p = with_extension(
            store,
            SpaceAccess::None,
            members,
            false,
            Arc::new(extension),
        );
        assert!(p.listed_for(Some("zef")));
    }

    #[test]
    fn none_entry_does_not_list_the_space() {
        let (_dir, users) = store();
        let members =
            BTreeMap::from([("root".to_string(), MemberEntry::with_role(MemberRole::None))]);
        let ext = TestExtension {
            grants: vec![("root", unlisted(MemberRole::Read))],
        };
        let p = with_extension(users, SpaceAccess::None, members, false, Arc::new(ext));
        assert!(!p.listed_for(Some("root")));
    }

    #[test]
    fn implicit_admin_stays_listed_despite_an_unlisted_grant() {
        let (_dir, users) = store();
        let ext = TestExtension {
            grants: vec![("root", unlisted(MemberRole::Read))],
        };
        let p = with_extension(
            users,
            SpaceAccess::None,
            BTreeMap::new(),
            false,
            Arc::new(ext),
        );
        assert!(p.listed_for(Some("root")));
    }

    #[test]
    fn anonymous_is_always_listed() {
        let p = policy(SpaceAccess::Read, &[], false);
        assert!(p.listed_for(None));
    }

    /// `root` (an admin) with `entry` on a space with public `access`.
    fn admin_with(
        access: SpaceAccess,
        entry: Option<MemberEntry>,
        frozen: bool,
    ) -> (tempfile::TempDir, SpaceAccessPolicy) {
        let (dir, users) = store();
        let members = entry
            .map(|e| BTreeMap::from([("root".to_string(), e)]))
            .unwrap_or_default();
        let p = with_extension(users, access, members, frozen, Arc::new(NoAccessExtension));
        (dir, p)
    }

    #[test]
    fn admin_without_entry_has_full_access() {
        let (_d, p) = admin_with(SpaceAccess::None, None, false);
        assert_eq!(p.level_for(Some("root")), AccessLevel::Write);
        assert!(p.runtime_allowed(Some("root")));
        assert!(p.roster().contains("root"));
    }

    #[test]
    fn admin_with_read_entry_is_read_only() {
        let (_d, p) = admin_with(
            SpaceAccess::None,
            Some(MemberEntry::with_role(MemberRole::Read)),
            false,
        );
        assert_eq!(p.level_for(Some("root")), AccessLevel::Read);
        assert!(!p.runtime_allowed(Some("root")));
    }

    #[test]
    fn admin_with_none_entry_has_no_access() {
        let (_d, p) = admin_with(
            SpaceAccess::None,
            Some(MemberEntry::with_role(MemberRole::None)),
            false,
        );
        assert_eq!(p.level_for(Some("root")), AccessLevel::None);
        assert!(!p.roster().contains("root"));
    }

    #[test]
    fn admin_with_none_entry_keeps_public_access() {
        let (_d, p) = admin_with(
            SpaceAccess::Read,
            Some(MemberEntry::with_role(MemberRole::None)),
            false,
        );
        assert_eq!(p.level_for(Some("root")), AccessLevel::Read);
    }

    #[test]
    fn admin_with_none_entry_keeps_group_grants() {
        let (_dir, users) = store();
        let members =
            BTreeMap::from([("root".to_string(), MemberEntry::with_role(MemberRole::None))]);
        let ext = TestExtension {
            grants: vec![("root", write_grant(true))],
        };
        let p = with_extension(users, SpaceAccess::None, members, false, Arc::new(ext));
        assert_eq!(p.level_for(Some("root")), AccessLevel::Write);
    }

    #[test]
    fn none_entry_does_not_withhold_runtime_from_group_write() {
        let (_dir, users) = store();
        let members =
            BTreeMap::from([("root".to_string(), MemberEntry::with_role(MemberRole::None))]);
        let ext = TestExtension {
            grants: vec![("root", write_grant(true))],
        };
        let p = with_extension(users, SpaceAccess::None, members, false, Arc::new(ext));
        assert!(p.runtime_allowed(Some("root")));
    }

    #[test]
    fn none_entry_does_not_withhold_runtime_on_public_write() {
        let (_d, p) = admin_with(
            SpaceAccess::Write,
            Some(MemberEntry::with_role(MemberRole::None)),
            false,
        );
        assert_eq!(p.level_for(Some("root")), AccessLevel::Write);
        assert!(p.runtime_allowed(Some("root")));
    }

    #[test]
    fn former_admin_with_none_entry_has_no_access() {
        let p = policy(SpaceAccess::None, &[("zef", MemberRole::None)], false);
        assert_eq!(p.level_for(Some("zef")), AccessLevel::None);
        assert!(!p.roster().contains("zef"));
    }

    #[test]
    fn frozen_space_caps_implicit_admin_to_read() {
        let (_d, p) = admin_with(SpaceAccess::None, None, true);
        assert_eq!(p.level_for(Some("root")), AccessLevel::Read);
    }

    fn write_grant(runtime_api: bool) -> MemberEntry {
        MemberEntry {
            runtime_api,
            ..Default::default()
        }
    }

    #[test]
    fn grant_raises_level_and_joins_roster() {
        let (_dir, users) = store();
        let ext = TestExtension {
            grants: vec![("sam", write_grant(true))],
        };
        let p = with_extension(
            users,
            SpaceAccess::None,
            BTreeMap::new(),
            false,
            Arc::new(ext),
        );
        assert_eq!(p.level_for(Some("sam")), AccessLevel::Write);
        assert!(p.runtime_allowed(Some("sam")));
        let roster = p.roster();
        assert!(roster.contains("sam"), "{roster:?}");
        assert!(
            roster.contains("root"),
            "implicit admins are on the roster: {roster:?}"
        );
        assert!(!roster.contains("zef"), "{roster:?}");
    }

    #[test]
    fn opted_out_member_denied_runtime_on_public_write() {
        let (_dir, users) = store();
        let members = BTreeMap::from([("zef".to_string(), write_grant(false))]);
        let ext = TestExtension { grants: vec![] };
        let p = with_extension(users, SpaceAccess::Write, members, false, Arc::new(ext));
        assert_eq!(p.level_for(Some("zef")), AccessLevel::Write);
        assert!(!p.runtime_allowed(Some("zef")));
        assert!(p.runtime_allowed(Some("sam")), "non-member on public write");
    }

    #[test]
    fn member_opt_out_wins_over_group_grants() {
        let (_dir, users) = store();
        let members = BTreeMap::from([("zef".to_string(), write_grant(false))]);
        let read_grant = MemberEntry {
            role: MemberRole::Read,
            ..Default::default()
        };
        let ext = TestExtension {
            grants: vec![("zef", write_grant(true)), ("sam", read_grant)],
        };
        let p = with_extension(users, SpaceAccess::Write, members, false, Arc::new(ext));
        assert!(!p.runtime_allowed(Some("zef")), "the member's own opt-out");
        assert!(
            p.runtime_allowed(Some("sam")),
            "a read grant on a public-write space neither grants nor withholds runtime"
        );
    }

    #[test]
    fn read_grant_does_not_override_write_opt_out() {
        let (_dir, users) = store();
        let read_grant = MemberEntry {
            role: MemberRole::Read,
            ..Default::default()
        };
        let ext = TestExtension {
            grants: vec![("sam", write_grant(false)), ("sam", read_grant)],
        };
        let p = with_extension(
            users,
            SpaceAccess::None,
            BTreeMap::new(),
            false,
            Arc::new(ext),
        );
        assert_eq!(p.level_for(Some("sam")), AccessLevel::Write);
        assert!(!p.runtime_allowed(Some("sam")));
    }

    #[test]
    fn frozen_caps_granted_write_at_read() {
        let (_dir, users) = store();
        let ext = TestExtension {
            grants: vec![("sam", write_grant(true))],
        };
        let p = with_extension(
            users,
            SpaceAccess::None,
            BTreeMap::new(),
            true,
            Arc::new(ext),
        );
        assert_eq!(p.level_for(Some("sam")), AccessLevel::Read);
    }

    #[test]
    fn default_roster_is_members_and_admins() {
        let p = policy(SpaceAccess::None, &[("zef", MemberRole::Read)], false);
        assert_eq!(
            p.roster(),
            BTreeSet::from(["root".to_string(), "zef".to_string()])
        );
    }

    #[test]
    fn runtime_permission_requires_active_writer_and_honors_opt_out() {
        let dir = tempfile::tempdir().unwrap();
        let users = UserStore::create_empty(dir.path()).unwrap();
        users
            .create_user("owner", "owner-password", true, Profile::default())
            .unwrap();
        users
            .create_user("writer", "writer-password", false, Profile::default())
            .unwrap();
        let members = BTreeMap::from([(
            "writer".into(),
            MemberEntry {
                runtime_api: false,
                ..Default::default()
            },
        )]);
        let policy = with_extension(
            users.clone(),
            SpaceAccess::None,
            members,
            false,
            Arc::new(NoAccessExtension),
        );
        assert_eq!(policy.level_for(Some("writer")), AccessLevel::Write);
        assert!(!policy.runtime_allowed(Some("writer")));
        assert!(policy.runtime_allowed(Some("owner")));
        users.set_disabled("writer", true).unwrap();
        assert!(!policy.runtime_allowed(Some("writer")));
        assert!(!policy.runtime_allowed(None));
    }

    #[test]
    fn private_space_denies_anonymous_and_non_members() {
        let p = policy(SpaceAccess::None, &[("zef", MemberRole::Write)], false);
        assert_eq!(p.level_for(None), AccessLevel::None);
        assert_eq!(p.level_for(Some("sam")), AccessLevel::None);
    }

    #[test]
    fn member_roles_map_to_levels() {
        let p = policy(
            SpaceAccess::None,
            &[("zef", MemberRole::Write), ("sam", MemberRole::Read)],
            false,
        );
        assert_eq!(p.level_for(Some("zef")), AccessLevel::Write);
        assert_eq!(p.level_for(Some("sam")), AccessLevel::Read);
    }

    #[test]
    fn admins_always_get_write() {
        let p = policy(SpaceAccess::None, &[], false);
        assert_eq!(p.level_for(Some("root")), AccessLevel::Write);
    }

    #[test]
    fn public_read_is_the_floor_not_a_ceiling() {
        let p = policy(
            SpaceAccess::Read,
            &[("zef", MemberRole::Write), ("sam", MemberRole::Read)],
            false,
        );
        assert_eq!(p.level_for(None), AccessLevel::Read);
        assert_eq!(p.level_for(Some("nobody")), AccessLevel::Read);
        assert_eq!(p.level_for(Some("zef")), AccessLevel::Write);
        assert_eq!(p.level_for(Some("sam")), AccessLevel::Read);
    }

    #[test]
    fn public_write_grants_everyone_write() {
        let p = policy(SpaceAccess::Write, &[], false);
        assert_eq!(p.level_for(None), AccessLevel::Write);
    }

    #[test]
    fn freeze_caps_everyone_including_admins() {
        let p = policy(SpaceAccess::Write, &[("zef", MemberRole::Write)], true);
        assert_eq!(p.level_for(None), AccessLevel::Read);
        assert_eq!(p.level_for(Some("zef")), AccessLevel::Read);
        assert_eq!(p.level_for(Some("root")), AccessLevel::Read);
    }

    #[test]
    fn freeze_does_not_grant_access_to_a_private_space() {
        let p = policy(SpaceAccess::None, &[], true);
        assert_eq!(p.level_for(None), AccessLevel::None);
    }
}
