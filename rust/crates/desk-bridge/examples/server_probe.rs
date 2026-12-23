//! Local integration harness: port APP_DIR DSH_SESSIONS.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use desk_bridge::server::{ServerConfig, run};

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let port: u16 = args.next().expect("port").parse()?;
    let app = PathBuf::from(args.next().expect("app dir"));
    let sessions = PathBuf::from(args.next().expect("dsh sessions"));
    let mut cfg = ServerConfig::local(port, app, sessions);
    if std::env::var("DEBUG").ok().as_deref() == Some("1") {
        cfg.debug = true;
    }
    run(cfg, Arc::new(AtomicBool::new(false)))
}
