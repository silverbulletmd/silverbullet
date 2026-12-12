//! Persistent MCP grants: one per connected app, holding what the user
//! consented to and the refresh-token generation. Refresh tokens carry no
//! `aud`, so the grant records the resource they were issued for.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::tokens::REFRESH_TTL_SECS;

const FILE_NAME: &str = ".silverbullet.mcp-grants.json";
const MAX_GRANTS: usize = 10_000;
/// Live grants one user may hold. `create` refuses past it with
/// [`io::ErrorKind::QuotaExceeded`] rather than evicting an older app.
pub const MAX_GRANTS_PER_USER: usize = 50;
/// A client that lost the response to a refresh may retry with the token it
/// still holds; within this window that is not treated as theft.
const REUSE_GRACE_SECS: u64 = 30;
const TOUCH_PERSIST_SECS: u64 = 3600;
pub const MAX_LABEL_CHARS: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientKind {
    Cimd,
    Dcr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GrantAccess {
    Read,
    Write,
}

impl From<GrantAccess> for crate::auth::AccessLevel {
    fn from(access: GrantAccess) -> Self {
        match access {
            GrantAccess::Read => Self::Read,
            GrantAccess::Write => Self::Write,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GrantSpace {
    pub id: String,
    pub access: GrantAccess,
}

impl<'de> Deserialize<'de> for GrantSpace {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Grants stored before per-space access listed bare ids, all writable.
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Stored {
            Legacy(String),
            Current { id: String, access: GrantAccess },
        }
        Ok(match Stored::deserialize(deserializer)? {
            Stored::Legacy(id) => Self {
                id,
                access: GrantAccess::Write,
            },
            Stored::Current { id, access } => Self { id, access },
        })
    }
}

/// Whether changes made with the grant carry a label next to the person's
/// name. The default (hidden) is what grants stored before labels load as.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct GrantAttribution {
    pub show: bool,
    pub label: String,
}

pub const BAD_LABEL: &str =
    "The name shown for this app must be 1 to 40 characters, without < or >.";

impl GrantAttribution {
    /// The person's choice of how changes are shown. A shown label must be
    /// 1 to 40 characters once trimmed; a hidden one that isn't is replaced
    /// by `fallback`, so ticking the box later starts from a usable label.
    pub fn choose(show: bool, label: &str, fallback: String) -> Result<Self, &'static str> {
        match clean_label(label) {
            Some(label) => Ok(Self { show, label }),
            None if show => Err(BAD_LABEL),
            None => Ok(Self {
                show,
                label: fallback,
            }),
        }
    }
}

/// A change the grant's owner makes after connecting; `None` keeps a field.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GrantUpdate {
    pub spaces: Option<Vec<GrantSpace>>,
    pub attribution: Option<GrantAttribution>,
}

/// A label ends up in a git author name and in `Co-authored-by: name <email>`
/// trailers: a line break there starts another trailer, `<`/`>` another
/// address, and the revision log splits its records on control characters.
fn label_char_allowed(c: char) -> bool {
    !c.is_control() && c != '<' && c != '>'
}

/// A label as stored: trimmed, 1 to 40 characters, none of them refused by
/// [`label_char_allowed`].
pub fn clean_label(raw: &str) -> Option<String> {
    let label = raw.trim();
    let chars = label.chars().count();
    ((1..=MAX_LABEL_CHARS).contains(&chars) && label.chars().all(label_char_allowed))
        .then(|| label.to_string())
}

/// A name an app picked for itself made into a label: refused characters
/// become spaces, runs of whitespace one space, and it is cut to fit.
pub fn label_from_name(name: &str) -> Option<String> {
    let spaced: String = name
        .chars()
        .map(|c| if label_char_allowed(c) { c } else { ' ' })
        .collect();
    let cut: String = spaced
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_LABEL_CHARS)
        .collect();
    clean_label(&cut)
}

