# 企业微信来消息检测器 V2 —— 常驻进程，只读，不注入、不 hook 目标进程
#
# V1 的错误：假设企业微信会在任务栏按钮上画未读红点。实测没有——这个版本/设置下
#   任务栏按钮像素恒定（红色 14 px 始终不变），所以真实来消息时它一声不响。
#
# V2 改为读企业微信窗口自己的画面（PrintWindow，被遮挡也能抓）：
#   信号 1 pills —— 未读徽标像素数。实测徽标是 16x16 的红色圆角块：
#                   侧栏在 x≈29，会话行在 x≈106，填充率 60-75%。
#                   新会话来了会多一个徽标 → 像素数跳增。
#   信号 2 list  —— 会话列表区域（x 88..340）的 4px 采样网格差异率。
#                   同一会话连发第二条时徽标大小不变，但预览文字会变 → 这个信号兜住。
#   信号 3 popup —— 该进程新增可见顶层窗口（它自己的通知小窗）。
#   信号 4 title —— 主窗口标题变化（兜底）。
#
# 降噪：
#   - 你正在看企业微信时（窗口在前台，或鼠标在窗口里）不打扰你，只更新基线。
#   - 像素类信号要求连续 2 次采样成立才认。
#   - 全局 8 秒去抖。
#   - 窗口最小化/隐藏时不采画面（PrintWindow 会拿到空图），只留 popup/title。
#
# 性能：逐像素比较在 PowerShell 里要 2-3 秒一轮，全部挪进 C#，一轮 ~10-30ms。
#
# 输出（stdout 每行一个 JSON）：
#   {"t":"state","pills":2474,"rail":336,"rows":2138,"diff":0,"popups":3,"focused":false,"iconic":false,"title":"企业微信"}
#   {"t":"alert","src":"pills","pills":2654,"diff":0.07,"at":"..."}
#   {"t":"hello","ver":2}
#
# 参数：-IntervalMs 采样间隔(默认400) -SampleMs 画面采样间隔(默认1000) -DebounceSec 去抖(默认8) -SelfTest

