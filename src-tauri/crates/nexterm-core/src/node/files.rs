//! Wire contract for native node files. Metadata uses RPC, listings and bytes use
//! flow-controlled streams. A short read, truncated listing or missing commit is a failure.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FileStream {
    List { path: String },
    RemoveTree { path: String },
    Read { path: String, offset: u64, length: Option<u64> },
    Write { path: String, size: u64 },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FileRpc {
    Home,
    Stat { path: String },
    Folder { path: String },
    Mkdir { path: String },
    CreateEmpty { path: String },
    Rename { from: String, to: String },
    RemoveFile { path: String },
    RemoveDir { path: String },
    RemoveTree { path: String },
    SetMtime { path: String, time: u64 },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Entry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub mtime: Option<u64>,
}

/// A zero length terminates a listing. Otherwise u32 big-endian length + JSON.
pub const MAX_RECORD: usize = 512 * 1024;
/// Follows exactly the advertised number of bytes, even for an empty upload.
/// Closing a stream without this marker never publishes the temporary file.
pub const COMMIT: u8 = 1;
