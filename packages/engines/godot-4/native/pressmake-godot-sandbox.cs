using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class PressMakeGodotSandbox
{
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = (IntPtr)0x00020009;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public uint CapabilityCount;
        public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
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
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(
        string pszAppContainerName,
        string pszDisplayName,
        string pszDescription,
        IntPtr pCapabilities,
        uint dwCapabilityCount,
        out IntPtr ppSidAppContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string pszAppContainerName);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr FreeSid(IntPtr pSid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute,
        IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static string QuoteArg(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return "\"\"";
        if (arg.IndexOfAny(new[] { ' ', '\t', '"', '\n', '\r' }) < 0) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                sb.Append(c);
            }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static void GrantDirAccess(string dirPath, SecurityIdentifier sid, FileSystemRights rights, bool ignoreUnauthorized, List<Action> undo)
    {
        if (string.IsNullOrEmpty(dirPath) || !Directory.Exists(dirPath)) return;
        try
        {
            var rule = new FileSystemAccessRule(
                sid,
                rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow);
            var info = new DirectoryInfo(dirPath);
            var sec = info.GetAccessControl();
            sec.AddAccessRule(rule);
            info.SetAccessControl(sec);
            undo.Add(delegate {
                var current = info.GetAccessControl();
                current.RemoveAccessRuleSpecific(rule);
                info.SetAccessControl(current);
            });
        }
        catch (UnauthorizedAccessException)
        {
            if (!ignoreUnauthorized) throw;
        }
    }

    private static void GrantFileReadAccess(string filePath, SecurityIdentifier sid, List<Action> undo)
    {
        var info = new FileInfo(filePath);
        var rule = new FileSystemAccessRule(
            sid,
            FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize,
            InheritanceFlags.None,
            PropagationFlags.None,
            AccessControlType.Allow);
        try
        {
            var sec = info.GetAccessControl();
            sec.AddAccessRule(rule);
            info.SetAccessControl(sec);
            undo.Add(delegate {
                var current = info.GetAccessControl();
                current.RemoveAccessRuleSpecific(rule);
                info.SetAccessControl(current);
            });
        }
        catch (UnauthorizedAccessException)
        {
            // Program Files can already grant package access through the system ACL.
            // CreateProcessW still enforces the executable's ACL for the sandboxed process.
        }
    }

    public static int Main(string[] args)
    {
        var roDirs = new List<string>();
        var roFiles = new List<string>();
        var rwDirs = new List<string>();
        string cwd = Environment.CurrentDirectory;
        var childArgs = new List<string>();
        bool afterSep = false;

        for (int i = 0; i < args.Length; i++)
        {
            if (!afterSep)
            {
                if (args[i] == "--") { afterSep = true; continue; }
                if (args[i] == "--ro" && i + 1 < args.Length) { roDirs.Add(Path.GetFullPath(args[++i])); continue; }
                if (args[i] == "--ro-file" && i + 1 < args.Length) { roFiles.Add(Path.GetFullPath(args[++i])); continue; }
                if (args[i] == "--rw" && i + 1 < args.Length) { rwDirs.Add(Path.GetFullPath(args[++i])); continue; }
                if (args[i] == "--cwd" && i + 1 < args.Length) { cwd = Path.GetFullPath(args[++i]); continue; }
            }
            else
            {
                childArgs.Add(args[i]);
            }
        }

        if (childArgs.Count == 0)
        {
            Console.Error.WriteLine("Usage: pressmake-godot-sandbox [--ro dir] [--ro-file file] [--rw dir] [--cwd dir] -- <exe> [args...]");
            return 2;
        }

        string profileName = "PressMake.Godot." + Guid.NewGuid().ToString("N");
        IntPtr sidPtr = IntPtr.Zero;
        IntPtr attrList = IntPtr.Zero;
        IntPtr capPtr = IntPtr.Zero;
        IntPtr jobHandle = IntPtr.Zero;
        var undoAcls = new List<Action>();
        var procInfo = new PROCESS_INFORMATION();

        try
        {
            int hr = CreateAppContainerProfile(profileName, "PressMake Godot Sandbox", "Isolated Godot candidate runner", IntPtr.Zero, 0, out sidPtr);
            if (hr != 0 || sidPtr == IntPtr.Zero)
            {
                Console.Error.WriteLine("CreateAppContainerProfile failed: 0x" + hr.ToString("X8"));
                return 3;
            }
            var appSid = new SecurityIdentifier(sidPtr);

            foreach (var d in roDirs)
            {
                GrantDirAccess(d, appSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize, true, undoAcls);
            }
            foreach (var file in roFiles)
            {
                GrantFileReadAccess(file, appSid, undoAcls);
            }
            foreach (var d in rwDirs)
            {
                GrantDirAccess(d, appSid, FileSystemRights.FullControl, false, undoAcls);
            }

            IntPtr listSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
            attrList = Marshal.AllocHGlobal(listSize);
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref listSize))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            var secCaps = new SECURITY_CAPABILITIES
            {
                AppContainerSid = sidPtr,
                Capabilities = IntPtr.Zero,
                CapabilityCount = 0,
                Reserved = 0
            };
            capPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
            Marshal.StructureToPtr(secCaps, capPtr, false);

            if (!UpdateProcThreadAttribute(
                attrList,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                capPtr,
                (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)),
                IntPtr.Zero,
                IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            var si = new STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
            si.lpAttributeList = attrList;

            var cmdBuilder = new StringBuilder();
            for (int i = 0; i < childArgs.Count; i++)
            {
                if (i > 0) cmdBuilder.Append(' ');
                cmdBuilder.Append(QuoteArg(childArgs[i]));
            }

            if (!CreateProcessW(
                childArgs[0],
                cmdBuilder,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
                IntPtr.Zero,
                cwd,
                ref si,
                out procInfo))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            jobHandle = CreateJobObjectW(IntPtr.Zero, null);
            if (jobHandle != IntPtr.Zero)
            {
                var limit = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int sz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr limPtr = Marshal.AllocHGlobal(sz);
                try
                {
                    Marshal.StructureToPtr(limit, limPtr, false);
                    SetInformationJobObject(jobHandle, JobObjectExtendedLimitInformation, limPtr, (uint)sz);
                    AssignProcessToJobObject(jobHandle, procInfo.hProcess);
                }
                finally
                {
                    Marshal.FreeHGlobal(limPtr);
                }
            }

            ResumeThread(procInfo.hThread);
            WaitForSingleObject(procInfo.hProcess, INFINITE);

            uint exitCode = 1;
            GetExitCodeProcess(procInfo.hProcess, out exitCode);
            return unchecked((int)exitCode);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("PressMake Windows AppContainer sandbox error: " + ex.Message);
            return 4;
        }
        finally
        {
            if (procInfo.hThread != IntPtr.Zero) CloseHandle(procInfo.hThread);
            if (procInfo.hProcess != IntPtr.Zero) CloseHandle(procInfo.hProcess);
            if (jobHandle != IntPtr.Zero) CloseHandle(jobHandle);
            if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
            if (capPtr != IntPtr.Zero) Marshal.FreeHGlobal(capPtr);
            for (int i = undoAcls.Count - 1; i >= 0; i--)
            {
                try { undoAcls[i](); }
                catch { }
            }
            if (sidPtr != IntPtr.Zero) FreeSid(sidPtr);
            try { DeleteAppContainerProfile(profileName); } catch { }
        }
    }
}
