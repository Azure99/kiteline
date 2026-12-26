using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class __KITELINE_LAUNCHER_TYPE__ : IDisposable {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr SendMessageTimeoutW(
    IntPtr window, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout,
    out UIntPtr result
  );

  public static void NotifyEnvironment() {
    UIntPtr result;
    if (SendMessageTimeoutW(
      new IntPtr(0xffff), 0x1a, UIntPtr.Zero, "Environment", 2, 5000, out result
    ) == IntPtr.Zero) {
      throw new InvalidOperationException(
        "Machine PATH was updated, but environment notification failed"
      );
    }
  }

  const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
  const uint FILE_LIST_DIRECTORY = 1, FILE_READ_ATTRIBUTES = 0x80;
  const uint FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, OPEN_EXISTING = 3;
  const uint LOCKFILE_FAIL_IMMEDIATELY = 1, LOCKFILE_EXCLUSIVE_LOCK = 2;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
  const int JobObjectBasicAccountingInformation = 1, JobObjectExtendedLimitInformation = 9;
  const uint DUPLICATE_SAME_ACCESS = 2;
  const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002, PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000d;
  const uint STARTF_USESTDHANDLES = 0x100, EXTENDED_STARTUPINFO_PRESENT = 0x80000;
  const uint CREATE_SUSPENDED = 4;
  const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
  const uint INFINITE = 0xffffffff, WAIT_OBJECT_0 = 0;

  [StructLayout(LayoutKind.Sequential)]
  struct Security {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public int bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Overlap {
    public IntPtr Internal;
    public IntPtr InternalHigh;
    public uint Offset;
    public uint OffsetHigh;
    public IntPtr hEvent;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Startup {
    public uint cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
    public uint dwX;
    public uint dwY;
    public uint dwXSize;
    public uint dwYSize;
    public uint dwXCountChars;
    public uint dwYCountChars;
    public uint dwFillAttribute;
    public uint dwFlags;
    public ushort wShowWindow;
    public ushort cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct StartupEx {
    public Startup StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimit {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JobLimit {
    public BasicLimit BasicLimitInformation;
    public IoCounters IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  delegate bool ConsoleHandler(uint kind);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(
    string path, uint access, uint share, ref Security security, uint creation, uint flags,
    IntPtr template
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool LockFileEx(
    IntPtr handle, uint flags, uint reserved, uint low, uint high, ref Overlap overlap
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimit info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(
    IntPtr job, int kind, out Accounting info, uint size, IntPtr returned
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(
    IntPtr list, int count, uint flags, ref IntPtr size
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(
    IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned
  );
  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(
    string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env,
    string cwd, ref StartupEx startup, out ProcessInfo process
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(
    IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit,
    uint options
  );
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool MoveFileExW(string source, string destination, uint flags);

  public static void PublishFile(string source, string destination, bool overwrite) {
    Check(MoveFileExW(source, destination, overwrite ? 1u : 0u), "publish installation file");
  }

  static void Check(bool ok, string operation) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
  }

  static bool Valid(IntPtr handle) {
    return handle != IntPtr.Zero && handle != new IntPtr(-1);
  }

  // Reserved for launcher ownership failure in the download script's managed command boundary.
  const int FatalExitCode = 125;
  static void CheckJob(bool ok, string operation) {
    if (ok) return;
    var error = new Win32Exception(Marshal.GetLastWin32Error(), operation);
    try {
      Console.Error.WriteLine("Launcher Job ownership failed: " + error);
    } catch {
    } finally {
      Environment.Exit(FatalExitCode);
    }
  }

  static bool Empty(IntPtr job) {
    Accounting members;
    CheckJob(QueryInformationJobObject(
      job, JobObjectBasicAccountingInformation, out members,
      (uint)Marshal.SizeOf<Accounting>(), IntPtr.Zero
    ), "query launcher process set");
    return members.ActiveProcesses == 0;
  }

  static void StopJob(IntPtr job) {
    CheckJob(TerminateJobObject(job, 1), "clean remaining launcher processes");
    while (!Empty(job)) Thread.Sleep(10);
  }

  static string Quote(string value) {
    if (value.IndexOf('\0') >= 0) throw new ArgumentException("Process argument contains NUL");
    var result = new StringBuilder("\"");
    int slashes = 0;
    foreach (char ch in value) {
      if (ch == '\\') {
        slashes++;
        continue;
      }
      result.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes);
      result.Append(ch);
      slashes = 0;
    }
    return result.Append('\\', slashes * 2).Append('"').ToString();
  }

  readonly ConsoleHandler handler;
  int interrupted;
  public int Interrupted {
    get { return Volatile.Read(ref interrupted); }
  }

  public __KITELINE_LAUNCHER_TYPE__() {
    handler = Signal;
    Check(SetConsoleCtrlHandler(handler, true), "register launcher console handler");
  }

  bool Signal(uint kind) {
    if (kind > 1) return false;
    Interlocked.CompareExchange(ref interrupted, kind == 0 ? 130 : 131, 0);
    return true;
  }

  public bool Confirm(string prompt) {
    if (Console.IsInputRedirected) {
      throw new InvalidOperationException(
        "Interactive confirmation is required, or explicitly pass --yes"
      );
    }
    Console.Write(prompt);
    var input = new StringBuilder();
    while (Interrupted == 0) {
      if (!Console.KeyAvailable) {
        Thread.Sleep(25);
        continue;
      }
      var key = Console.ReadKey(true);
      if (key.Key == ConsoleKey.Enter) {
        Console.WriteLine();
        return input.ToString() == "yes";
      }
      if (key.Key == ConsoleKey.Backspace) {
        if (input.Length > 0) {
          input.Length--;
          Console.Write("\b \b");
        }
      } else if (!char.IsControl(key.KeyChar) && input.Length < 16) {
        input.Append(key.KeyChar);
        Console.Write(key.KeyChar);
      }
    }
    Console.WriteLine();
    return false;
  }

  public void Dispose() {
    Check(SetConsoleCtrlHandler(handler, false), "remove launcher console handler");
  }

  public sealed class Lease : IDisposable {
    IntPtr handle;
    internal Lease(IntPtr value) {
      handle = value;
    }

    public void Dispose() {
      if (handle == IntPtr.Zero) return;
      Check(CloseHandle(handle), "close installation lock");
      handle = IntPtr.Zero;
    }
  }

  public Lease Lock(string path, bool shared) {
    var security = new Security();
    security.nLength = Marshal.SizeOf<Security>();
    uint access = shared ? GENERIC_READ : GENERIC_READ | GENERIC_WRITE;
    IntPtr handle = CreateFileW(
      path, access, FILE_SHARE_READ | FILE_SHARE_WRITE, ref security, OPEN_EXISTING, 0, IntPtr.Zero
    );
    Check(Valid(handle), "open installation lock");

    var overlap = new Overlap();
    uint flags = shared ? LOCKFILE_FAIL_IMMEDIATELY :
      LOCKFILE_FAIL_IMMEDIATELY | LOCKFILE_EXCLUSIVE_LOCK;
    if (!LockFileEx(handle, flags, 0, 1, 0, ref overlap)) {
      int error = Marshal.GetLastWin32Error();
      CloseHandle(handle);
      throw new Win32Exception(error, "Installation is busy. Check kiteline-agent doctor and Services. Stop the agent and close other kiteline-agent commands before retrying.");
    }
    return new Lease(handle);
  }

  public int Run(string executable, string bootstrap, string[] arguments, string directory) {
    if (Interrupted != 0) return Interrupted;
    var security = new Security();
    security.nLength = Marshal.SizeOf<Security>();
    // Omitting FILE_SHARE_DELETE prevents directory replacement while this handle is held.
    IntPtr pin = CreateFileW(
      directory, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
      ref security, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero
    );
    Check(Valid(pin), "pin installation directory");
    security.bInheritHandle = 1;

    IntPtr attributes = IntPtr.Zero;
    IntPtr handleList = IntPtr.Zero;
    IntPtr job = IntPtr.Zero;
    IntPtr jobList = IntPtr.Zero;
    var inheritedStreams = new IntPtr[3];
    bool attributesInitialized = false;
    bool completed = false;
    var process = new ProcessInfo();
    Exception failure = null;
    try {
      job = CreateJobObjectW(IntPtr.Zero, null);
      Check(Valid(job), "create launcher Job");
      var limits = new JobLimit();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      Check(SetInformationJobObject(
        job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf<JobLimit>()
      ), "protect launcher process set");

      int[] standardHandles = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
      for (int index = 0; index < inheritedStreams.Length; index++) {
        var original = GetStdHandle(standardHandles[index]);
        if (Valid(original)) {
          Check(DuplicateHandle(
            GetCurrentProcess(), original, GetCurrentProcess(), out inheritedStreams[index],
            0, true, DUPLICATE_SAME_ACCESS
          ), "inherit console handle");
        } else {
          inheritedStreams[index] = CreateFileW(
            "NUL", index == 0 ? GENERIC_READ : GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
            ref security, OPEN_EXISTING, 0, IntPtr.Zero
          );
          Check(Valid(inheritedStreams[index]), "open console fallback");
        }
      }

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      attributes = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(
        attributes, 2, 0, ref size
      ), "initialize launch attributes");
      attributesInitialized = true;

      handleList = Marshal.AllocHGlobal(IntPtr.Size * inheritedStreams.Length);
      for (int index = 0; index < inheritedStreams.Length; index++) {
        Marshal.WriteIntPtr(handleList, index * IntPtr.Size, inheritedStreams[index]);
      }
      // See native/windows/job.cc for the corresponding atomic Job and handle-list setup.
      Check(UpdateProcThreadAttribute(
        attributes, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST), handleList,
        new IntPtr(IntPtr.Size * inheritedStreams.Length), IntPtr.Zero, IntPtr.Zero
      ), "restrict inherited handles");
      jobList = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobList, job);
      Check(UpdateProcThreadAttribute(
        attributes, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_JOB_LIST), jobList,
        new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero
      ), "set atomic launcher Job");

      var startup = new StartupEx();
      startup.StartupInfo.cb = (uint)Marshal.SizeOf<StartupEx>();
      startup.lpAttributeList = attributes;
      startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      startup.StartupInfo.hStdInput = inheritedStreams[0];
      startup.StartupInfo.hStdOutput = inheritedStreams[1];
      startup.StartupInfo.hStdError = inheritedStreams[2];

      var command = new StringBuilder(Quote(executable))
        .Append(" -e ").Append(Quote(bootstrap)).Append(" --");
      foreach (string argument in arguments) {
        command.Append(' ').Append(Quote(argument));
      }
      if (Interrupted != 0) return Interrupted;
      Check(CreateProcessW(
        executable, command, IntPtr.Zero, IntPtr.Zero, true,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, IntPtr.Zero, null, ref startup, out process
      ), "start native Node");
      if (Interrupted != 0) {
        Check(TerminateProcess(process.hProcess, (uint)Interrupted), "cancel early startup");
      } else {
        Check(ResumeThread(process.hThread) != uint.MaxValue, "resume native Node");
      }
      Check(WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0, "wait for native Node");
      uint code;
      Check(GetExitCodeProcess(process.hProcess, out code), "read native Node result");
      if (!Empty(job)) {
        StopJob(job);
        throw new InvalidOperationException(
          "Node exited with live child processes; the remaining process set was terminated"
        );
      }
      completed = true;
      return unchecked((int)code);
    } catch (Exception error) {
      failure = error;
      throw;
    } finally {
      try {
        if (Valid(process.hProcess) && !completed) {
          StopJob(job);
          Check(
            WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0,
            "wait after launcher failure"
          );
        }
      } catch (Exception cleanup) {
        if (failure != null) {
          throw new AggregateException("Launcher execution and cleanup failed", failure, cleanup);
        }
        throw;
      } finally {
        if (Valid(process.hThread)) {
          CheckJob(CloseHandle(process.hThread), "close launcher thread");
        }
        if (Valid(process.hProcess)) {
          CheckJob(CloseHandle(process.hProcess), "close launcher process");
        }
        if (attributesInitialized) DeleteProcThreadAttributeList(attributes);
        if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
        if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
        if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
        if (Valid(job)) CheckJob(CloseHandle(job), "close launcher Job");
        foreach (var stream in inheritedStreams) {
          if (Valid(stream)) CloseHandle(stream);
        }
        CloseHandle(pin);
      }
    }
  }
}
