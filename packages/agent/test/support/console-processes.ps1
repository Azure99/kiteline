param([Parameter(Mandatory)][uint32] $TargetPid)
$ErrorActionPreference = 'Stop'

# Inspect the child's console without broadcasting an interrupt to the test runner.
Add-Type -Namespace KitelineTest -Name ConsoleProcesses -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool FreeConsole();

[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool AttachConsole(uint processId);

[DllImport("kernel32.dll", SetLastError = true)]
public static extern uint GetConsoleProcessList([Out] uint[] processIds, uint capacity);
'@

if (![KitelineTest.ConsoleProcesses]::FreeConsole()) {
  throw 'Could not detach the console observer'
}

if (![KitelineTest.ConsoleProcesses]::AttachConsole($TargetPid)) {
  throw "Could not inspect the console for PID $TargetPid"
}

$ids = [uint32[]]::new(1)
$required = [KitelineTest.ConsoleProcesses]::GetConsoleProcessList($ids, $ids.Length)
if (!$required) {
  throw 'Could not count the console processes'
}

$ids = [uint32[]]::new($required)
$count = [KitelineTest.ConsoleProcesses]::GetConsoleProcessList($ids, $ids.Length)
if (!$count -or $count -gt $ids.Length) {
  throw 'Could not read the complete console process list'
}

$ids[0..($count - 1)]
