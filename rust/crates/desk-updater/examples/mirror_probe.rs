//! One-off probe: prove that a failing direct GitHub asset download falls back
//! to the configured mirrors instead of aborting the update.
//!
//! Run with `cargo run -p desk-updater --example mirror_probe`.

use desk_updater::{UpdateInfo, prepare};

fn main() {
    let version = std::env::args().nth(1).unwrap_or_else(|| "1.1.12".into());
    let base =
        format!("https://github.com/zhangteng0208/AgentOpsDesk/releases/download/v{version}");
    let info = UpdateInfo {
        available: true,
        current_version: "0.0.0".into(),
        latest_version: Some(format!("{version}-probe")),
        notes: None,
        release_url: None,
        publisher: None,
        asset_name: Some("AgentOpsDesk-win-x64.zip".into()),
        download_url: Some(format!("{base}/AgentOpsDesk-win-x64.zip")),
        checksum_url: Some(format!("{base}/AgentOpsDesk-win-x64.zip.sha256")),
        asset_size: 0,
        error: None,
    };
    let mut last = 0u64;
    let started = std::time::Instant::now();
    match prepare(&info, &mut |read, total| {
        if read.saturating_sub(last) >= 1_000_000 {
            last = read;
            println!("  {read} / {total} bytes");
        }
    }) {
        Ok(prepared) => {
            println!(
                "OK bytes={} payload={} elapsed={:.1}s",
                prepared.package_bytes,
                prepared.payload_dir.display(),
                started.elapsed().as_secs_f32()
            );
        }
        Err(e) => {
            println!(
                "FAILED after {:.1}s: {e:#}",
                started.elapsed().as_secs_f32()
            );
            std::process::exit(1);
        }
    }
}