/// What the label of a grant starts as: the app's name, or its verified host
/// when it has no usable name.
pub fn default_label(client_name: &str, verified_host: Option<&str>) -> String {
    [Some(client_name), verified_host]
        .into_iter()
        .flatten()
        .find_map(label_from_name)
        .unwrap_or_else(|| "MCP app".to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub username: String,
    pub client_id: String,
    pub client_name: String,
    pub client_kind: ClientKind,
    pub verified_host: Option<String>,
    pub redirect_host: String,
    pub resource: String,
    pub spaces: Vec<GrantSpace>,
    pub scope: String,
    #[serde(default)]
    pub attribution: GrantAttribution,
    pub credential_version: Option<String>,
    pub created_at: u64,
    pub last_used_at: u64,
    pub expires_at: u64,
    pub refresh_gen: u64,
    pub rotated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewGrant {
    pub username: String,
    pub client_id: String,
    pub client_name: String,
    pub client_kind: ClientKind,
    pub verified_host: Option<String>,
    pub redirect_host: String,
    pub resource: String,
    pub spaces: Vec<GrantSpace>,
    pub scope: String,
    pub attribution: GrantAttribution,
    pub credential_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RotateError {
    Unknown,
    Reused,
}

struct State {
    grants: BTreeMap<String, Grant>,
    persisted_last_used: HashMap<String, u64>,
}

impl State {
    fn new(grants: BTreeMap<String, Grant>) -> Self {
        let mut state = Self {
            grants,
            persisted_last_used: HashMap::new(),
        };
        state.mark_persisted();
        state
    }

    fn mark_persisted(&mut self) {
        self.persisted_last_used = self
            .grants
            .iter()
            .map(|(id, grant)| (id.clone(), grant.last_used_at))
            .collect();
    }
}

pub struct GrantStore {
    path: PathBuf,
    state: Mutex<Option<State>>,
    writes: AtomicUsize,
}

impl GrantStore {
    pub fn load(root: &Path) -> io::Result<Self> {
        let path = root.join(FILE_NAME);
        let mut grants: BTreeMap<String, Grant> = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error),
        };
        let now = now_secs();
        grants.retain(|_, grant| grant.expires_at > now);
        // Grants stored before labels have none; give them the label a new
        // grant would start with, so showing it later needs no typing.
        for grant in grants.values_mut() {
            if clean_label(&grant.attribution.label).is_none() {
                grant.attribution.label =
                    default_label(&grant.client_name, grant.verified_host.as_deref());
            }
        }
        persist(&path, &grants)?;
        Ok(Self {
            path,
            state: Mutex::new(Some(State::new(grants))),
            writes: AtomicUsize::new(1),
        })
    }

    /// A new grant for the same user, client and resource replaces the
    /// earlier one, so signing an app in again leaves one connection and the
    /// old tokens stop working.
    pub fn create(&self, grant: NewGrant, now: u64) -> io::Result<Grant> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
        let id: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let grant = Grant {
            id: id.clone(),
            username: grant.username,
            client_id: grant.client_id,
            client_name: grant.client_name,
            client_kind: grant.client_kind,
            verified_host: grant.verified_host,
            redirect_host: grant.redirect_host,
            resource: grant.resource,
            spaces: grant.spaces,
            scope: grant.scope,
            attribution: grant.attribution,
            credential_version: grant.credential_version,
            created_at: now,
            last_used_at: 0,
            expires_at: now + REFRESH_TTL_SECS,
            refresh_gen: 0,
            rotated_at: now,
        };
        self.mutate(now, |grants| {
            grants.retain(|_, existing| !same_app(existing, &grant));
            if user_grant_count(grants, &grant.username) >= MAX_GRANTS_PER_USER {
                return Err(io::Error::new(
                    io::ErrorKind::QuotaExceeded,
                    "too many connected apps for this user",
                ));
            }
            if grants.len() >= MAX_GRANTS {
                return Err(io::Error::other("MCP grant limit exceeded"));
            }
            grants.insert(id, grant.clone());
            Ok((grant, true))
        })
    }

    /// Whether `create` would accept a new grant for this user under the
    /// per-user cap, counting the one it would replace as gone.
    pub fn has_room_for(&self, username: &str, client_id: &str, resource: &str, now: u64) -> bool {
        let replaced = |grant: &Grant| grant.client_id == client_id && grant.resource == resource;
        self.live(now, |grant| grant.username == username && !replaced(grant))
            .len()
            < MAX_GRANTS_PER_USER
    }

    pub fn get_live(&self, id: &str, now: u64) -> Option<Grant> {
        let guard = self.state.lock().ok()?;
        let grant = guard.as_ref()?.grants.get(id)?;
        (grant.expires_at > now).then(|| grant.clone())
    }

    /// Redeems refresh generation `presented_gen`. `Ok` carries the grant at
    /// its current generation, for which the caller issues a new pair.
    pub fn rotate(&self, id: &str, presented_gen: u64, now: u64) -> Result<Grant, RotateError> {
        let outcome = self.mutate(now, |grants| {
            let Some(grant) = grants.get_mut(id) else {
                return Ok((Err(RotateError::Unknown), false));
            };
            if presented_gen == grant.refresh_gen {
                grant.refresh_gen += 1;
                grant.rotated_at = now;
                grant.last_used_at = now;
                grant.expires_at = now + REFRESH_TTL_SECS;
                return Ok((Ok(grant.clone()), true));
            }
            let previous = grant.refresh_gen.checked_sub(1) == Some(presented_gen);
            if previous && now.saturating_sub(grant.rotated_at) <= REUSE_GRACE_SECS {
                return Ok((Ok(grant.clone()), false));
            }
            grants.remove(id);
            Ok((Err(RotateError::Reused), true))
        });
        outcome.unwrap_or(Err(RotateError::Unknown))
    }

    /// Changes only `spaces` and `attribution`, inside the same locked
    /// read-modify-write as `rotate` and `touch`, so a concurrent refresh
    /// keeps the edit. `Ok(None)` when the grant is missing, expired or not
    /// `username`'s. Build `attribution` with [`GrantAttribution::choose`].
    pub fn update(
        &self,
        id: &str,
        username: &str,
        update: GrantUpdate,
    ) -> io::Result<Option<Grant>> {
        self.mutate(now_secs(), |grants| {
            let Some(grant) = grants
                .get_mut(id)
                .filter(|grant| grant.username == username)
            else {
                return Ok((None, false));
            };
            if let Some(spaces) = update.spaces {
                grant.spaces = spaces;
            }
            if let Some(attribution) = update.attribution {
                grant.attribution = attribution;
            }
            Ok((Some(grant.clone()), true))
        })
    }

    pub fn touch(&self, id: &str, now: u64) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        let Some(state) = guard.as_mut() else {
            return;
        };
        let Some(grant) = state.grants.get_mut(id) else {
            return;
        };
        grant.last_used_at = grant.last_used_at.max(now);
        let persisted = state.persisted_last_used.get(id).copied().unwrap_or(0);
        if now.saturating_sub(persisted) <= TOUCH_PERSIST_SECS {
            return;
        }
        match persist(&self.path, &state.grants) {
            Ok(()) => {
                self.writes.fetch_add(1, Ordering::Relaxed);
                state.mark_persisted();
            }
            Err(error) => tracing::warn!("could not record MCP grant use: {error}"),
        }
    }

    pub fn revoke(&self, id: &str) -> io::Result<bool> {
        self.mutate(now_secs(), |grants| {
            let removed = grants.remove(id).is_some();
            Ok((removed, removed))
        })
    }

    pub fn revoke_for_user(&self, username: &str) -> io::Result<usize> {
        self.mutate(now_secs(), |grants| {
            let before = grants.len();
            grants.retain(|_, grant| grant.username != username);
            let removed = before - grants.len();
            Ok((removed, removed > 0))
        })
    }

    pub fn list_for_user(&self, username: &str) -> Vec<Grant> {
        self.live(now_secs(), |grant| grant.username == username)
    }

    pub fn list_all(&self) -> Vec<Grant> {
        self.live(now_secs(), |_| true)
    }

    pub fn has_live_grant_for_client(&self, client_id: &str, now: u64) -> bool {
        !self
            .live(now, |grant| grant.client_id == client_id)
            .is_empty()
    }

    fn live(&self, now: u64, keep: impl Fn(&Grant) -> bool) -> Vec<Grant> {
        let Ok(guard) = self.state.lock() else {
            return Vec::new();
        };
        let Some(state) = guard.as_ref() else {
            return Vec::new();
        };
        state
            .grants
            .values()
            .filter(|grant| grant.expires_at > now && keep(grant))
            .cloned()
            .collect()
    }

    /// Applies `change` to a copy; the bool says whether it must be written.
    /// A failed write disables the store, so a revocation that did not reach
    /// disk cannot be undone by a restart while the old state keeps serving.
    fn mutate<R>(
        &self,
        now: u64,
        change: impl FnOnce(&mut BTreeMap<String, Grant>) -> io::Result<(R, bool)>,
    ) -> io::Result<R> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| io::Error::other("MCP grant store unavailable"))?;
        let state = guard
            .as_mut()
            .ok_or_else(|| io::Error::other("MCP grant store unavailable"))?;
        let mut updated = state.grants.clone();
        updated.retain(|_, grant| grant.expires_at > now);
        let (result, dirty) = change(&mut updated)?;
        if dirty {
            if let Err(error) = persist(&self.path, &updated) {
                *guard = None;
                return Err(error);
            }
            self.writes.fetch_add(1, Ordering::Relaxed);
            *state = State::new(updated);
        }
        Ok(result)
    }

    #[cfg(test)]
    fn writes(&self) -> usize {
        self.writes.load(Ordering::Relaxed)
    }
}

fn same_app(a: &Grant, b: &Grant) -> bool {
    a.username == b.username && a.client_id == b.client_id && a.resource == b.resource
}

fn user_grant_count(grants: &BTreeMap<String, Grant>, username: &str) -> usize {
    grants
        .values()
        .filter(|grant| grant.username == username)
        .count()
}

fn persist(path: &Path, grants: &BTreeMap<String, Grant>) -> io::Result<()> {
    let bytes = serde_json::to_vec(grants).map_err(io::Error::other)?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        std::fs::rename(&temp, path)?;
        #[cfg(unix)]
        std::fs::File::open(
            path.parent()
                .ok_or_else(|| io::Error::other("missing grant directory"))?,
        )?
        .sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests;
