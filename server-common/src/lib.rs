//! Shared building blocks for the SilverBullet server and CLI: the
//! `SpacePrimitives` storage abstraction, its implementations, and the
//! associated data types.

pub mod crypto;
pub mod durable;
pub mod egress;
pub mod git_starting_point;
pub mod http_client;
pub mod reconcile;
pub mod revision;
pub mod space;
pub mod starter_kits;
pub mod types;
pub mod upgrade;

/// The request header a signed-in client uses to say an AI agent made this
/// write: the label shown after the person's name, as "<person> (<label>)".
/// Sync sends it for files a Desktop MCP app changed.
pub const AGENT_HEADER: &str = "X-Agent";

pub use types::{BootConfig, FileMeta, Listing, RevisionsMode, SpaceError, SpacePrimitives};

pub mod page;
