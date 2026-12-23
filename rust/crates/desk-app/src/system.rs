//! 本机采样全部经 sysinfo/Win32，在后台工作线程执行，不阻塞 WebView 消息循环。
use crate::feeds::FeedOutput;
use chrono::Local;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use sysinfo::{Disks, Networks, System};

pub struct Monitor {
    sys: System,
    disks: Disks,
    networks: Networks,
    last: Instant,
    last_rx: u64,
    last_tx: u64,
    tick: u64,
    secs: u64,
    disk_rows: Vec<Value>,
}
impl Monitor {
    pub fn new(secs: u64) -> Self {
        let mut s = System::new_all();
        s.refresh_all();
        let networks = Networks::new_with_refreshed_list();
        let rx = net_totals(&networks).0;
        let tx = net_totals(&networks).1;
        Self {
            sys: s,
            disks: Disks::new_with_refreshed_list(),
            networks,
            last: Instant::now(),
            last_rx: rx,
            last_tx: tx,
            tick: 0,
            secs: secs.clamp(1, 60),
            disk_rows: vec![],
        }
    }
    fn disks(&mut self) {
        self.disks.refresh();
        self.disk_rows=self.disks.list().iter().filter(|d|d.total_space()>0).map(|d|{
            let total=d.total_space(); let free=d.available_space(); let pct=if total>0{100.0*(total-free) as f64/total as f64}else{0.0};
            let kind=format!("{:?}",d.kind());
            json!({"name":d.mount_point().to_string_lossy().trim_end_matches(['\\','/']),"label":d.name().to_string_lossy(),"total":total,"free":free,"pct":round(pct,1),"type":kind,"format":d.file_system().to_string_lossy()})
        }).collect();
    }
    pub fn sample(&mut self) -> FeedOutput {
        self.sys.refresh_cpu();
        self.sys.refresh_memory();
        if self.tick.is_multiple_of(7) || self.disk_rows.is_empty() {
            self.disks();
        }
        self.tick += 1;
        let now = Instant::now();
        let dt = now.duration_since(self.last).as_secs_f64().max(0.001);
        self.last = now;
        self.networks.refresh();
        let (rx, tx) = net_totals(&self.networks);
        let rx_rate = if rx >= self.last_rx {
            (rx - self.last_rx) as f64 / dt
        } else {
            0.0
        };
        let tx_rate = if tx >= self.last_tx {
            (tx - self.last_tx) as f64 / dt
        } else {
            0.0
        };
        self.last_rx = rx;
        self.last_tx = tx;
        let cpus = self.sys.cpus();
        let cores: Vec<f64> = cpus
            .iter()
            .map(|c| round(c.cpu_usage() as f64, 1))
            .collect();
        let cpu = round(self.sys.global_cpu_info().cpu_usage() as f64, 1);
        let total = self.sys.total_memory();
        let avail = self.sys.available_memory();
        let used = total.saturating_sub(avail);
        let pct = if total > 0 {
            round(100.0 * used as f64 / total as f64, 1)
        } else {
            0.0
        };
        let name = self
            .sys
            .cpus()
            .first()
            .map(|c| c.brand().trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "CPU".into());
        let (ver, _, build) = os_version();
        let os = format!(
            "{} {ver}.{build}",
            if build >= 22000 {
                "Windows 11"
            } else if ver >= 10 {
                "Windows 10"
            } else {
                "Windows"
            }
        );
        let ifaces: String = self
            .networks
            .list()
            .keys()
            .map(|name| (*name).to_string())
            .collect::<Vec<_>>()
            .join(" / ");
        let payload = json!({"at":Local::now().to_rfc3339(),"sec":self.secs,"host":hostname(),"os":os,"uptime":System::uptime(),
            "cpu":{"pct":cpu,"name":name,"threads":cpus.len(),"cores":cores},
            "mem":{"used":used,"total":total,"pct":pct},
            "net":{"rx":round(rx_rate,0),"tx":round(tx_rate,0),"iface":ifaces,"link":0},
            "disks":self.disk_rows});
        let summary = format!(
            "CPU {cpu:.1}%、内存 {pct:.1}%、{} 个盘",
            self.disk_rows.len()
        );
        FeedOutput {
            payload: payload.to_string(),
            summary,
        }
    }
}
fn round(v: f64, d: u32) -> f64 {
    let n = 10f64.powi(d as i32);
    (v * n).round() / n
}
fn net_totals(n: &Networks) -> (u64, u64) {
    n.list().iter().fold((0, 0), |(r, t), (_, d)| {
        (r + d.total_received(), t + d.total_transmitted())
    })
}

#[cfg(windows)]
fn hostname() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows".into())
}
#[cfg(not(windows))]
fn hostname() -> String {
    "host".into()
}
#[cfg(windows)]
fn os_version() -> (u32, u32, u32) {
    use std::ffi::c_void;
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn RtlGetVersion(info: *mut c_void) -> i32;
    }
    let mut buf = [0u32; 72];
    unsafe {
        RtlGetVersion(buf.as_mut_ptr().cast());
    }
    (buf[1], buf[2], buf[3])
}
#[cfg(not(windows))]
fn os_version() -> (u32, u32, u32) {
    (0, 0, 0)
}

pub struct Processes {
    sys: System,
    first: bool,
    cores: usize,
}
impl Processes {
    pub fn new() -> Self {
        Self {
            sys: System::new(),
            first: true,
            cores: std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1),
        }
    }
    pub fn sample(&mut self) -> FeedOutput {
        if self.first {
            self.sys.refresh_processes();
            std::thread::sleep(Duration::from_millis(220));
            self.first = false;
        }
        self.sys.refresh_processes();
        let total_mem = self.sys.total_memory();
        let mut rows = Vec::with_capacity(self.sys.processes().len());
        for (pid, p) in self.sys.processes() {
            let id = pid.as_u32();
            let cpu = (p.cpu_usage() as f64).clamp(0.0, 100.0);
            let mem = p.memory() as f64 / 1048576.0;
            let mempct = if total_mem > 0 {
                p.memory() as f64 * 100.0 / total_mem as f64
            } else {
                0.0
            };
            let cpu = if cpu < 0.05 { 0.0 } else { cpu };
            let name = p.name().to_string();
            if !name.is_empty() {
                rows.push((cpu,mem,json!({"pid":id,"name":name,"cpu":round(cpu,1),"mem":round(mem,1),"memPct":round(mempct,1)})));
            }
        }
        rows.sort_by(|a, b| b.0.total_cmp(&a.0).then(b.1.total_cmp(&a.1)));
        let used_cpu: f64 = rows.iter().map(|r| r.0).sum();
        let used_mem: f64 = rows.iter().map(|r| r.1).sum::<f64>();
        let procs = rows.len();
        let top: Vec<Value> = rows.into_iter().take(28).map(|r| r.2).collect();
        let first = top
            .first()
            .and_then(|v| v["name"].as_str())
            .unwrap_or("-")
            .to_string();
        let used_cpu = round(used_cpu, 1);
        let used_mem = round(used_mem, 1);
        let payload = json!({"ok":true,"at":Local::now().format("%H:%M:%S").to_string(),"cores":self.cores,"procs":procs,
            "totalMemGB":round(total_mem as f64/1073741824.0,1),"usedCpu":used_cpu,"usedMemMB":used_mem,"rows":top});
        FeedOutput {
            payload: payload.to_string(),
            summary: format!("进程 {procs} · 合计 CPU {used_cpu:.1}% · 首名 {first}"),
        }
    }
}
