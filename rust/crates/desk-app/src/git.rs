use anyhow::{Context, Result};
use chrono::{DateTime, Local, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "PascalCase")]
pub struct GitConfig {
    pub enabled: bool,
    pub show_panel: bool,
    pub interval_sec: i64,
    pub max_commits: usize,
    pub repos: Vec<String>,
}
impl Default for GitConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            show_panel: true,
            interval_sec: 60,
            max_commits: 80,
            repos: vec![],
        }
    }
}
impl GitConfig {
    pub fn path(root: &Path) -> PathBuf {
        root.join("git-repos.json")
    }
    pub fn load(root: &Path) -> Self {
        let path = Self::path(root);
        let mut c = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Self>(&s).ok())
            .unwrap_or_default();
        c.interval_sec = c.interval_sec.clamp(20, 3600);
        c.max_commits = c.max_commits.clamp(10, 500);
        let mut seen = std::collections::HashSet::new();
        c.repos
            .retain(|p| !p.trim().is_empty() && seen.insert(p.to_ascii_lowercase()));
        if !path.exists() {
            let _ = c.save(root);
        }
        c
    }
    pub fn save(&self, root: &Path) -> Result<()> {
        let path = Self::path(root);
        let tmp = root.join("git-repos.json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self)?).context("写 git-repos.json")?;
        fs::rename(tmp, path).context("替换 git-repos.json")
    }
    pub fn add(&mut self, root: &Path, raw: &str) -> Result<String> {
        let path = fs::canonicalize(raw).context("目录不存在")?;
        let text = path
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_string();
        if !path.join(".git").exists() {
            anyhow::bail!("不是 git 仓库（找不到 .git）");
        }
        if self.repos.iter().any(|p| p.eq_ignore_ascii_case(&text)) {
            anyhow::bail!("已经在列表里");
        }
        self.repos.push(text);
        self.save(root)?;
        Ok("已添加".into())
    }
    pub fn remove(&mut self, root: &Path, path: &str) {
        let n = self.repos.len();
        self.repos.retain(|p| !p.eq_ignore_ascii_case(path));
        if n != self.repos.len() {
            let _ = self.save(root);
        }
    }
}

fn git(repo: &str, args: &[&str]) -> std::result::Result<String, String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(repo).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let out = command.output().map_err(|e| format!("fatal: {e}"))?;
    let so = String::from_utf8_lossy(&out.stdout).to_string();
    let se = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() && so.trim().is_empty() {
        Err(format!(
            "fatal: {}",
            se.lines().next().unwrap_or("git 失败")
        ))
    } else {
        Ok(so)
    }
}

fn count_uncommitted_files(porcelain: &str) -> usize {
    // `git status --porcelain=v1` emits one line per changed path. A rename is
    // still one line (source -> destination), unlike its two `-z` records.
    porcelain.lines().filter(|line| !line.is_empty()).count()
}

