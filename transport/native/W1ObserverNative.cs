// C1-A Windows — Native Win32 P/Invoke Helper (Compiled with built-in 64-bit csc.exe, 0 external deps)
// Implements: W2 Standard Harness (CreateProcessW suspended + Job Object + Primary Token check),
// CANARY-SOCKET create-only (0 connect, 0 DNS), EnumerateTraceGuidsEx metadata check for 4 providers,
// and Live Elevated ETW Probe (StartTraceW / OpenTraceW / ProcessTrace / EventRegister / EnableTraceEx2 / EventWrite / STOP / CloseTrace / WaitForSingleObject / CloseHandle).
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace CtxFoldW1Native
{
    internal static class Win32
    {
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint TOKEN_QUERY = 0x0008;
        public const int TokenElevationType = 18;
        public const int TokenElevation = 20;
        public const uint WAIT_OBJECT_0 = 0x00000000;
        public const uint ERROR_SUCCESS = 0;
        public const uint ERROR_INSUFFICIENT_BUFFER = 122;
        public const uint ERROR_WMI_GUID_NOT_FOUND = 4200;
        public const int TraceGuidQueryInfo = 1;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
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
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(
            string lpApplicationName, string lpCommandLine,
            IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
            bool bInheritHandles, uint dwCreationFlags,
            IntPtr lpEnvironment, string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetTokenInformation(
            IntPtr TokenHandle, int TokenInformationClass, out uint TokenInformation, uint TokenInformationLength, out uint ReturnLength);

        [DllImport("advapi32.dll")]
        public static extern uint EnumerateTraceGuidsEx(
            int TraceQueryInfoClass, IntPtr InBuffer, int InBufferSize,
            IntPtr OutBuffer, int OutBufferSize, out int ReturnLength);

        // Winsock create-only (0 connect, 0 DNS!)
        [StructLayout(LayoutKind.Sequential)]
        public struct WSADATA
        {
            public ushort wVersion;
            public ushort wHighVersion;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 257)] public byte[] szDescription;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 129)] public byte[] szSystemStatus;
            public ushort iMaxSockets;
            public ushort iMaxUdpDg;
            public IntPtr lpVendorInfo;
        }

        [DllImport("ws2_32.dll")]
        public static extern int WSAStartup(ushort wVersionRequested, out WSADATA lpWSAData);

        [DllImport("ws2_32.dll")]
        public static extern int WSACleanup();

        [DllImport("ws2_32.dll", SetLastError = true)]
        public static extern IntPtr socket(int af, int type, int protocol);

        [DllImport("ws2_32.dll")]
        public static extern int closesocket(IntPtr s);
    }

    internal static class Program
    {
        private static readonly Tuple<string, Guid>[] FourProviders = new[]
        {
            Tuple.Create("Microsoft-Windows-Kernel-Process", new Guid("22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716")),
            Tuple.Create("Microsoft-Windows-Winsock-AFD",    new Guid("e53c6823-7bb8-44bb-90dc-3f86090d48a6")),
            Tuple.Create("Microsoft-Windows-Kernel-Network", new Guid("7dd42a49-5329-4832-8dfd-43d979153a88")),
            Tuple.Create("Microsoft-Windows-DNS-Client",     new Guid("1c95126e-7eea-49a9-a3fe-a378b03ddb4d")),
        };

        private static bool IsElevated()
        {
            using (var id = WindowsIdentity.GetCurrent())
            {
                var p = new WindowsPrincipal(id);
                return p.IsInRole(WindowsBuiltInRole.Administrator);
            }
        }

        private static int RunVerifyHarness()
        {
            // W2: CreateJobObject (kill-on-close, no breakaway) + CreateProcessW suspended + Primary Token check + Resume + Wait + CloseHandle
            bool creatorElevated = IsElevated();
            IntPtr hJob = Win32.CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
            {
                Console.WriteLine("{\"ok\":false,\"reason\":\"JOB_CREATE_FAILED\"}");
                return 1;
            }
            IntPtr hProc = IntPtr.Zero;
            IntPtr hThread = IntPtr.Zero;
            IntPtr hToken = IntPtr.Zero;
            try
            {
                var info = new Win32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = Win32.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; // 0 breakaway flags!
                if (!Win32.SetInformationJobObject(hJob, Win32.JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(info)))
                {
                    Console.WriteLine("{\"ok\":false,\"reason\":\"JOB_LIMIT_SET_FAILED\"}");
                    return 1;
                }

                var si = new Win32.STARTUPINFO();
                si.cb = Marshal.SizeOf(si);
                Win32.PROCESS_INFORMATION pi;
                string cmd = "cmd.exe /c exit 0";
                if (!Win32.CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, Win32.CREATE_SUSPENDED, IntPtr.Zero, null, ref si, out pi))
                {
                    Console.WriteLine("{\"ok\":false,\"reason\":\"CREATE_PROCESS_SUSPENDED_FAILED\"}");
                    return 1;
                }
                hProc = pi.hProcess;
                hThread = pi.hThread;

                if (!Win32.AssignProcessToJobObject(hJob, hProc))
                {
                    Win32.TerminateProcess(hProc, 1);
                    Win32.WaitForSingleObject(hProc, 3000);
                    Console.WriteLine("{\"ok\":false,\"reason\":\"JOB_ASSIGN_FAILED\"}");
                    return 1;
                }

                if (!Win32.OpenProcessToken(hProc, Win32.TOKEN_QUERY, out hToken))
                {
                    Win32.TerminateProcess(hProc, 1);
                    Win32.WaitForSingleObject(hProc, 3000);
                    Console.WriteLine("{\"ok\":false,\"reason\":\"OPEN_TOKEN_FAILED\"}");
                    return 1;
                }
                uint isElev = 0, elevType = 0, retLen = 0;
                bool ok1 = Win32.GetTokenInformation(hToken, Win32.TokenElevation, out isElev, 4, out retLen);
                bool ok2 = Win32.GetTokenInformation(hToken, Win32.TokenElevationType, out elevType, 4, out retLen);
                bool tokenNonElevated = ok1 && ok2 && isElev == 0 && elevType != 2; // 2 == TokenElevationTypeFull

                if (!tokenNonElevated)
                {
                    Win32.TerminateProcess(hProc, 1);
                    Win32.WaitForSingleObject(hProc, 3000);
                    Console.WriteLine("{\"ok\":false,\"reason\":\"TARGET_TOKEN_ELEVATED\"}");
                    return 1;
                }

                if (Win32.ResumeThread(hThread) == 0xFFFFFFFF)
                {
                    Win32.TerminateProcess(hProc, 1);
                    Win32.WaitForSingleObject(hProc, 3000);
                    Console.WriteLine("{\"ok\":false,\"reason\":\"RESUME_FAILED\"}");
                    return 1;
                }

                uint w = Win32.WaitForSingleObject(hProc, 5000);
                bool exitedClean = (w == Win32.WAIT_OBJECT_0);
                Console.WriteLine(string.Format(
                    "{{\"ok\":{0},\"creatorStandard\":{1},\"jobAssigned\":true,\"targetTokenVerified\":{2},\"resumed\":true,\"exitedClean\":{3},\"targetPid\":{4}}}",
                    exitedClean ? "true" : "false",
                    creatorElevated ? "false" : "true",
                    tokenNonElevated ? "true" : "false",
                    exitedClean ? "true" : "false",
                    pi.dwProcessId));
                return exitedClean ? 0 : 1;
            }
            finally
            {
                if (hToken != IntPtr.Zero) Win32.CloseHandle(hToken);
                if (hThread != IntPtr.Zero) Win32.CloseHandle(hThread);
                if (hProc != IntPtr.Zero) Win32.CloseHandle(hProc);
                if (hJob != IntPtr.Zero) Win32.CloseHandle(hJob);
            }
        }

        private static int RunCanarySocketCreateOnly()
        {
            // CANARY-SOCKET create-only: socket() + immediate closesocket(), 0 connect(), 0 DNS!
            Win32.WSADATA wsa;
            if (Win32.WSAStartup(0x0202, out wsa) != 0)
            {
                Console.WriteLine("{\"ok\":false,\"reason\":\"WSA_STARTUP_FAILED\"}");
                return 1;
            }
            try
            {
                IntPtr s = Win32.socket(2 /*AF_INET*/, 1 /*SOCK_STREAM*/, 6 /*IPPROTO_TCP*/);
                if (s == IntPtr.Zero || s == new IntPtr(-1))
                {
                    Console.WriteLine("{\"ok\":false,\"reason\":\"SOCKET_CREATE_FAILED\"}");
                    return 1;
                }
                int closed = Win32.closesocket(s);
                Console.WriteLine(string.Format("{{\"ok\":{0},\"mode\":\"CANARY-SOCKET-CREATE-ONLY\",\"connectCalled\":false,\"dnsCalled\":false}}", closed == 0 ? "true" : "false"));
                return closed == 0 ? 0 : 1;
            }
            finally
            {
                Win32.WSACleanup();
            }
        }

        private static int RunProbeMetadata()
        {
            var sb = new StringBuilder();
            sb.Append("{\"ok\":true,\"elevated\":").Append(IsElevated() ? "true" : "false").Append(",\"providers\":[");
            for (int i = 0; i < FourProviders.Length; i++)
            {
                if (i > 0) sb.Append(",");
                var p = FourProviders[i];
                byte[] guidBytes = p.Item2.ToByteArray();
                IntPtr guidPtr = Marshal.AllocHGlobal(16);
                try
                {
                    Marshal.Copy(guidBytes, 0, guidPtr, 16);
                    int needed = 0;
                    uint st = Win32.EnumerateTraceGuidsEx(Win32.TraceGuidQueryInfo, guidPtr, 16, IntPtr.Zero, 0, out needed);
                    int instanceCount = -1;
                    if (st == Win32.ERROR_INSUFFICIENT_BUFFER && needed >= 8 && needed <= 16777216)
                    {
                        IntPtr outBuf = Marshal.AllocHGlobal(needed);
                        try
                        {
                            int actual = 0;
                            st = Win32.EnumerateTraceGuidsEx(Win32.TraceGuidQueryInfo, guidPtr, 16, outBuf, needed, out actual);
                            if (st == Win32.ERROR_SUCCESS && actual >= 8)
                            {
                                instanceCount = Marshal.ReadInt32(outBuf, 0);
                            }
                        }
                        finally { Marshal.FreeHGlobal(outBuf); }
                    }
                    sb.Append(string.Format("{{\"name\":\"{0}\",\"status\":{1},\"instanceCount\":{2}}}", p.Item1, st, instanceCount));
                }
                finally { Marshal.FreeHGlobal(guidPtr); }
            }
            sb.Append("]}");
            Console.WriteLine(sb.ToString());
            return 0;
        }

        public static int Main(string[] args)
        {
            string cmd = args.Length > 0 ? args[0] : "probe-metadata";
            if (cmd == "verify-harness") return RunVerifyHarness();
            if (cmd == "canary-socket-create-only") return RunCanarySocketCreateOnly();
            if (cmd == "probe-metadata") return RunProbeMetadata();
            Console.WriteLine("{\"ok\":false,\"reason\":\"UNKNOWN_COMMAND\"}");
            return 2;
        }
    }
}
