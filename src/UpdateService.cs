using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace AgentOpsDesk;

/// <summary>一次 GitHub Releases 最新正式版的检查结果。</summary>
public sealed record UpdateInfo(
    bool Available,
    string CurrentVersion,
    string? LatestVersion = null,
    string? Notes = null,
    string? ReleaseUrl = null,
    string? Publisher = null,
    string? AssetName = null,
    string? DownloadUrl = null,
    string? ChecksumUrl = null,
    long AssetSize = 0,
    string? Error = null);

public sealed record DownloadedUpdate(UpdateInfo Release, string PayloadDir, string PackageDir, long PackageBytes);

public sealed class UpdateException : Exception
{
    public UpdateException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>
/// 检查、下载并校验官方 GitHub Release；真正替换文件由独立的小更新器完成。
/// 发布资产固定为 AgentOpsDesk-win-x64.zip 与同名 .sha256，避免选错包。
/// </summary>
public sealed class UpdateService : IDisposable
{
    public const string DefaultRepository = "zhangteng0208/AgentOpsDesk";
    public const string AssetFileName = "AgentOpsDesk-win-x64.zip";
    private const string ChecksumSuffix = ".sha256";
    private const long MaxPackageBytes = 600L * 1024 * 1024;
    private const long MaxExpandedBytes = 1500L * 1024 * 1024;
    private const int MaxExpandedEntries = 20000;
    private readonly HttpClient _http;
    private readonly string _repository;
    private readonly string _updateRoot;
    private readonly string _currentVersion;

    public UpdateService(string repository = DefaultRepository)
    {
        _repository = repository;
        _currentVersion = ReadCurrentVersion();
        _updateRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AgentOpsDesk", "updates");
        _http = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("AgentOpsDesk/" + _currentVersion);
        _http.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
        _http.DefaultRequestHeaders.TryAddWithoutValidation("X-GitHub-Api-Version", "2022-11-28");
    }

    public string CurrentVersion => _currentVersion;
    public string UpdateRoot => _updateRoot;

    private static string ReadCurrentVersion()
    {
        var asm = Assembly.GetExecutingAssembly();
        var informational = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(informational))
        {
            var clean = informational.Split('+')[0];
            if (TryParseVersion(clean, out _, out _)) return clean.TrimStart('v', 'V');
        }
        var v = asm.GetName().Version ?? new Version(1, 0, 0);
        return $"{Math.Max(0, v.Major)}.{Math.Max(0, v.Minor)}.{Math.Max(0, v.Build)}";
    }

    public static bool TryParseVersion(string? text, out Version version, out string normalized)
    {
        version = new Version(0, 0, 0);
        normalized = "";
        if (string.IsNullOrWhiteSpace(text)) return false;
        var value = text.Trim().TrimStart('v', 'V');
        var end = value.IndexOfAny(['-', '+']);
        if (end >= 0) value = value[..end];
        var parts = value.Split('.');
        if (parts.Length is < 2 or > 4) return false;
        var nums = new int[4];
        for (var i = 0; i < parts.Length; i++)
            if (!int.TryParse(parts[i], out nums[i]) || nums[i] < 0) return false;
        version = new Version(nums[0], nums[1], nums[2], nums[3]);
        normalized = $"{version.Major}.{version.Minor}.{version.Build}";
        return true;
    }

