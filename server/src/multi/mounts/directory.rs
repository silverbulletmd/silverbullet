//! Where a host finds its sources: the manager's current instances, by id.

use std::collections::HashMap;
use std::sync::{Arc, RwLock, Weak};

use crate::multi::instance::SpaceInstance;

/// The running instances, republished by the manager after every install, so
/// a host reaches a rebuilt source without being rebuilt itself. Holds weak
/// references: a host holds the directory, so a strong one would keep every
/// host alive through itself.
#[derive(Default)]
pub struct MountDirectory {
    instances: RwLock<HashMap<String, Weak<SpaceInstance>>>,
}

impl MountDirectory {
    /// Replaces the directory's contents with `instances`.
    pub fn publish(&self, instances: &HashMap<String, Arc<SpaceInstance>>) {
        let published = instances
            .iter()
            .map(|(id, inst)| (id.clone(), Arc::downgrade(inst)))
            .collect();
        *self.instances.write().unwrap() = published;
    }

    /// The current instance of space `id`, if it still runs.
    pub fn get(&self, id: &str) -> Option<Arc<SpaceInstance>> {
        self.instances.read().unwrap().get(id)?.upgrade()
    }
}
