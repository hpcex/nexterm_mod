//! Remote node: use another machine's network and devices through the relay, or directly on
//! the LAN (`direct`) (docs/design/remote-node.zh-CN.md). It serves TCP / serial / ADB / shell
//! streams to trusted controllers: identity and authentication, then transport, streams and policy.
//!
//! Two framing layers, do not mix them: `auth` frames (type byte 0x10-0x2F: HELLO_PW, PW_REPLY,
//! PW_DONE, HELLO_DEV, DEV_ACCEPT, AUTH_REJECT) travel in the clear before any session exists and
//! end in a `remote_crypto::Session`. `proto` frames (`Kind`, e.g. OPEN 0x10, DATA 0x20) only ever
//! appear as the plaintext of that session's DATA frames, so the overlapping byte values never meet.
//! `policy::Denied` becomes `proto::OpenErr { code: "denied" }` via `From`.

pub mod audit;
pub mod files;
#[cfg(windows)]
mod host_files;
#[cfg(windows)]
pub mod windows_files;
pub mod auth;
pub mod client;
pub mod devices;
pub mod direct;
pub mod id;
pub mod mux;
pub mod password;
pub mod policy;
pub mod proto;
pub mod stream;
pub mod host;
mod host_link;
mod host_direct;
mod host_open;
mod host_relay;
pub mod host_store;
pub mod control;

#[cfg(test)]
mod e2e_tests;