param(
  [int]$IntervalMs = 400,
  [int]$SampleMs = 1000,
  [int]$DebounceSec = 8,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class WecomWatch {
  // ---------- Win32 ----------
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  struct RECT { public int L, T, R, B; }
  struct POINT { public int X, Y; }

  // ---------- 采样区常量（实测：侧栏徽标 x≈29，会话行徽标 x≈106，16x16）----------
  const int RAIL_X0 = 0, RAIL_X1 = 76;      // 左侧图标栏
  const int ROW_X0 = 88, ROW_X1 = 170;      // 会话行的名字区（徽标贴在名字右边）
  const int LIST_X0 = 88, LIST_X1 = 250;    // 会话列表正文（不含时间戳列，避免「刚刚→1分钟前」噪声）
  const int TOP_Y = 40;                     // 搜索框以下才算
  const int GRID_STEP = 4;                  // 网格采样步长

  static IntPtr _hwnd = IntPtr.Zero;
  static int _pid = 0;

  static bool IsRed(Color c) {
    return c.R > 150 && (c.R - c.G) > 70 && (c.R - c.B) > 60;
  }

  // 找企业微信主窗口：进程名 WXWork，类名 WeWorkWindow，取面积最大
  static bool Locate() {
    Process[] ps = Process.GetProcessesByName("WXWork");
    if (ps.Length == 0) { _pid = 0; _hwnd = IntPtr.Zero; return false; }
    int best = 0; long bestArea = 0; IntPtr bestH = IntPtr.Zero;
    foreach (Process p in ps) {
      int pid = p.Id;
      EnumWindows(delegate(IntPtr h, IntPtr l) {
        int wpid; GetWindowThreadProcessId(h, out wpid);
        if (wpid != pid) return true;
        if (!IsWindowVisible(h)) return true;
        StringBuilder cn = new StringBuilder(128);
        GetClassName(h, cn, 128);
        if (cn.ToString() != "WeWorkWindow") return true;
        RECT r; GetWindowRect(h, out r);
        long a = (long)(r.R - r.L) * (r.B - r.T);
        if (a > bestArea) { bestArea = a; bestH = h; best = pid; }
        return true;
      }, IntPtr.Zero);
    }
    if (bestH == IntPtr.Zero) { _pid = 0; _hwnd = IntPtr.Zero; return false; }
    _pid = best; _hwnd = bestH;
    return true;
  }

  // 该进程的可见顶层窗口：总数、上一帧没有的新窗口数（弹窗）、最大有标题窗口的标题
  // 为什么数「新句柄」而不是「数量变多」：这个进程常驻 3 个左右的隐藏宿主窗口，
  // 数量会自己抖动（实测 3 → 1 无缘无故变过），拿数量当信号必误报；
  // 新句柄出现才是"它弹了个东西"。
  static HashSet<IntPtr> _prevWin = new HashSet<IntPtr>();
  static int CountPopups(out string title, out int fresh) {
    string t = ""; long aT = 0; int n = 0; int nf = 0;
    int pid = _pid;
    HashSet<IntPtr> now = new HashSet<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int wpid; GetWindowThreadProcessId(h, out wpid);
      if (wpid != pid) return true;
      if (!IsWindowVisible(h)) return true;
      RECT r; GetWindowRect(h, out r);
      int w = r.R - r.L, hh = r.B - r.T;
      if (w < 20 || hh < 20) return true;
      n++;
      now.Add(h);
      // 排除主窗口自己，只把"新冒出来的小窗"算弹窗
      if (h != _hwnd && !_prevWin.Contains(h) && (long)w * hh < 600L * 500L) nf++;
      long a = (long)w * hh;
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string s = sb.ToString();
      if (s.Length > 0 && a > aT) { aT = a; t = s; }
      return true;
    }, IntPtr.Zero);
    _prevWin = now;
    title = t;
    fresh = nf;
    return n;
  }

  static string J(string k, object v) {
    string s;
    if (v is bool) s = ((bool)v) ? "true" : "false";
    else if (v is double) s = ((double)v).ToString("0.####", System.Globalization.CultureInfo.InvariantCulture);
    else if (v is int) s = ((int)v).ToString(System.Globalization.CultureInfo.InvariantCulture);
    else if (v == null) s = "null";
    else s = "\"" + v.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    return "\"" + k + "\":" + s;
  }

  static void Emit(string body) {
    Console.Out.WriteLine("{" + body + "}");
    Console.Out.Flush();
  }

  public static void Run(int intervalMs, int sampleMs, int debounceSec, bool selfTest) {
    Emit(J("t", "hello") + "," + J("ver", 2) + "," + J("intervalMs", intervalMs) + "," + J("sampleMs", sampleMs));

    Bitmap cur = null;
    int[] prevGrid = null;
    int prevPills = -1, prevPopups = -1;
    string prevTitle = "";
    int pillsStreak = 0, diffStreak = 0;
    DateTime lastAlert = DateTime.MinValue;
    DateTime nextSample = DateTime.MinValue;
    DateTime selfTestAt = selfTest ? DateTime.Now.AddSeconds(3) : DateTime.MaxValue;
    // 鼠标「刚动过」才算在操作企业微信：光把鼠标停在那儿不该让我们闭嘴
    DateTime lastCursorMove = DateTime.MinValue;
    int lastCX = -99999, lastCY = -99999;

    while (true) {
      try {
        if (_hwnd == IntPtr.Zero || !IsWindowVisible(_hwnd)) {
          if (!Locate()) {
            Emit(J("t", "state") + "," + J("pid", 0) + "," + J("watched", false) + "," + J("note", "企业微信未运行"));
            System.Threading.Thread.Sleep(intervalMs);
            continue;
          }
        }

        string title; int popups, freshPopups; popups = CountPopups(out title, out freshPopups);
        bool iconic = IsIconic(_hwnd);
        RECT wr; GetWindowRect(_hwnd, out wr);
        POINT cp; GetCursorPos(out cp);
        bool cursorInside = cp.X >= wr.L && cp.X <= wr.R && cp.Y >= wr.T && cp.Y <= wr.B;
        if (cp.X != lastCX || cp.Y != lastCY) { lastCX = cp.X; lastCY = cp.Y; lastCursorMove = DateTime.Now; }
        bool cursorActive = cursorInside && (DateTime.Now - lastCursorMove).TotalSeconds < 3;
        bool focused = GetForegroundWindow() == _hwnd;
        bool busy = focused || cursorActive;

        int pills = -1, rail = -1, rows = -1;
        double diff = 0;
        bool sampled = false;

        if (!iconic && DateTime.Now >= nextSample) {
          nextSample = DateTime.Now.AddMilliseconds(sampleMs);
          int w = wr.R - wr.L, h = wr.B - wr.T;
          if (w > 200 && h > 200) {
            if (cur == null || cur.Width != w || cur.Height != h) {
              if (cur != null) cur.Dispose();
              cur = new Bitmap(w, h);
            }
            using (Graphics g = Graphics.FromImage(cur)) {
              IntPtr hdc = g.GetHdc();
              PrintWindow(_hwnd, hdc, 2);
              g.ReleaseHdc(hdc);
            }
            int railN = 0, rowN = 0;
            for (int y = TOP_Y; y < h; y++) {
              for (int x = RAIL_X0; x < RAIL_X1 && x < w; x++) {
                if (IsRed(cur.GetPixel(x, y))) railN++;
              }
              for (int x = ROW_X0; x < ROW_X1 && x < w; x++) {
                if (IsRed(cur.GetPixel(x, y))) rowN++;
              }
            }
            rail = railN; rows = rowN; pills = railN + rowN;

            int x1 = Math.Min(LIST_X1, w);
            // 向上取整：250-88=162 除不尽 4（=40.5），按 40 建数组但循环会走 41 列 → 越界
            int gw = Math.Max(1, (x1 - LIST_X0 + GRID_STEP - 1) / GRID_STEP);
            int gh = Math.Max(1, (h - TOP_Y + GRID_STEP - 1) / GRID_STEP);
            int[] grid = new int[gw * gh];
            int gi = 0;
            for (int y = TOP_Y; y < h; y += GRID_STEP) {
              for (int x = LIST_X0; x < x1; x += GRID_STEP) {
                if (gi >= grid.Length) break;          // 双保险：宁可少一格也不抛异常
                Color c = cur.GetPixel(x, y);
                grid[gi++] = c.R + c.G + c.B;
              }
            }
            if (gi != grid.Length) {
              int[] trimmed = new int[gi];
              Array.Copy(grid, trimmed, gi);
              grid = trimmed;
            }
            if (prevGrid != null && prevGrid.Length == grid.Length) {
              int changed = 0;
              for (int i = 0; i < grid.Length; i++) {
                if (Math.Abs(grid[i] - prevGrid[i]) > 36) changed++;
              }
              diff = (double)changed / grid.Length;
            }
            prevGrid = grid;
            sampled = true;
          }
        }

        DateTime now = DateTime.Now;
        bool due = (now - lastAlert).TotalSeconds >= debounceSec;
        string src = "";
        // 徽标明显变少 = 你正在读消息（红点消失也会改像素）。这种变化绝不能当成新消息，
        // 否则每次读完一条都会再响一遍——实测踩过：1792 → 1609 就误报了一次。
        bool reading = prevPills >= 0 && pills >= 0 && pills <= prevPills - 100;

        if (sampled && !busy) {
          if (prevPills >= 0 && pills - prevPills >= 100) pillsStreak++; else pillsStreak = 0;
          if (diff >= 0.004) diffStreak = 1; else diffStreak = 0;   // 帧间差分只在那一帧出现，不能要求连续 2 帧
          if (due && pillsStreak >= 2) src = "pills";
          else if (due && diffStreak >= 1 && !reading) src = "list";
        } else {
          pillsStreak = 0; diffStreak = 0;
        }
        if (src == "" && due && freshPopups > 0) src = "popup";
        if (src == "" && due && prevTitle != "" && title != "" && title != prevTitle) src = "title";
        if (src == "" && now >= selfTestAt) { src = "selftest"; selfTestAt = DateTime.MaxValue; }

        if (src != "") {
          lastAlert = now;
          // 告警时把会话列表顶部几行裁下来存盘，交给桥去做 OCR（C# 里调不到 WinRT OCR，
          // 但存图贼快；桥那边起一个独立的 OCR 进程，几百毫秒，不卡采样循环）
          string cropPath = "";
          try {
            if (cur != null && cur.Width > 400 && cur.Height > 400) {
              int cw = Math.Min(300, cur.Width - 76);
              int chh = Math.Min(340, cur.Height - 56);
              using (Bitmap c2 = cur.Clone(new Rectangle(76, 56, cw, chh), cur.PixelFormat)) {
                cropPath = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "ao-wecom-alert.png");
                c2.Save(cropPath, ImageFormat.Png);
              }
            }
          } catch { cropPath = ""; }
          Emit(J("t", "alert") + "," + J("src", src) + "," + J("pills", pills) + "," + J("prevPills", prevPills) +
               "," + J("diff", diff) + "," + J("popups", popups) + "," + J("busy", busy) +
               "," + J("crop", cropPath) + "," + J("at", now.ToString("o")));
        } else {
          // 没有告警时，只要有明显变化也记一条观察：将来出问题能看出「到底什么在动」
          if (sampled && (diff >= 0.002 || (prevPills >= 0 && Math.Abs(pills - prevPills) >= 30))) {
            Emit(J("t", "obs") + "," + J("pills", pills) + "," + J("prevPills", prevPills) +
                 "," + J("diff", diff) + "," + J("busy", busy) + "," + J("focused", focused) +
                 "," + J("reading", reading) + "," + J("at", now.ToString("o")));
          }
          Emit(J("t", "state") + "," + J("pid", _pid) + "," + J("watched", true) +
               "," + J("pills", (pills >= 0 ? pills : prevPills)) +
               "," + J("rail", rail) + "," + J("rows", rows) +
               "," + J("diff", diff) + "," + J("popups", popups) + "," + J("fresh", freshPopups) + "," + J("title", title) +
               "," + J("focused", focused) + "," + J("iconic", iconic) + "," + J("busy", busy));
        }

        if (pills >= 0) prevPills = pills;
        prevPopups = popups;
        if (title != "") prevTitle = title;
      } catch (Exception ex) {
        Emit(J("t", "warn") + "," + J("msg", ex.Message));
      }
      System.Threading.Thread.Sleep(intervalMs);
    }
  }
}
'@

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -TypeDefinition $cs -Language CSharp -ReferencedAssemblies System.Drawing -ErrorAction Stop
} catch {
  [Console]::Out.WriteLine('{"t":"fatal","msg":"编译失败"}')
  [Console]::Out.WriteLine('{"t":"warn","msg":"' + (($_.Exception.Message -replace '\\', '/' -replace '"', '') -replace "`r?`n", ' ') + '"}')
  exit 1
}

[WecomWatch]::Run($IntervalMs, $SampleMs, $DebounceSec, [bool]$SelfTest)