fn main() {
    match std::env::var("AO_UPDATER_TEST_CHILD").as_deref() {
        Ok("fail") => {
            eprintln!("synthetic restart failure");
            std::process::exit(7);
        }
        Ok(ms) => {
            let delay = ms.parse::<u64>().unwrap_or(10_000).min(30_000);
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        Err(_) => {}
    }
}
