# 单张图片 OCR（Windows 自带引擎，离线、不联网）
# 用法：powershell -NoProfile -File wecom-ocr.ps1 -Path <png>
# 输出：纯文本，一行一条；失败时不输出任何内容并返回 1
#
# 为什么用 Windows.Media.Ocr：本机已装 zh-Hans-CN 识别器（实测 205ms/帧），
# 不依赖任何外部服务。窄屏小字号准确率一般，所以调用方只当"大意"用，不要当原文存档。
param([Parameter(Mandatory = $true)][string]$Path)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

if (-not (Test-Path $Path)) { exit 1 }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Await($op, $type) {
    $m = $asTask.MakeGenericMethod($type)
    $t = $m.Invoke($null, @($op))
    if (-not $t.Wait(15000)) { throw 'OCR 超时' }
    return $t.Result
  }

  $engine = $null
  foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'zh-CN')) {
    try {
      $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language($tag)))
      if ($e) { $engine = $e; break }
    } catch { }
  }
  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $engine) { exit 1 }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path $Path).Path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
  $stream.Dispose()

  # 中文识别结果会在每个字之间插空格，先把 CJK 之间的空白去掉再输出
  $out = New-Object System.Collections.ArrayList
  foreach ($line in $res.Lines) {
    $t = $line.Text
    $t = $t -replace '(?<=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])', ''
    $t = $t.Trim()
    if ($t.Length -lt 2) { continue }
    # 丢掉纯时间/纯数字/纯符号行（会话列表里每条消息都带时间戳，OCR 出来只会添乱）
    if ($t -match '^[\d\s:：.\-—/月日年]+$') { continue }
    if ($t -notmatch '[\u4e00-\u9fff\w]') { continue }
    if ($t.Length -lt 4 -and $t -match '\d') { continue }
    [void]$out.Add($t)
  }
  # 「名字：内容」这种行信息量最大，排前面；其余按原顺序补足，最多 4 行
  $withColon = @($out | Where-Object { $_ -match '[:：]' })
  $others = @($out | Where-Object { $_ -notmatch '[:：]' })
  $final = @(@($withColon) + @($others) | Select-Object -First 4)
  foreach ($x in $final) { [Console]::Out.WriteLine($x) }
  exit 0
} catch {
  exit 1
}