fn uncommitted_files(repo: &str) -> Option<usize> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(repo)
        .args(["status", "--porcelain=v1", "--untracked-files=all"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let out = command.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(count_uncommitted_files(&String::from_utf8_lossy(
        &out.stdout,
    )))
}

#[derive(Debug)]
struct Commit {
    repo: String,
    short: String,
    author: String,
    at: Option<DateTime<Utc>>,
    subject: String,
    add: u64,
    del: u64,
    files: u32,
    merge: bool,
}

fn parse_log(text: &str, repo: &str) -> Vec<Commit> {
    let mut out = Vec::new();
    let mut current: Option<(Commit, u64, u64, u32)> = None;
    fn flush(out: &mut Vec<Commit>, cur: &mut Option<(Commit, u64, u64, u32)>) {
        if let Some((mut c, a, d, f)) = cur.take() {
            c.add = a;
            c.del = d;
            c.files = f;
            out.push(c);
        }
    }
    for raw in text.lines() {
        if raw.is_empty() {
            flush(&mut out, &mut current);
            continue;
        }
        if let Some(rest) = raw.strip_prefix("\u{1}C") {
            flush(&mut out, &mut current);
            let f: Vec<&str> = rest.split('\u{1f}').collect();
            if f.len() < 6 {
                continue;
            }
            current = Some((
                Commit {
                    repo: repo.into(),
                    short: f[1].into(),
                    author: f[2].into(),
                    at: DateTime::parse_from_rfc3339(f[3])
                        .ok()
                        .map(|d| d.with_timezone(&Utc)),
                    subject: f[4].into(),
                    add: 0,
                    del: 0,
                    files: 0,
                    merge: f[5].split_whitespace().count() > 1,
                },
                0,
                0,
                0,
            ));
        } else if let Some((_, a, d, n)) = current.as_mut() {
            let c: Vec<&str> = raw.split('\t').collect();
            if c.len() >= 3 {
                *n += 1;
                if let Ok(v) = c[0].parse::<u64>() {
                    *a += v;
                }
                if let Ok(v) = c[1].parse::<u64>() {
                    *d += v;
                }
            }
        }
    }
    flush(&mut out, &mut current);
    out
}

fn local_day(ts: Option<DateTime<Utc>>) -> Option<chrono::NaiveDate> {
    ts.and_then(|t| Local.timestamp_opt(t.timestamp(), 0).single())
        .map(|t| t.date_naive())
}

pub fn refresh(cfg: &GitConfig) -> (Value, String) {
    let now = Local::now();
    let mut repos = Vec::new();
    let mut timeline = Vec::new();
    for path in &cfg.repos {
        let name = Path::new(path.trim_end_matches(['\\', '/']))
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone());
        let branch = git(path, &["rev-parse", "--abbrev-ref", "HEAD"])
            .unwrap_or_default()
            .trim()
            .to_string();
        let dirty_files = uncommitted_files(path);
        let spec =
            "--pretty=format:\u{1}C%H\u{1f}%h\u{1f}%an\u{1f}%aI\u{1f}%s\u{1f}%P\u{1f} --numstat"
                .to_string();
        match git(path, &["log", "-n", &cfg.max_commits.to_string(), "--date=iso-strict", &spec]) {
            Ok(log) if !log.starts_with("fatal:") && !log.to_ascii_lowercase().contains("not a git repository") => {
                let rows = parse_log(&log, &name);
                repos.push(json!({"name":name,"path":path,"branch":if branch.starts_with("fatal"){String::new()}else{branch},"count":rows.len(),"dirtyFiles":dirty_files,"error":null}));
                timeline.extend(rows);
            }
            Ok(log) => repos.push(json!({"name":name,"path":path,"branch":"","count":0,"dirtyFiles":dirty_files,"error":log.lines().next().unwrap_or("git 错误").chars().take(160).collect::<String>()})),
            Err(e) => repos.push(json!({"name":name,"path":path,"branch":"","count":0,"dirtyFiles":dirty_files,"error":e})),
        }
    }
    timeline.sort_by_key(|x| std::cmp::Reverse(x.at));
    let today = now.date_naive();
    let week = today - chrono::Duration::days(6);
    let total = timeline.len();
    let count_today = timeline
        .iter()
        .filter(|c| local_day(c.at) == Some(today))
        .count();
    let count_week = timeline
        .iter()
        .filter(|c| local_day(c.at).is_some_and(|d| d >= week))
        .count();
    let last = timeline
        .first()
        .and_then(|c| c.at)
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true));
    let payload = json!({
        "at":now.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, false),"enabled":cfg.enabled,"show":cfg.show_panel,
        "intervalSec":cfg.interval_sec,"generatedMs":0,"repos":repos,
        "timeline":timeline.iter().map(|c| json!({"repo":c.repo,"shortSha":c.short,"author":c.author,
            "at":c.at.map(|t|t.to_rfc3339_opts(chrono::SecondsFormat::AutoSi,true)),"subject":c.subject,
            "add":c.add,"del":c.del,"files":c.files,"merge":c.merge})).collect::<Vec<_>>(),
        "stats":{"repos":cfg.repos.len(),"total":total,"today":count_today,"week":count_week,"lastAt":last}
    });
    (
        payload,
        format!(
            "{} 个仓库 / {total} 条提交（今日 {count_today}）",
            cfg.repos.len()
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_control_delimited_git_log_and_binary_counts() {
        let s = "\u{1}Cabc\u{1f}abc\u{1f}Ann\u{1f}2026-01-01T00:00:00+08:00\u{1f}hello\u{1f}p1 p2\u{1f}\n2\t3\ta.rs\n-\t-\tb.bin\n";
        let c = parse_log(s, "repo");
        assert_eq!(c.len(), 1);
        assert_eq!((c[0].add, c[0].del, c[0].files), (2, 3, 2));
        assert!(c[0].merge);
    }

    #[test]
    fn counts_porcelain_entries_as_changed_files() {
        let status = " M deploy/docker-compose.yml\n?? notes/new file.md\nR  old.txt -> new.txt\nA  staged.txt\n";
        assert_eq!(count_uncommitted_files(status), 4);
        assert_eq!(count_uncommitted_files(""), 0);
    }
}
