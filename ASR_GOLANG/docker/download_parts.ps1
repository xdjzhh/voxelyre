# Parameterized single-process segmented download (inline C# via Add-Type).
# Usage: powershell -File download_parts.ps1 -Url <url> -Total <bytes> -OutName <file> [-Parts N]
param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][long]$Total,
    [Parameter(Mandatory = $true)][string]$OutName,
    [int]$Parts = 12
)
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::DefaultConnectionLimit = 64

$src = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Threading.Tasks;

public static class PartDownloader {
    public static string Run(string url, string dir, int parts, long total, string outName) {
        long seg = (total + parts - 1) / parts;
        var tasks = new List<Task<bool>>();
        for (int i = 0; i < parts; i++) {
            int idx = i;
            long start = idx * seg;
            long end = Math.Min((idx + 1) * seg - 1, total - 1);
            string outPath = Path.Combine(dir, "part_" + idx + ".bin");
            tasks.Add(Task.Run(() => DownloadPart(url, start, end, outPath)));
        }
        try { Task.WaitAll(tasks.ToArray()); }
        catch (AggregateException) { }

        var errors = new List<string>();
        for (int i = 0; i < parts; i++) {
            string p = Path.Combine(dir, "part_" + i + ".bin");
            long expected = Math.Min((i + 1) * seg - 1, total - 1) - i * seg + 1;
            if (!File.Exists(p) || new FileInfo(p).Length != expected) {
                errors.Add("part_" + i + " incomplete");
            }
        }
        if (errors.Count > 0) return "SEGMENT_FAILED: " + string.Join(", ", errors.ToArray());

        string final = Path.Combine(dir, outName);
        using (var fs = File.Create(final)) {
            for (int i = 0; i < parts; i++) {
                byte[] b = File.ReadAllBytes(Path.Combine(dir, "part_" + i + ".bin"));
                fs.Write(b, 0, b.Length);
            }
        }
        for (int i = 0; i < parts; i++) File.Delete(Path.Combine(dir, "part_" + i + ".bin"));
        return "DONE size=" + new FileInfo(final).Length + " expected=" + total;
    }

    static bool DownloadPart(string url, long start, long end, string outPath) {
        long expected = end - start + 1;
        for (int attempt = 0; attempt < 10; attempt++) {
            try {
                long have = File.Exists(outPath) ? new FileInfo(outPath).Length : 0;
                if (have >= expected) return true;
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.AllowAutoRedirect = true;
                req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
                req.AddRange(start + have, end);
                req.Timeout = 30000;
                req.ReadWriteTimeout = 60000;
                using (var resp = req.GetResponse()) {
                    if ((int)((HttpWebResponse)resp).StatusCode != 206) {
                        throw new Exception("HTTP " + (int)((HttpWebResponse)resp).StatusCode + " (range ignored)");
                    }
                    using (var s = resp.GetResponseStream())
                    using (var fs = new FileStream(outPath, FileMode.Append, FileAccess.Write)) {
                        var buf = new byte[262144];
                        int n;
                        while ((n = s.Read(buf, 0, buf.Length)) > 0) fs.Write(buf, 0, n);
                    }
                }
                if (new FileInfo(outPath).Length == expected) return true;
            } catch (Exception) {
                System.Threading.Thread.Sleep(2000 * (attempt + 1));
            }
        }
        return File.Exists(outPath) && new FileInfo(outPath).Length == expected;
    }
}
"@

Add-Type -TypeDefinition $src -Language CSharp
Write-Host ("START {0} parts={1} total={2}" -f $Url, $Parts, $Total)
$result = [PartDownloader]::Run($Url, $dir, $Parts, $Total, $OutName)
Write-Host $result
