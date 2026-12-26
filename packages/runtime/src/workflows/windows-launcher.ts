// Trusted Windows launcher. Only the engine's executable and (in development) its bundled
// entry go in the private staging directory. The script itself travels on stdin. The
// AppContainer has no capabilities and inherits just the three bridge handles. Its one
// process belongs to a kill-on-close job from creation. The profile belongs to this run alone.
export const WINDOWS_LAUNCHER = String.raw`
using System;
using System.IO;
using System.Text;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Runtime.InteropServices;

public static class ScriptWorker {
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  static extern int DeleteAppContainerProfile(string name);
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  static extern int GetAppContainerFolderPath(string sid, out IntPtr folder);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr info, int bytes);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr length);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CreateProcessW(string exe, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref Startup si, out ProcessInfo pi);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DuplicateHandle(IntPtr source, IntPtr h, IntPtr dest, out IntPtr duplicate, int access, bool inherit, int options);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h, uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h, out int code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, int revision, out IntPtr descriptor, out int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateWindowStationW(string name, int flags, uint access, ref Security attributes);
  [DllImport("user32.dll", SetLastError=true)]
  static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, ref Security attributes);

  [StructLayout(LayoutKind.Sequential)]
  struct Security { public int size; public IntPtr descriptor; public int inherit; }
  [StructLayout(LayoutKind.Sequential)]
  struct Startup {
    public int size;
    public IntPtr reserved, desktop, title;
    public int x, y, width, height, cols, rows, fill, flags;
    public short show, reservedBytes;
    public IntPtr reserved2, input, output, error, attrs;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }

  // This launcher lives for exactly one child. Its private handles and the attribute
  // storage live until it exits, including when the engine stops it during startup.
  static IntPtr Zero(int n) {
    var p = Marshal.AllocHGlobal(n);
    Marshal.Copy(new byte[n], 0, p, n);
    return p;
  }
  static void Require(bool ok, string step) {
    if (!ok) throw new Exception(step + " failed (" + Marshal.GetLastWin32Error() + ")");
  }
  static void Attr(IntPtr list, int id, IntPtr value, int bytes) {
    Require(UpdateProcThreadAttribute(list, 0, (IntPtr)id, value, (IntPtr)bytes, IntPtr.Zero, IntPtr.Zero), "worker attribute " + id);
  }
  static IntPtr Stdio(int id) {
    IntPtr result, self = GetCurrentProcess();
    Require(DuplicateHandle(self, GetStdHandle(id), self, out result, 0, true, 2), "bridge stream");
    return result;
  }

  // USER32 also initializes in a console application. A service's window station
  // is not available at low integrity. Make an invisible station and desktop for
  // this one worker, without touching the user's interactive desktop or its ACL.
  static Security PrivateObject(SecurityIdentifier worker, string access) {
    string user = WindowsIdentity.GetCurrent().User.Value;
    // USER32 initializes with the package groups and the restricted-code SID.
    // This ACL belongs only to the ephemeral, noninteractive objects.
    string sddl = "D:P(A;;GA;;;" + user + ")(A;;" + access + ";;;" + worker.Value + ")"
      + "(A;;" + access + ";;;AC)(A;;" + access + ";;;S-1-15-2-2)(A;;0xf037f;;;RC)S:(ML;;NW;;;LW)";
    Security sa = new Security();
    sa.size = Marshal.SizeOf(sa);
    int bytes;
    Require(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sa.descriptor, out bytes), "private desktop permissions");
    return sa;
  }
  static IntPtr PrivateDesktop(SecurityIdentifier worker) {
    string name = "ScriptStation" + Guid.NewGuid().ToString("N");
    var stationAcl = PrivateObject(worker, "0x20327");
    var desktopAcl = PrivateObject(worker, "0xf01ff");
    IntPtr station = CreateWindowStationW(name, 0, 0xf037f, ref stationAcl);
    Require(station != IntPtr.Zero, "worker window station");
    Require(SetProcessWindowStation(station), "selecting worker window station");
    Require(CreateDesktopW("Default", IntPtr.Zero, IntPtr.Zero, 0, 0xf01ff, ref desktopAcl) != IntPtr.Zero, "worker desktop");
    return Marshal.StringToHGlobalUni(name + "\\Default");
  }

  public static int Main() {
    string name = "ScriptWorker." + Guid.NewGuid().ToString("N");
    try {
      IntPtr sid;
      var hr = CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out sid);
      if (hr != 0) throw new Exception("Windows couldn't create the worker profile (" + hr + ")");
      try { return Run(Environment.GetEnvironmentVariable("WORKER_FOLDER"), Environment.GetEnvironmentVariable("WORKER_ARGS"), sid); }
      finally { DeleteAppContainerProfile(name); }
    } catch (Exception e) {
      Console.Error.WriteLine("Windows couldn't start the isolated script worker: " + e.GetBaseException().Message);
      return 77;
    }
  }

  static int Run(string directory, string arguments, IntPtr sid) {
    if (IntPtr.Size != 8) throw new Exception("The worker requires 64-bit Windows.");
    var identity = new SecurityIdentifier(sid);
    var root = new DirectoryInfo(directory);
    var acl = root.GetAccessControl();
    acl.AddAccessRule(new FileSystemAccessRule(identity, FileSystemRights.ReadAndExecute,
      InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    root.SetAccessControl(acl);
    var job = CreateJobObject(IntPtr.Zero, null);
    Require(job != IntPtr.Zero, "worker job");
    var limits = Zero(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Win64
    Marshal.WriteInt32(limits, 16, 0x2008); // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS
    Marshal.WriteInt32(limits, 40, 1);
    Require(SetInformationJobObject(job, 9, limits, 144), "worker limits");

    Startup si = new Startup();
    si.size = Marshal.SizeOf(si);
    si.desktop = PrivateDesktop(identity);
    si.flags = 0x100; // STARTF_USESTDHANDLES
    si.input = Stdio(-10); si.output = Stdio(-11); si.error = Stdio(-12);
    IntPtr bytes = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 4, 0, ref bytes);
    si.attrs = Zero(bytes.ToInt32());
    Require(InitializeProcThreadAttributeList(si.attrs, 4, 0, ref bytes), "worker attributes");
    var caps = Zero(24); // SECURITY_CAPABILITIES, SID only
    Marshal.WriteIntPtr(caps, sid);
    Attr(si.attrs, 0x20009, caps, 24);
    var handles = Zero(24);
    Marshal.Copy(new IntPtr[]{ si.input, si.output, si.error }, 0, handles, 3);
    Attr(si.attrs, 0x20002, handles, 24);
    var jobs = Zero(8);
    Marshal.WriteIntPtr(jobs, job);
    Attr(si.attrs, 0x2000D, jobs, 8);
    var childPolicy = Zero(4);
    Marshal.WriteInt32(childPolicy, 1); // PROCESS_CREATION_CHILD_PROCESS_RESTRICTED
    Attr(si.attrs, 0x2000E, childPolicy, 4);

    string exe = Path.Combine(directory, "worker.exe");
    if (!File.Exists(exe)) throw new Exception("The staged worker is missing.");
    string system = Environment.GetEnvironmentVariable("SystemRoot");
    // CreateProcess needs LOCALAPPDATA in the child's own block. Windows gives
    // this profile a private local folder and temp directory.
    IntPtr local;
    int hr = GetAppContainerFolderPath(identity.Value, out local);
    if (hr != 0) throw new Exception("Windows couldn't locate the worker profile (" + hr + ")");
    string data = Marshal.PtrToStringUni(local);
    Marshal.FreeCoTaskMem(local);
    string temp = Path.Combine(data, "Temp");
    string environment = "APPDATA=" + data + "\0BUN_RUNTIME_TRANSPILER_CACHE_PATH=0\0LOCALAPPDATA=" + data
      + "\0PATH=" + Path.Combine(system, "System32") + "\0SystemDrive=" + Path.GetPathRoot(system).TrimEnd('\\')
      + "\0SystemRoot=" + system + "\0TEMP=" + temp + "\0TMP=" + temp + "\0USERPROFILE=" + data + "\0WINDIR=" + system + "\0\0";
    var cmd = new StringBuilder("\"" + exe + "\" " + arguments);
    ProcessInfo pi;
    // Only the three redirected pipes. No console or console host in the one-process job.
    // DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT
    Require(CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x00080408,
      Marshal.StringToHGlobalUni(environment), directory, ref si, out pi), "starting the isolated worker");
    // A normal stop lets the launcher remove its profile. If the launcher itself
    // is ended, closing the job still stops its worker.
    string stop = Path.Combine(directory, "stop");
    uint status;
    while ((status = WaitForSingleObject(pi.process, 100)) == 258) {
      if (File.Exists(stop)) {
        Require(TerminateJobObject(job, 1), "stopping the worker");
        status = WaitForSingleObject(pi.process, UInt32.MaxValue);
        break;
      }
    }
    Require(status == 0, "waiting for the worker");
    int code;
    Require(GetExitCodeProcess(pi.process, out code), "worker result");
    if (code != 0 && code != 77) Console.Error.WriteLine("The isolated script worker exited with code " + code);
    return code;
  }
}
`;
