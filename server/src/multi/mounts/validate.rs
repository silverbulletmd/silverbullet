//! Validation of `mounts`: what a mount may name and mount, and which new
//! mounts would cover files the host already has.

use std::collections::BTreeSet;
use std::path::Path;

use super::table::{MountTable, Owner, CONFIG_FILES};
use crate::multi::config::{MultiConfig, SpaceConfig};
use crate::multi::instance::resolve_folder;
use crate::multi::validate::FieldError;

fn error(id: &str, message: impl Into<String>) -> FieldError {
    FieldError {
        field: format!("{id}.mounts"),
        message: message.into(),
    }
}

fn folder_problem(folder: &str) -> Option<&'static str> {
    if folder.is_empty() {
        return Some("a mount must name a folder");
    }
    if folder.split('/').any(|segment| segment.starts_with('.')) {
        return Some("a mounted folder can't be inside a dot folder");
    }
    if folder.trim_end_matches('/').split('/').any(str::is_empty) {
        return Some("a mounted folder can't have an empty folder name");
    }
    if CONFIG_FILES.contains(&folder.trim_end_matches('/')) {
        return Some("a mounted folder can't be a config file");
    }
    None
}

pub(crate) fn validate_mounts(config: &MultiConfig, errors: &mut Vec<FieldError>) {
    let mut ids: Vec<&String> = config.spaces.keys().collect();
    ids.sort();
    for id in ids {
        let space = &config.spaces[id];
        let mut folders: Vec<&str> = Vec::new();
        for mount in &space.mounts {
            let source = mount.source.as_str();
            if source == id {
                errors.push(error(id, "a space can't mount itself"));
            } else if let Some(other) = config.spaces.get(source) {
                if other.mounts.iter().any(|m| m.source == *id) {
                    errors.push(error(
                        id,
                        format!("{:?} and this space can't mount each other", other.name),
                    ));
                }
            } else {
                errors.push(error(id, format!("unknown space {source:?}")));
            }
            let folder = mount.folder.as_str();
            match folder_problem(folder) {
                Some(problem) => errors.push(error(id, format!("folder {folder:?}: {problem}"))),
                None => folders.push(folder),
            }
        }
        for (i, a) in folders.iter().enumerate() {
            for b in &folders[i + 1..] {
                if a.starts_with(b) || b.starts_with(a) {
                    let (short, long) = if a.len() <= b.len() { (a, b) } else { (b, a) };
                    errors.push(error(id, format!("folders {short} and {long} overlap")));
                }
            }
        }
    }
}

/// The files in `root`'s subfolder `folder`, as space paths.
fn files_under(root: &Path, folder: &str) -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // Dot paths always stay the host's: no mount hides them.
            if name.starts_with('.') {
                continue;
            }
            let rel = format!("{prefix}{name}");
            match entry.file_type() {
                Ok(t) if t.is_dir() => walk(&entry.path(), &format!("{rel}/"), out),
                Ok(t) if t.is_file() => out.push(rel),
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    walk(&root.join(folder.trim_end_matches('/')), folder, &mut out);
    out.sort();
    out
}

/// Whether `source`'s own files (not what it mounts) have `folder` as a
/// directory. Read from disk, as the clash check reads the host's files.
/// Dot folders never count, and neither does a folder the source mounts from
/// elsewhere (or one inside it), even when its disk has one: mounts don't
/// chain.
pub(crate) fn source_has_folder(root: &Path, id: &str, source: &SpaceConfig, folder: &str) -> bool {
    if folder_problem(folder).is_some() || MountTable::new(source).owner(folder) != Owner::Host {
        return false;
    }
    resolve_folder(root, id, &source.folder)
        .join(folder.trim_end_matches('/'))
        .is_dir()
}

/// The problems of the mounts `proposed` adds (a source and folder pair a
/// host didn't have): a folder its source doesn't have, or one holding files
/// the host already has. Mounts a host already had are left alone: a clash
/// that exists is not made worse, and a source folder deleted since doesn't
/// block the host's other changes.
pub(crate) fn introduced_mount_problems(
    current: &MultiConfig,
    proposed: &MultiConfig,
    root: &Path,
) -> Vec<FieldError> {
    let mut errors = Vec::new();
    let mut ids: Vec<&String> = proposed.spaces.keys().collect();
    ids.sort();
    for id in ids {
        let space = &proposed.spaces[id];
        let had: BTreeSet<(&str, &str)> = current
            .spaces
            .get(id)
            .into_iter()
            .flat_map(|s| &s.mounts)
            .map(|m| (m.source.as_str(), m.folder.as_str()))
            .collect();
        let space_folder = resolve_folder(root, id, &space.folder);
        let table = MountTable::new(space);
        for mount in &space.mounts {
            let folder = mount.folder.as_str();
            if folder_problem(folder).is_some() || had.contains(&(mount.source.as_str(), folder)) {
                continue;
            }
            if let Some(source) = proposed.spaces.get(&mount.source) {
                if !source_has_folder(root, &mount.source, source, folder) {
                    errors.push(error(
                        id,
                        format!("folder {folder} doesn't exist in {:?}", source.name),
                    ));
                    continue;
                }
            }
            // What the mount would hide, as the running host decides it.
            let mut files = files_under(&space_folder, folder);
            files.retain(|file| table.owner(file) != Owner::Host);
            if files.is_empty() {
                continue;
            }
            let mut listed = files
                .iter()
                .take(10)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            if files.len() > 10 {
                listed.push_str(&format!(", and {} more", files.len() - 10));
            }
            errors.push(error(
                id,
                format!("files already in mounted folder {folder}: {listed} — move them first"),
            ));
        }
    }
    errors
}
