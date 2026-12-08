param([int] $ControlPid)
$ErrorActionPreference = 'Stop'
try {
  $control = [Diagnostics.Process]::GetProcessById($ControlPid)
  try {
    if (!$control.HasExited) { $control.StartTime.ToFileTimeUtc().ToString() }
  } finally { $control.Dispose() }
} catch [ArgumentException] { exit 0 }
