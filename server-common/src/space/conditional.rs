use crate::reconcile::{ReconcileRequest, ReconcileResponse};
use crate::{FileMeta, SpaceError, SpacePrimitives};

/// Boxed streaming reader returned by or passed into conditional space operations.
pub type FileReadStream = Box<dyn std::io::Read + Send>;

/// Result of opening a remote file stream alongside its metadata and optional content hash.
pub type RemoteFileStream = (FileReadStream, FileMeta, Option<String>);

/// Conditional/revision-aware operations. Defaults fall back to the
/// unconditional trait methods so non-HTTP backends stay oblivious.
pub trait ConditionalSpacePrimitives: SpacePrimitives {
    /// `precondition`: `Some(MatchesHash(h))` -> If-Match; `Some(NotExists)`
    /// -> If-None-Match: *; `None` -> unconditional.
    /// Returns the written meta plus the new remote content hash when the
    /// server reports one.
    ///
    /// `agent`, here and on the other writes, names the AI agent that made
    /// the change, for a remote that credits it ([`crate::AGENT_HEADER`]).
    fn write_file_conditional(
        &self,
        path: &str,
        data: &[u8],
        meta: Option<&FileMeta>,
        precondition: Option<WritePrecondition>,
        agent: Option<&str>,
    ) -> Result<(FileMeta, Option<String>), SpaceError> {
        let _ = (precondition, agent);
        self.write_file(path, data, meta).map(|m| (m, None))
    }

    /// Streaming counterpart to [`Self::write_file_conditional`]. `open_reader`
    /// may be invoked a second time if the backend retries after re-auth.
    fn write_file_conditional_stream(
        &self,
        path: &str,
        open_reader: &mut dyn FnMut() -> Result<FileReadStream, SpaceError>,
        _len: u64,
        meta: Option<&FileMeta>,
        precondition: Option<WritePrecondition>,
        agent: Option<&str>,
    ) -> Result<(FileMeta, Option<String>), SpaceError> {
        let mut reader = open_reader()?;
        let mut data = Vec::new();
        reader
            .read_to_end(&mut data)
            .map_err(|e| SpaceError::WriteError(format!("{path}: {e}")))?;
        self.write_file_conditional(path, &data, meta, precondition, agent)
    }

    fn delete_file_conditional(
        &self,
        path: &str,
        expected_hash: Option<&str>,
        agent: Option<&str>,
    ) -> Result<(), SpaceError> {
        let _ = (expected_hash, agent);
        self.delete_file(path)
    }

    /// read_file that also surfaces the remote content hash when available.
    fn read_file_with_hash(
        &self,
        path: &str,
    ) -> Result<(Vec<u8>, FileMeta, Option<String>), SpaceError> {
        self.read_file(path).map(|(d, m)| (d, m, None))
    }

    /// Streaming counterpart to [`Self::read_file_with_hash`].
    fn read_file_stream_with_hash(&self, path: &str) -> Result<RemoteFileStream, SpaceError> {
        let (data, meta, hash) = self.read_file_with_hash(path)?;
        Ok((Box::new(std::io::Cursor::new(data)), meta, hash))
    }

    /// Ok(None) means the remote does not support reconciliation.
    fn reconcile(
        &self,
        _path: &str,
        _request: &ReconcileRequest,
        _agent: Option<&str>,
    ) -> Result<Option<ReconcileResponse>, SpaceError> {
        Ok(None)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum WritePrecondition {
    /// If-Match: "sha256:<hash>"
    MatchesHash(String),
    /// If-None-Match: * (create-only)
    NotExists,
}
