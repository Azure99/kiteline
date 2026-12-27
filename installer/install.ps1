param(
    [ValidateSet('Connect', 'Upgrade')][string]$Mode,
    [string]$Server,
    [string]$Version,
    [string]$Code
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or
    -not (($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and $PSVersionTable.PSEdition -eq 'Desktop') -or
        ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion -ge [version]'7.4')) -or
    [System.Runtime.InteropServices.RuntimeInformation,mscorlib]::ProcessArchitecture -ne 'X64') { throw 'Windows x64 and Windows PowerShell 5.1 or PowerShell 7.4+ are required' }
if ($PSVersionTable.PSVersion.Major -eq 5) { Add-Type -AssemblyName System.IO.Compression.FileSystem }
$origin = [Uri]$Server
if (-not $origin.IsAbsoluteUri -or $origin.Scheme -notin @('http', 'https') -or
    $origin.UserInfo -or $origin.AbsolutePath -ne '/' -or $origin.Query -or $origin.Fragment) { throw 'An HTTP or HTTPS server origin is required' }
if ($Version -notmatch '^[0-9A-Za-z.+-]+$') { throw 'Invalid release version' }
if ($Mode -eq 'Connect' -and -not $Code) { throw 'Missing binding code; generate a connection command in the web app' }
if ([Console]::IsInputRedirected) { throw 'Run this command in an interactive PowerShell terminal on the target device' }
if ($env:KITELINE_AGENT_HOME -or $env:KITELINE_AGENT_RUN_DIR) { throw 'The connection/upgrade command uses the installation configuration; unset KITELINE_AGENT_HOME and KITELINE_AGENT_RUN_DIR' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$administrator = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Mode -eq 'Connect' -and $administrator) { throw 'Run the connection command in a non-elevated PowerShell window as your project user; only installation requests administrator approval' }
$powershell = Join-Path $PSHOME $(if ($PSVersionTable.PSVersion.Major -eq 5) { 'powershell.exe' } else { 'pwsh.exe' })
$management = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'kiteline-agent'
$public = Join-Path $management 'kiteline-agent.ps1'
$recordFile = Join-Path $management 'installation.json'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('kiteline-agent-download-' + [Guid]::NewGuid().ToString('N'))
$retainTemporary = $false

function Quote-Kiteline([string]$Value) { return "'" + $Value.Replace("'", "''") + "'" }
function Assert-KitelineExit([string]$Operation, [int]$ExitCode, [ref]$RetainTemporary) {
    # Only managed product commands reach this boundary; terminal DWORD results do not.
    if ($ExitCode -eq 125) { $RetainTemporary.Value = $true }
    if ($ExitCode -ne 0) { throw "$Operation failed (exit $ExitCode); no automatic retry was made" }
}
function Invoke-KitelineElevated {
    param(
        [string]$PowerShell,
        [string]$Script,
        [string[]]$Arguments,
        [ref]$RetainTemporary
    )
    # The synchronous managed wait owns the download until the elevated transaction really exits.
    $source = @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class __KITELINE_DOWNLOAD_WAIT__
{
    // Matches the launcher ownership failure defined in installer/launcher.in.cs.
    const int FatalExitCode = 125;
    public static bool RetainInput { get; private set; }

    delegate bool Handler(uint signal);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetConsoleCtrlHandler(Handler handler, bool add);

    public static int Run(string executable, string command)
    {
        RetainInput = false;
        int interrupted = 0;
        Handler handler = signal =>
        {
            if (signal > 1) return false;
            Interlocked.CompareExchange(ref interrupted, signal == 0 ? 130 : 131, 0);
            return true;
        };
        if (!SetConsoleCtrlHandler(handler, true))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        Process child = null;
        Exception failure = null;
        int result = 1;
        try
        {
            var start = new ProcessStartInfo(
                executable,
                "-NoProfile -ExecutionPolicy Bypass -EncodedCommand " + command)
            {
                UseShellExecute = true,
                Verb = "runas"
            };
            child = Process.Start(start);
            RetainInput = true;
            child.WaitForExit();
            result = child.ExitCode;
            RetainInput = result == FatalExitCode;
            if (result != FatalExitCode && interrupted != 0) result = interrupted;
        }
        catch (Exception error)
        {
            failure = error;
        }
        finally
        {
            try
            {
                if (child != null) child.Dispose();
            }
            catch (Exception error)
            {
                failure = failure == null ? error : new AggregateException(failure, error);
            }
            if (!SetConsoleCtrlHandler(handler, false))
            {
                Exception error = new Win32Exception(
                    Marshal.GetLastWin32Error(), "remove download console handler");
                failure = failure == null ? error : new AggregateException(failure, error);
            }
            GC.KeepAlive(handler);
        }
        if (failure != null) throw failure;
        return result;
    }
}
'@
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = $hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($source))
        $typeName = 'KitelineDownload_' + [BitConverter]::ToString($digest).Replace('-', '').Substring(0, 16)
    }
    finally { $hash.Dispose() }
    if (-not ($typeName -as [type])) {
        $definition = $source.Replace('__KITELINE_DOWNLOAD_WAIT__', $typeName)
        if ($PSVersionTable.PSVersion.Major -eq 5) { Add-Type -TypeDefinition $definition -ReferencedAssemblies ([ComponentModel.Win32Exception].Assembly.Location) }
        else { Add-Type -TypeDefinition $definition }
    }
    $quotedScript = Quote-Kiteline $Script
    $quotedArguments = ($Arguments | ForEach-Object { Quote-Kiteline $_ }) -join ' '
    $command = @"
