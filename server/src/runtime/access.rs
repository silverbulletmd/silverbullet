use std::sync::Arc;

use super::RuntimeError;
use crate::auth::{AccessLevel, AccessPolicy, Actor};
use crate::multi::users::UserStore;

/// The checks every runtime backend runs before serving a person: the
/// Chrome-backed `ScopedRuntime` and any provider-supplied backend share it so
/// none of them can skip a check.
#[derive(Clone)]
pub struct RuntimeDoor {
    policy: Arc<dyn AccessPolicy>,
    users: Option<Arc<UserStore>>,
}

impl RuntimeDoor {
    pub fn new(policy: Arc<dyn AccessPolicy>, users: Option<Arc<UserStore>>) -> Self {
        Self { policy, users }
    }

    pub fn admit(&self, actor: &Actor) -> Result<(), RuntimeError> {
        if actor.level != AccessLevel::Write
            || !self.policy.runtime_allowed(actor.username.as_deref())
        {
            return Err(RuntimeError::Forbidden);
        }
        if let (Some(users), Some(username)) = (&self.users, &actor.username) {
            let current = users
                .credential_version(username)
                .ok_or(RuntimeError::Forbidden)?;
            if actor.credential_version.as_deref() != Some(current.as_str()) {
                return Err(RuntimeError::Forbidden);
            }
        }
        Ok(())
    }

    /// The credential version a runtime admitted for `actor` must keep
    /// matching; `None` where versions are not tracked.
    pub fn admitted_version(&self, actor: &Actor) -> Option<String> {
        match (&self.users, &actor.username) {
            (Some(_), Some(_)) => actor.credential_version.clone(),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::AuthorizedPolicy;
    use crate::multi::users::Profile;

    struct ReadOnlyRuntime;
    impl AccessPolicy for ReadOnlyRuntime {
        fn level_for(&self, _: Option<&str>) -> AccessLevel {
            AccessLevel::Write
        }
        fn runtime_allowed(&self, _: Option<&str>) -> bool {
            false
        }
    }

    fn users() -> (tempfile::TempDir, Arc<UserStore>) {
        let dir = tempfile::tempdir().unwrap();
        let users = UserStore::create_empty(dir.path()).unwrap();
        users
            .create_user("river", "pw", false, Profile::default())
            .unwrap();
        (dir, users)
    }

    fn writer(users: &UserStore) -> Actor {
        Actor {
            username: Some("river".into()),
            credential_version: users.credential_version("river"),
            level: AccessLevel::Write,
            ..Default::default()
        }
    }

    #[test]
    fn admit_refuses_read() {
        let (_dir, users) = users();
        let door = RuntimeDoor::new(Arc::new(AuthorizedPolicy), Some(users.clone()));
        let actor = Actor {
            level: AccessLevel::Read,
            ..writer(&users)
        };
        assert!(matches!(door.admit(&actor), Err(RuntimeError::Forbidden)));
    }

    #[test]
    fn admit_refuses_without_runtime_permission() {
        let (_dir, users) = users();
        let door = RuntimeDoor::new(Arc::new(ReadOnlyRuntime), Some(users.clone()));
        assert!(matches!(
            door.admit(&writer(&users)),
            Err(RuntimeError::Forbidden)
        ));
    }

    #[test]
    fn admit_refuses_stale_credential_version() {
        let (_dir, users) = users();
        let door = RuntimeDoor::new(Arc::new(AuthorizedPolicy), Some(users.clone()));
        let actor = writer(&users);
        users.bump_session_epoch("river").unwrap();
        assert!(matches!(door.admit(&actor), Err(RuntimeError::Forbidden)));
        users.set_disabled("river", true).unwrap();
        assert!(matches!(
            door.admit(&writer(&users)),
            Err(RuntimeError::Forbidden)
        ));
    }

    #[test]
    fn admit_accepts_writer() {
        let (_dir, users) = users();
        let door = RuntimeDoor::new(Arc::new(AuthorizedPolicy), Some(users.clone()));
        assert!(door.admit(&writer(&users)).is_ok());
        let without_users = RuntimeDoor::new(Arc::new(AuthorizedPolicy), None);
        assert!(without_users
            .admit(&Actor {
                level: AccessLevel::Write,
                ..Default::default()
            })
            .is_ok());
    }
}
