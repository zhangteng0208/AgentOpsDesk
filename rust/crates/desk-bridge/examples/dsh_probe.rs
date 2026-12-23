use desk_bridge::core::*;
use desk_bridge::sources::dsh::DshSource;
use std::time::Instant;

fn main() {
    let root = std::env::args().nth(1).expect("session root");
    let json_only = std::env::args().any(|a| a == "--json");
    let now = now_ms();
    let mut source = DshSource::new(root, 2_880 * 60_000);
    let started = Instant::now();
    let emissions = source.scan(true, now);
    let elapsed = started.elapsed();
    if let Some(pos) = std::env::args().position(|a| a == "--bench") {
        let rounds: usize = std::env::args()
            .nth(pos + 1)
            .and_then(|v| v.parse().ok())
            .unwrap_or(8);
        for i in 0..rounds {
            let tick = Instant::now();
            let added = source.scan(false, now_ms() + i as i64);
            println!(
                "scan {} ms={:.2} emissions={}",
                i + 1,
                tick.elapsed().as_secs_f64() * 1000.0,
                added.len()
            );
            std::thread::sleep(std::time::Duration::from_millis(800));
        }
    }
    let sessions = source.sessions();
    if let Some(pos) = std::env::args().position(|a| a == "--dump") {
        let needle = std::env::args().nth(pos + 1).unwrap_or_default();
        for s in sessions.iter().filter(|s| s.title.contains(&needle)) {
            println!(
                "DUMP {} current={:?} open_step={:?}",
                s.file.as_deref().unwrap_or(""),
                s.current,
                s.open_step
            );
            let events = desk_bridge::sources::dsh::parse_session(
                &std::fs::read(s.file.as_ref().unwrap()).unwrap(),
            );
            let fresh = desk_bridge::sources::dsh::fold_session(&s.id, &events, s.mtime);
            println!(
                "FRESH current={:?} last_calls={:?}",
                fresh.current,
                fresh
                    .calls
                    .iter()
                    .rev()
                    .take(4)
                    .map(|c| (&c.call_id, &c.name, c.done))
                    .collect::<Vec<_>>()
            );
            for e in events.iter().rev().take(35).rev() {
                let d = e.get("data").filter(|v| v.is_object()).unwrap_or(e);
                println!(
                    "{} seq={} data.callId={} data.toolCallId={} msg.callId={} msg.toolCallId={} name={} isError={}",
                    e.get("type").and_then(|v| v.as_str()).unwrap_or(""),
                    e.get("seq").map(|v| v.to_string()).unwrap_or_default(),
                    d.get("callId").map(|v| v.to_string()).unwrap_or_default(),
                    d.get("toolCallId")
                        .map(|v| v.to_string())
                        .unwrap_or_default(),
                    d.pointer("/message/callId")
                        .map(|v| v.to_string())
                        .unwrap_or_default(),
                    d.pointer("/message/toolCallId")
                        .map(|v| v.to_string())
                        .unwrap_or_default(),
                    d.get("name").map(|v| v.to_string()).unwrap_or_default(),
                    d.pointer("/message/isError")
                        .map(|v| v.to_string())
                        .unwrap_or_default(),
                );
            }
        }
        return;
    }
    let stats = source.stats(now);
    let mut codes = Codes::default();
    let state = build_state(StateInput {
        sessions: &sessions,
        live: None,
        codes: &mut codes,
        active_ms: 45 * 60_000,
        ws_ms: 2_880 * 60_000,
        max_agents: 12,
        max_tasks: 240,
        served_from: "app",
        source: "dsh",
        now,
    });
    if json_only {
        println!("{}", serde_json::to_string(&state).unwrap());
        return;
    }
    println!(
        "elapsed_ms={} sessions={} active={} running={} files={} emissions={} tasks={} agents={} workflows={}",
        elapsed.as_millis(),
        stats.0,
        stats.1,
        stats.2,
        stats.3,
        emissions.len(),
        state.tasks.len(),
        state.agents.len(),
        state.workflows.len()
    );
    for a in &state.agents {
        println!("agent {} {} {}", a.code, a.src, a.title);
    }
    let mut sorted = sessions.clone();
    sorted.sort_by(|a, b| a.mtime.cmp(&b.mtime).reverse());
    for s in sorted.iter().filter(|s| s.running()) {
        println!(
            "running mtime={} current={:?} open_step={:?} title={}",
            s.mtime, s.current, s.open_step, s.title
        );
    }
}
