//! Pure-Rust replacement for the former Node dashboard bridge.
//!
//! This crate owns the HTTP server, source adapters and shared aggregation.
//! Modules are kept separate so each adapter can be compared with the
//! original Node behavior while it is ported.

pub mod core;
pub mod imap;
pub mod mail_service;
pub mod models;
pub mod server;
pub mod sources;
pub mod wecom;

pub use models::*;