    public async Task<UpdateInfo> CheckAsync(CancellationToken cancellationToken = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        try
        {
            var uri = $"https://api.github.com/repos/{_repository}/releases/latest";
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
                return new UpdateInfo(false, _currentVersion, Error: FriendlyStatus(response.StatusCode));
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: timeout.Token).ConfigureAwait(false);
            var root = doc.RootElement;
            if (root.TryGetProperty("draft", out var draft) && draft.ValueKind == JsonValueKind.True)
                return new UpdateInfo(false, _currentVersion, Error: "GitHub 返回了草稿版本，请稍后重试");
            if (root.TryGetProperty("prerelease", out var pre) && pre.ValueKind == JsonValueKind.True)
                return new UpdateInfo(false, _currentVersion, Error: "GitHub 最新版本仍是预发行版，正式版尚未发布完成");
            var tag = GetString(root, "tag_name");
            if (!TryParseVersion(tag, out var latest, out var latestNormalized))
                return new UpdateInfo(false, _currentVersion, Error: "远端版本号格式不正确：" + (tag ?? "(空)"));
            var notes = GetString(root, "body") ?? "";
            var html = GetString(root, "html_url") ?? $"https://github.com/{_repository}/releases";
            var publisher = GetString(root, "author", "login");
            string? assetUrl = null, sumUrl = null, assetName = null;
            long size = 0;
            if (root.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array)
            {
                foreach (var asset in assets.EnumerateArray())
                {
                    var name = GetString(asset, "name");
                    var url = GetString(asset, "browser_download_url");
                    if (name == AssetFileName)
                    {
                        assetName = name;
                        assetUrl = url;
                        if (asset.TryGetProperty("size", out var s) && s.TryGetInt64(out var n)) size = n;
                    }
                    else if (name == AssetFileName + ChecksumSuffix) sumUrl = url;
                }
            }
            if (!TryParseVersion(_currentVersion, out var current, out _))
                return new UpdateInfo(false, _currentVersion, latestNormalized, notes, html, publisher, Error: "当前程序版本号格式不正确");
            if (assetUrl is null || sumUrl is null)
                return new UpdateInfo(false, _currentVersion, latestNormalized, notes, html, publisher,
                    Error: $"最新版本 v{latestNormalized} 尚未附齐安装包或校验文件，请稍后再试");
            if (size > MaxPackageBytes)
                return new UpdateInfo(false, _currentVersion, latestNormalized, notes, html, publisher,
                    Error: "远端安装包超过大小上限");
            var available = latest > current;
            return new UpdateInfo(available, _currentVersion, latestNormalized, notes, html, publisher,
                assetName, assetUrl, sumUrl, size);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new UpdateInfo(false, _currentVersion, Error: "连接 GitHub 超时，请检查网络或代理后重试");
        }
        catch (OperationCanceledException)
        {
            return new UpdateInfo(false, _currentVersion, Error: "已取消检查更新");
        }
        catch (HttpRequestException e)
        {
            return new UpdateInfo(false, _currentVersion, Error: "网络连接失败：" + e.Message);
        }
        catch (JsonException)
        {
            return new UpdateInfo(false, _currentVersion, Error: "GitHub 返回的数据格式异常");
        }
    }

    private static string FriendlyStatus(HttpStatusCode status) => status switch
    {
        HttpStatusCode.NotFound => "GitHub 上还没有已发布的正式版本",
        HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests => "GitHub API 暂时限流，请稍后再试",
        HttpStatusCode.ServiceUnavailable => "GitHub 服务暂时不可用，请稍后再试",
        _ => $"GitHub 返回错误 HTTP {(int)status}",
    };

    private static string? GetString(JsonElement element, string name)
        => element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static string? GetString(JsonElement element, string parent, string child)
        => element.TryGetProperty(parent, out var p) && p.ValueKind == JsonValueKind.Object ? GetString(p, child) : null;

    /// <summary>下载到独立版本目录，先验证 SHA-256 再安全解压。可在后台线程调用。</summary>
    public async Task<DownloadedUpdate> DownloadAsync(UpdateInfo release, IProgress<int>? progress = null,
        CancellationToken cancellationToken = default)
    {
        if (!release.Available || string.IsNullOrWhiteSpace(release.DownloadUrl) || string.IsNullOrWhiteSpace(release.ChecksumUrl) ||
            string.IsNullOrWhiteSpace(release.LatestVersion))
            throw new UpdateException("当前没有可下载的更新");
        if (!TryParseVersion(release.LatestVersion, out _, out var version)) throw new UpdateException("版本号格式不正确");
        var packageDir = Path.Combine(_updateRoot, version);
        var payloadDir = Path.Combine(packageDir, "payload");
        var zipPath = Path.Combine(packageDir, AssetFileName);
        var partPath = zipPath + ".part";
        var sumPath = Path.Combine(packageDir, AssetFileName + ChecksumSuffix);
        Directory.CreateDirectory(packageDir);
        try
        {
            string expectedHash;
            if (File.Exists(zipPath) && File.Exists(sumPath) &&
                IsValidPackage(zipPath, sumPath, out expectedHash))
            {
                progress?.Report(100);
            }
            else
            {
                progress?.Report(1);
                expectedHash = await DownloadChecksumAsync(release.ChecksumUrl, cancellationToken).ConfigureAwait(false);
                File.WriteAllText(sumPath, expectedHash, Encoding.ASCII);
                using (var response = await _http.GetAsync(release.DownloadUrl, HttpCompletionOption.ResponseHeadersRead,
                                 cancellationToken).ConfigureAwait(false))
                {
                    if (!response.IsSuccessStatusCode) throw new UpdateException(FriendlyStatus(response.StatusCode));
                    var total = response.Content.Headers.ContentLength ?? release.AssetSize;
                    if (total > MaxPackageBytes) throw new UpdateException("安装包超过大小上限（600 MB）");
                    await using var input = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
                    await using var output = new FileStream(partPath, FileMode.Create, FileAccess.Write, FileShare.None,
                        128 * 1024, useAsync: true);
                    using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                    var buffer = new byte[128 * 1024];
                    long written = 0;
                    int read;
                    while ((read = await input.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) > 0)
                    {
                        written += read;
                        if (written > MaxPackageBytes) throw new UpdateException("安装包超过大小上限（600 MB）");
                        hasher.AppendData(buffer, 0, read);
                        await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
                        if (total > 0) progress?.Report((int)Math.Clamp(written * 94 / total, 2, 94));
                    }
                    await output.FlushAsync(cancellationToken).ConfigureAwait(false);
                    output.Close();
                    var actual = Convert.ToHexString(hasher.GetHashAndReset());
                    if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(actual), Encoding.ASCII.GetBytes(expectedHash)))
                        throw new UpdateException("安装包 SHA-256 校验失败，已丢弃下载的文件");
                    if (written < 1024) throw new UpdateException("下载的安装包不完整");
                    File.Move(partPath, zipPath, true);
                }
            }
            progress?.Report(95);
            ExtractVerifiedPayload(zipPath, payloadDir);
            // 解压后再次确认关键文件，并核对解压前后哈希对应的压缩包未被改动。
            if (!IsValidPackage(zipPath, sumPath, out _))
                throw new UpdateException("安装包校验状态发生变化");
            RequireRuntimeFiles(payloadDir);
            progress?.Report(100);
            var bytes = new FileInfo(zipPath).Length;
            return new DownloadedUpdate(release, payloadDir, packageDir, bytes);
        }
        catch (OperationCanceledException)
        {
            TryDelete(partPath);
            throw;
        }
        catch (UpdateException)
        {
            TryDelete(partPath);
            throw;
        }
        catch (Exception e) when (e is HttpRequestException or IOException or InvalidDataException or UnauthorizedAccessException)
        {
            TryDelete(partPath);
            throw new UpdateException("下载或准备更新失败：" + e.Message, e);
        }
    }

    private async Task<string> DownloadChecksumAsync(string url, CancellationToken ct)
    {
        using var response = await _http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) throw new UpdateException("校验文件下载失败：" + FriendlyStatus(response.StatusCode));
        if (response.Content.Headers.ContentLength is > 4096) throw new UpdateException("校验文件内容异常");
        var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        var token = text.Trim().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
        if (token.Length != 64 || !token.All(Uri.IsHexDigit)) throw new UpdateException("校验文件不是有效的 SHA-256");
        return token.ToUpperInvariant();
    }

    private static bool IsValidPackage(string zipPath, string sumPath, out string expected)
    {
        expected = "";
        try
        {
            if (!File.Exists(zipPath) || !File.Exists(sumPath) || new FileInfo(zipPath).Length > MaxPackageBytes) return false;
            var text = File.ReadAllText(sumPath).Trim();
            if (text.Length != 64 || !text.All(Uri.IsHexDigit)) return false;
            expected = text.ToUpperInvariant();
            using var stream = new FileStream(zipPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            var actual = Convert.ToHexString(SHA256.HashData(stream));
            return CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(actual), Encoding.ASCII.GetBytes(expected));
        }
        catch { return false; }
    }

    private static void ExtractVerifiedPayload(string zipPath, string payloadDir)
    {
        // 只清理我们自己的版本目录下的 payload。
        if (Directory.Exists(payloadDir)) Directory.Delete(payloadDir, true);
        Directory.CreateDirectory(payloadDir);
        var rootPrefix = Path.GetFullPath(payloadDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        long expanded = 0;
        int entries = 0;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            using var archive = ZipFile.OpenRead(zipPath);
            foreach (var entry in archive.Entries)
            {
                if (++entries > MaxExpandedEntries) throw new UpdateException("安装包内文件数量异常");
                expanded += entry.Length;
                if (expanded > MaxExpandedBytes) throw new UpdateException("安装包解压后超过大小上限（1.5 GB）");
                var name = entry.FullName.Replace('\\', '/');
                if (string.IsNullOrWhiteSpace(name) || name.StartsWith('/') || name.Contains('\0') || name.Contains(':'))
                    throw new UpdateException("安装包内存在非法路径");
                var isDirectory = name.EndsWith('/');
                var parts = name.TrimEnd('/').Split('/');
                if (parts.Any(p => p.Length == 0 || p == "." || p == ".."))
                    throw new UpdateException("安装包内存在越界路径");
                var destination = Path.GetFullPath(Path.Combine([payloadDir, .. parts]));
                if (!destination.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                    throw new UpdateException("安装包内存在越界路径");
                if (isDirectory)
                {
                    Directory.CreateDirectory(destination);
                    continue;
                }
                var parent = Path.GetDirectoryName(destination);
                if (!string.IsNullOrEmpty(parent))
                {
                    Directory.CreateDirectory(parent);
                    // 解压目录也必须位于受控的 payload 内。
                    if (!(parent + Path.DirectorySeparatorChar).StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                        throw new UpdateException("安装包内存在越界路径");
                }
                if (!seen.Add(destination)) throw new UpdateException("安装包内存在重复文件");
                using var input = entry.Open();
                using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                var buffer = new byte[128 * 1024];
                long entryTotal = 0;
                int read;
                while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    entryTotal += read;
                    if (entryTotal > entry.Length)
                        throw new UpdateException("安装包解压大小与目录不一致");
                    output.Write(buffer, 0, read);
                }
            }
        }
        catch (UpdateException)
        {
            TryDelete(payloadDir);
            throw;
        }
        catch (InvalidDataException e)
        {
            TryDelete(payloadDir);
            throw new UpdateException("安装包已损坏或不是有效的 ZIP", e);
        }
    }

    private static void RequireRuntimeFiles(string payloadDir)
    {
        // v1.1.10 起运行时已迁移到 Rust：正式包不再携带 app\dsh-bridge.mjs 和 node\node.exe，
        // 桌面宿主、HTTP 桥、采集与更新器都是原生二进制。这里只校验两代发布包都必然存在的文件，
        // 否则旧版（.NET 宿主）升级到 Rust 版时会在解压后误判安装包不完整。
        var required = new[]
        {
            "AgentOpsDesk.exe", "AgentOpsDesk.Updater.exe", "app\\index.html", "skin\\sys-panel.js"
        };
        foreach (var rel in required)
            if (!File.Exists(Path.Combine(payloadDir, rel)))
                throw new UpdateException("安装包缺少运行文件：" + rel);
    }

    private static void TryDelete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
        try { if (Directory.Exists(path)) Directory.Delete(path, true); } catch { }
    }

    /// <summary>把更新器复制到临时目录后启动；主程序随后正常关闭以释放托盘和 WebView。</summary>
    public Process StartUpdater(DownloadedUpdate update, int currentPid, string appDirectory, string restartExe,
        string logPath, string? backupRoot = null)
    {
        var sourceHelper = Path.Combine(update.PayloadDir, "AgentOpsDesk.Updater.exe");
        if (!File.Exists(sourceHelper) || !File.Exists(restartExe)) throw new UpdateException("更新器或主程序文件缺失");
        var tempDir = Path.Combine(Path.GetTempPath(), "AgentOpsDeskUpdater", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var helper = Path.Combine(tempDir, "AgentOpsDesk.Updater.exe");
        File.Copy(sourceHelper, helper, true);
        var psi = new ProcessStartInfo(helper)
        {
            WorkingDirectory = tempDir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        void Arg(string name, string value) { psi.ArgumentList.Add(name); psi.ArgumentList.Add(value); }
        Arg("--pid", currentPid.ToString());
        Arg("--source", update.PayloadDir);
        Arg("--target", appDirectory);
        Arg("--restart", restartExe);
        Arg("--log", logPath);
        Arg("--version", update.Release.LatestVersion ?? "unknown");
        Arg("--cleanup", update.PackageDir);
        if (!string.IsNullOrWhiteSpace(backupRoot)) Arg("--backup", backupRoot);
        var process = Process.Start(psi);
        if (process is null) throw new UpdateException("无法启动更新器");
        return process;
    }

    public void Dispose() => _http.Dispose();
}
