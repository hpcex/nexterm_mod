//! The parts of Nexterm that do not need Tauri or WebView2: outbound connections,
//! the relay link and its encryption, local pseudo terminals, serial ports and the
//! shell integration scripts. Shared by the desktop app and the remote node.

pub mod agent_access;
pub mod agent_history;
pub mod git_bash;
pub mod models;
pub mod net;
pub mod node;
pub mod paths;
pub mod pty;
pub mod relay_link;
pub mod remote_crypto;
pub mod serial;
pub mod shell_integration;
pub mod sink;
