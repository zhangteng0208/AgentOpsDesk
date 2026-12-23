fn main() {
    let info = desk_updater::check_latest();
    println!(
        "{}",
        serde_json::to_string_pretty(&info).unwrap_or_else(|e| e.to_string())
    );
}
