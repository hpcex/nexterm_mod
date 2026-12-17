//! The API workbench engine (Issue #34), shared by the app and the command line runner.
//! No Tauri here: connections come in through [`net::Connector`], secrets and storage
//! locations from the caller.

pub mod auth;
pub mod charset;
pub mod collection;
pub mod grpc;
pub mod http;
pub mod model;
pub mod net;
pub mod prepare;
pub mod proxy;
pub mod run;
pub mod runner;
pub mod script;
pub mod sse;
pub mod stream_run;
pub mod vars;
pub mod ws;
pub mod yaml;
