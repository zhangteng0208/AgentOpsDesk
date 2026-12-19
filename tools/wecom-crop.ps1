# 按需截一张企业微信会话列表顶部（用于 /api/wecom/test 走通 OCR 链路）
# 输出：一行为 PNG 绝对路径；失败不输出并返回 1
param([string]$Out = '')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CropWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  public struct RECT { public int L, T, R, B; }

  public static IntPtr FindWeCom() {
    IntPtr found = IntPtr.Zero; long best = 0;
    // PS 5.1 的 Add-Type 走 C# 5 编译器，别写 is 模式匹配那套
    System.Diagnostics.Process[] ps = System.Diagnostics.Process.GetProcessesByName("WXWork");
    int[] pids = new int[ps.Length];
    for (int i = 0; i < ps.Length; i++) { pids[i] = ps[i].Id; }
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int pid; GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) < 0) return true;
      if (!IsWindowVisible(h)) return true;
      StringBuilder cn = new StringBuilder(128);
      GetClassName(h, cn, 128);
      if (cn.ToString() != "WeWorkWindow") return true;
      RECT r; GetWindowRect(h, out r);
      long a = (long)(r.R - r.L) * (r.B - r.T);
      if (a > best) { best = a; found = h; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@ -ErrorAction SilentlyContinue

$hwnd = [CropWin]::FindWeCom()
if ($hwnd -eq [IntPtr]::Zero) { exit 1 }
$r = New-Object CropWin+RECT
[void][CropWin]::GetWindowRect($hwnd, [ref]$r)
$w = $r.R - $r.L; $h = $r.B - $r.T
if ($w -lt 400 -or $h -lt 400) { exit 1 }

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
[void][CropWin]::PrintWindow($hwnd, $hdc, 2)
$g.ReleaseHdc($hdc); $g.Dispose()

if (-not $Out) { $Out = Join-Path $env:TEMP 'ao-wecom-alert.png' }
$rect = New-Object System.Drawing.Rectangle(76, 56, [Math]::Min(300, $w - 76), [Math]::Min(340, $h - 56))
$crop = $bmp.Clone($rect, $bmp.PixelFormat)
# 放大 2 倍：企业微信列表字号只有 12-13px，原生尺寸 OCR 掉字严重（实测）
$big = New-Object System.Drawing.Bitmap([int]($crop.Width * 2), [int]($crop.Height * 2))
$bg = [System.Drawing.Graphics]::FromImage($big)
$bg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$bg.DrawImage($crop, 0, 0, $big.Width, $big.Height)
$bg.Dispose()
$big.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$big.Dispose(); $crop.Dispose(); $bmp.Dispose()

[Console]::Out.WriteLine($Out)
exit 0