`$ErrorActionPreference = 'Stop'
& $quotedScript $quotedArguments
exit `$LASTEXITCODE
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    try {
        $result = ($typeName -as [type])::Run($PowerShell, $encoded)
        if ($result -ne 0) { throw "Elevated maintenance failed or was cancelled (exit $result); the process has finished" }
    } finally {
        if (($typeName -as [type])::RetainInput) { $RetainTemporary.Value = $true }
    }
}
function Get-KitelineArchive([string]$Temporary, [string]$Server, [string]$Version) {
    $ProgressPreference = 'SilentlyContinue'
    $null = [IO.Directory]::CreateDirectory($Temporary)
    $name = "kiteline-agent-$Version-windows-amd64.zip"
    $archive = Join-Path $Temporary $name
    $url = "$Server/downloads/agent/$Version/$name"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    Invoke-WebRequest -UseBasicParsing -Uri "$url.sha256" -OutFile "$archive.sha256"
    $sum = [IO.File]::ReadAllText("$archive.sha256").Trim()
    if ($sum -cnotmatch ('^([a-f0-9]{64})  ' + [Regex]::Escape($name) + '$')) { throw 'Invalid archive checksum record' }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Matches[1]) { throw 'Archive checksum mismatch' }
    return $archive
}
function Expand-KitelineDownload([string]$Archive, [string]$Temporary, [string]$Version) {
    $name = "kiteline-agent-$Version-windows-amd64"
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        foreach ($entry in $zip.Entries) {
            if (-not $entry.FullName.StartsWith("$name/", [StringComparison]::Ordinal) -or $entry.FullName.Contains('\')) { throw 'Unexpected package ZIP path' }
            foreach ($part in $entry.FullName.TrimEnd('/').Split('/')) {
                if (-not $part -or $part -in @('.', '..') -or $part -match '[. ]$|[<>:"|?*\x00-\x1f]' -or
                    $part -match '^(?i:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)') { throw 'Invalid Windows ZIP path' }
            }
            $kind = ($entry.ExternalAttributes -shr 16) -band 0xf000
            if (($entry.ExternalAttributes -band 0x400) -or $kind -notin @(0, 0x4000, 0x8000)) { throw 'ZIP links are not allowed' }
        }
        [IO.Compression.ZipFileExtensions]::ExtractToDirectory($zip, $Temporary)
    } finally { $zip.Dispose() }
    $package = Join-Path $Temporary $name
    $release = [IO.File]::ReadAllText((Join-Path $package 'release.json')) | ConvertFrom-Json
    if ($release.kind -cne 'agent' -or $release.platform -cne 'windows' -or $release.architecture -cne 'x64' -or $release.version -cne $Version) { throw 'Package release mismatch' }
    return $package
}

try {
    if ($Mode -eq 'Upgrade') {
        if (-not [IO.File]::Exists($recordFile) -or -not [IO.File]::Exists($public)) { throw 'Install and bind the agent before upgrading' }
        $archive = Get-KitelineArchive $temporary $Server $Version
        $package = Expand-KitelineDownload $archive $temporary $Version
        Invoke-KitelineElevated -PowerShell $powershell -Script (Join-Path $package 'bin/kiteline-agent.ps1') `
            -Arguments @('upgrade', '--archive', $archive) -RetainTemporary ([ref]$retainTemporary)
    } else {
        if (-not [IO.File]::Exists($recordFile)) {
            # File.Exists also returns false when another project user owns the installation.
            $program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent'
            if ([IO.Directory]::Exists($program)) {
                Write-Warning "The program directory exists but this account cannot see the installation record. Before approving installation, ask an administrator to check the user field in $recordFile. Run the connection command as that user."
            }
            $null = Get-Command git.exe -CommandType Application
            $archive = Get-KitelineArchive $temporary $Server $Version
            $package = Expand-KitelineDownload $archive $temporary $Version
            $launcher = Join-Path $package 'bin/kiteline-agent.ps1'
            & $powershell -NoProfile -ExecutionPolicy Bypass -File $launcher check
            Assert-KitelineExit 'Package check' $LASTEXITCODE ([ref]$retainTemporary)
            Invoke-KitelineElevated -PowerShell $powershell -Script $launcher `
                -Arguments @('install', '--user', $identity.Name) -RetainTemporary ([ref]$retainTemporary)
        }
        $record = [IO.File]::ReadAllText($recordFile) | ConvertFrom-Json
        if ($record.sid -cne $identity.User.Value) {
            throw "Current installation belongs to $($record.user). Run the connection command as that user."
        }
        $installedVersion = & $powershell -NoProfile -ExecutionPolicy Bypass -File $public --version
        Assert-KitelineExit 'Installed version check' $LASTEXITCODE ([ref]$retainTemporary)
        if ($installedVersion -cne $Version) {
            throw 'A different version is installed. No changes were made. If this device is listed in the web app, copy the command from "Upgrade agent" in its menu. Otherwise, upgrade manually with the full agent package matching the server version.'
        }
        & $powershell -NoProfile -ExecutionPolicy Bypass -File $public check
        Assert-KitelineExit 'Installed check' $LASTEXITCODE ([ref]$retainTemporary)
        $Code | & $powershell -NoProfile -ExecutionPolicy Bypass -File $public bind --server $Server --if-unbound
        Assert-KitelineExit 'Binding' $LASTEXITCODE ([ref]$retainTemporary)
    }
    $commandDirectory = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'kiteline-agent/command'
    if ($env:Path.Split(';') -inotcontains $commandDirectory) { $env:Path += ';' + $commandDirectory }
} finally {
    if ([IO.Directory]::Exists($temporary)) {
        if ($retainTemporary) { [Console]::Error.WriteLine("Download files retained at $temporary; process cleanup could not be confirmed") }
        else { [IO.Directory]::Delete($temporary, $true) }
    }
}
