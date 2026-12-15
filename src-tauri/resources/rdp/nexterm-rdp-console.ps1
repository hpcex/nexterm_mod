#Requires -Version 5.1
# Nexterm RDP terminal host. Starts a Windows PowerShell inside a ConPTY
# and carries its input, output and size over the Nexterm dynamic virtual
# channel. Run it in the remote RDP session; the terminal itself is in Nexterm.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ($Host.Name -ne 'ConsoleHost') { throw 'Use Windows PowerShell in its own console window.' }

# Keep the sharing indicator and its Close button visible. Windows Terminal
# owns its layout, so never resize a shared Terminal window.
try {
    $Host.UI.RawUI.WindowTitle = 'Nexterm | RDP PowerShell'
    if (-not $env:WT_SESSION -and -not [Console]::IsOutputRedirected) {
        $width = [Math]::Min(70, [Console]::WindowWidth)
        $height = [Math]::Min(6, [Console]::WindowHeight)
        if ($width -ge 54 -and $height -ge 4) {
            [Console]::SetWindowSize($width, $height)
        }
    }
} catch {
    # Some console hosts do not allow resizing.
}
if (-not ('Nexterm.DvcConPty' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Nexterm {
    public sealed partial class DvcConPty : IDisposable {
        [StructLayout(LayoutKind.Sequential)] struct COORD { public short X; public short Y; public COORD(short x, short y) { X = x; Y = y; } }
        [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO {
            public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CreatePipe(out IntPtr hRead, out IntPtr hWrite, ref SECURITY_ATTRIBUTES sa, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetHandleInformation(IntPtr hObject, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint flags, out IntPtr phpc);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern int ResizePseudoConsole(IntPtr hpc, COORD size);
        [DllImport("kernel32.dll")]
        static extern void ClosePseudoConsole(IntPtr hpc);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
        [DllImport("kernel32.dll")]
        static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, IntPtr currentDirectory, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr hObject);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool TerminateProcess(IntPtr process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
        [DllImport("wtsapi32.dll", SetLastError = true, ExactSpelling = true)]
        static extern IntPtr WTSVirtualChannelOpenEx(uint session, string name, uint flags);
        [DllImport("wtsapi32.dll", SetLastError = true)]
        static extern bool WTSVirtualChannelQuery(IntPtr channel, int infoClass, out IntPtr data, out uint length);
        [DllImport("wtsapi32.dll")]
        static extern void WTSFreeMemory(IntPtr data);
        [DllImport("wtsapi32.dll")]
        static extern bool WTSVirtualChannelClose(IntPtr channel);

        // WTSVirtualChannelRead/Write are not safe on different threads. The
        // documented asynchronous interface returns a borrowed file handle.
        // Only WTSVirtualChannelClose owns it. Keep one outstanding read across
        // idle intervals instead of abandoning it every time the UI polls.
        const int WTSVirtualFileHandle = 1;
        static IntPtr ChannelFile(IntPtr channel) {
            IntPtr info;
            uint length;
            if (!WTSVirtualChannelQuery(channel, WTSVirtualFileHandle, out info, out length))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot query the RDP channel handle");
            try {
                if (info == IntPtr.Zero || length < IntPtr.Size) throw new IOException("Missing RDP channel handle");
                IntPtr file = Marshal.ReadIntPtr(info);
                if (file == IntPtr.Zero || file == new IntPtr(-1)) throw new IOException("Invalid RDP channel handle");
                return file;
            } finally { if (info != IntPtr.Zero) WTSFreeMemory(info); }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool ReadFile(IntPtr file, IntPtr data, int size, IntPtr count, IntPtr operation);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool WriteFile(IntPtr file, IntPtr data, int size, IntPtr count, IntPtr operation);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetOverlappedResult(IntPtr file, IntPtr operation, out int count, bool wait);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CancelIoEx(IntPtr file, IntPtr operation);

        // One instance per direction, used only by its owner. The buffer,
        // event and OVERLAPPED stay alive through completion (even on cancel).
        sealed class ChannelOperation : IDisposable {
            readonly ManualResetEvent ready = new ManualResetEvent(false);
            readonly IntPtr operation = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeOverlapped)));
            readonly IntPtr file;
            public ChannelOperation(IntPtr file) { this.file = file; }
            public int Transfer(bool write, byte[] data, int offset, int size, Func<bool> stopping) {
                if (size <= 0 || offset < 0 || offset > data.Length - size) throw new ArgumentOutOfRangeException("size");
                ready.Reset();
                NativeOverlapped state = new NativeOverlapped();
                state.EventHandle = ready.SafeWaitHandle.DangerousGetHandle();
                Marshal.StructureToPtr(state, operation, false);
                GCHandle pinned = GCHandle.Alloc(data, GCHandleType.Pinned);
                bool pending = false;
                try {
                    IntPtr ptr = IntPtr.Add(pinned.AddrOfPinnedObject(), offset);
                    bool completed = write ? WriteFile(file, ptr, size, IntPtr.Zero, operation)
                                           : ReadFile(file, ptr, size, IntPtr.Zero, operation);
                    if (!completed) {
                        int error = Marshal.GetLastWin32Error();
                        if (error != 997) throw new Win32Exception(error);
                        pending = true;
                        while (!ready.WaitOne(100)) {
                            if (stopping()) return 0;
                        }
                    }
                    int transferred;
                    if (!GetOverlappedResult(file, operation, out transferred, true))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    pending = false;
                    return transferred;
                } finally {
                    if (pending) {
                        CancelIoEx(file, operation);
                        int ignored;
                        GetOverlappedResult(file, operation, out ignored, true);
                    }
                    pinned.Free();
                }
            }
            public void Dispose() {
                Marshal.FreeHGlobal(operation);
                ready.Dispose();
            }
        }

        const uint STARTF_USESTDHANDLES = 0x100;
        const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
        static readonly IntPtr PSEUDOCONSOLE_ATTRIBUTE = new IntPtr(0x00020016);

        readonly BlockingCollection<string> outbound = new BlockingCollection<string>(4096);
        readonly ChannelOperation receive, transmit;
        readonly byte[] readChunk = new byte[2048];
        volatile bool cancelWrite;
        IntPtr channel, hpc, childProcess;
        FileStream input, output;
        Thread writerThread, readerThread, pingThread;
        volatile bool done, childExited;
        int disposed;
        byte[] rxBuffer = new byte[65536];
        int rxLength;
        bool readingFragment;

        public bool Done { get { return done || channel == IntPtr.Zero; } }
        public bool ChildExited { get { return childExited; } }

        public DvcConPty(string channelName) {
            channel = WTSVirtualChannelOpenEx(uint.MaxValue, channelName, 1);
            if (channel == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot open the Nexterm console channel");
            try {
                IntPtr file = ChannelFile(channel);
                receive = new ChannelOperation(file);
                transmit = new ChannelOperation(file);
            } catch {
                if (receive != null) receive.Dispose();
                WTSVirtualChannelClose(channel);
                throw;
            }
            StartWorkers();
        }

        void StartWorkers() {
            writerThread = new Thread(WriterLoop); writerThread.IsBackground = true; writerThread.Name = "Nexterm DVC writer"; writerThread.Start();
            pingThread = new Thread(PingLoop); pingThread.IsBackground = true; pingThread.Name = "Nexterm DVC ping"; pingThread.Start();
        }

        public void Send(string json) { Enqueue(json); }

        void Enqueue(string json) {
            if (done) return;
            try { outbound.Add(json + "\n"); } catch (InvalidOperationException) { }
        }

        void WriterLoop() {
            try {
                while (true) {
                    string message;
                    try { message = outbound.Take(); } catch (InvalidOperationException) { break; }
                    if (!WriteChannel(Encoding.UTF8.GetBytes(message))) { done = true; break; }
                }
            } catch (Exception) { done = true; }
        }

        void PingLoop() {
            try {
                while (!done) {
                    Thread.Sleep(3000);
                    Enqueue("{\"t\":\"p\"}");
                }
            } catch (Exception) { }
        }

        bool WriteChannel(byte[] bytes) {
            int offset = 0;
            while (offset < bytes.Length) {
                int size = Math.Min(1024, bytes.Length - offset);
                if (cancelWrite) return false;
                int written = transmit.Transfer(true, bytes, offset, size, () => cancelWrite);
                if (written == 0) return false;
                offset += written;
            }
            return true;
        }

        public string ReadLine() {
            while (true) {
                for (int i = 0; i < rxLength; i++) {
                    if (rxBuffer[i] != 10) continue;
                    string line = Encoding.UTF8.GetString(rxBuffer, 0, i);
                    int remain = rxLength - i - 1;
                    if (remain > 0) Buffer.BlockCopy(rxBuffer, i + 1, rxBuffer, 0, remain);
                    rxLength = remain;
                    return line.TrimEnd('\r');
                }
                // The shell may exit while the channel is idle. Do not keep
                // the sharing window open until another key arrives.
                if (done || childExited) return null;
                byte[] buffer = readChunk;
                int read = receive.Transfer(false, buffer, 0, buffer.Length, () => done || childExited);
                if (read == 0) { done = true; return null; }
                int payloadOffset = FrameOffset(buffer, read, readingFragment);
                if (payloadOffset > 0) {
                    uint flags = BitConverter.ToUInt32(buffer, 4);
                    readingFragment = (flags & 2u) == 0;
                }
                int payloadLength = read - payloadOffset;
                if (rxLength + payloadLength > rxBuffer.Length) throw new InvalidDataException("RDP console message too large");
                Buffer.BlockCopy(buffer, payloadOffset, rxBuffer, rxLength, payloadLength);
                rxLength += payloadLength;
            }
        }

        /// <summary>
        /// Windows prefixes data delivered to the server end of a dynamic
        /// virtual channel with an 8-byte CHANNEL_PDU_HEADER (total length,
        /// then FIRST/LAST flags). Accept raw JSON too. Returns the payload
        /// offset, or 0 for raw.
        /// </summary>
        static int FrameOffset(byte[] buffer, int read, bool continuation) {
            if (read < 8) return 0;
            uint total = BitConverter.ToUInt32(buffer, 0);
            uint flags = BitConverter.ToUInt32(buffer, 4);
            if (continuation) return 8;
            if ((flags & 3u) == 0 || total > 16u * 1024u * 1024u) return 0;
            // A complete single chunk has FIRST|LAST and length == payload.
            if ((flags & 3u) == 3u) return total == (uint)(read - 8) ? 8 : 0;
            // A fragmented message starts with '{' after the header.
            return read > 8 && buffer[8] == (byte)'{' ? 8 : 0;
        }

        static string PowerShellPath() {
            string root = Environment.GetEnvironmentVariable("SystemRoot");
            string path = root == null ? null : Path.Combine(root, @"System32\WindowsPowerShell\v1.0\powershell.exe");
            return (path != null && File.Exists(path)) ? path : "powershell.exe";
        }

        static IntPtr UserProfile() {
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return String.IsNullOrEmpty(profile) ? IntPtr.Zero : Marshal.StringToHGlobalUni(profile);
        }

        static void Spawn(string application, string commandLine, short columns, short lines,
                          out IntPtr conpty, out IntPtr inputWrite, out IntPtr outputRead, out IntPtr child) {
            conpty = IntPtr.Zero; inputWrite = IntPtr.Zero; outputRead = IntPtr.Zero; child = IntPtr.Zero;
            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
            sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            sa.bInheritHandle = false;
            IntPtr inRead, inWrite, outRead, outWrite;
            if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot create the ConPTY input pipe");
            if (!SetHandleInformation(inWrite, 1, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot configure the ConPTY input pipe");
            if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot create the ConPTY output pipe");
            if (!SetHandleInformation(outRead, 1, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot configure the ConPTY output pipe");
            IntPtr pty = IntPtr.Zero;
            IntPtr profile = IntPtr.Zero;
            try {
                int hr;
                try { hr = CreatePseudoConsole(new COORD(columns, lines), inRead, outWrite, 0, out pty); }
                catch (EntryPointNotFoundException) { throw new InvalidOperationException("ConPTY requires Windows 10 version 1809 / Windows Server 2019 or newer"); }
                if (hr < 0) throw new InvalidOperationException(String.Format("CreatePseudoConsole failed (HRESULT 0x{0:X8})", hr));
                CloseHandle(inRead); CloseHandle(outWrite);
                inRead = IntPtr.Zero; outWrite = IntPtr.Zero;
                IntPtr attributeSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
                IntPtr attributes = Marshal.AllocHGlobal(attributeSize);
                try {
                    if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref attributeSize))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot initialize the ConPTY attribute list");
                    if (!UpdateProcThreadAttribute(attributes, 0, PSEUDOCONSOLE_ATTRIBUTE, pty, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot attach the ConPTY attribute");
                    STARTUPINFOEX startup = new STARTUPINFOEX();
                    startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                    startup.StartupInfo.dwFlags = (int)STARTF_USESTDHANDLES;
                    startup.StartupInfo.hStdInput = new IntPtr(-1);
                    startup.StartupInfo.hStdOutput = new IntPtr(-1);
                    startup.StartupInfo.hStdError = new IntPtr(-1);
                    startup.lpAttributeList = attributes;
                    PROCESS_INFORMATION process;
                    StringBuilder command = new StringBuilder(commandLine);
                    profile = UserProfile();
                    uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
                    if (!CreateProcessW(application, command, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, profile, ref startup, out process))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot start PowerShell in the ConPTY");
                    CloseHandle(process.hThread);
                    conpty = pty; pty = IntPtr.Zero;
                    inputWrite = inWrite; inWrite = IntPtr.Zero;
                    outputRead = outRead; outRead = IntPtr.Zero;
                    child = process.hProcess;
                } finally {
                    DeleteProcThreadAttributeList(attributes);
                    Marshal.FreeHGlobal(attributes);
                    if (profile != IntPtr.Zero) Marshal.FreeHGlobal(profile);
                }
            } finally {
                if (pty != IntPtr.Zero) ClosePseudoConsole(pty);
                if (inRead != IntPtr.Zero) CloseHandle(inRead);
                if (outWrite != IntPtr.Zero) CloseHandle(outWrite);
                if (inWrite != IntPtr.Zero) CloseHandle(inWrite);
                if (outRead != IntPtr.Zero) CloseHandle(outRead);
            }
        }

        public void Start(string encodedCommand, int columns, int lines) {
            if (input != null || done) return;
            string ps = PowerShellPath();
            StartShell(ps, "\"" + ps + "\" -NoLogo -NoExit -EncodedCommand " + encodedCommand, columns, lines);
        }

        void StartShell(string ps, string command, int columns, int lines) {
            IntPtr conpty, inWrite, outRead, child;
            Spawn(ps, command, (short)Math.Max(1, columns), (short)Math.Max(1, lines), out conpty, out inWrite, out outRead, out child);
            input = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write, 4096, false);
            output = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read, 8192, false);
            hpc = conpty; childProcess = child;
            readerThread = new Thread(ReadOutput); readerThread.IsBackground = true; readerThread.Name = "Nexterm ConPTY reader"; readerThread.Start();
        }

        void ReadOutput() {
            byte[] buffer = new byte[8192];
            try {
                while (true) {
                    int read;
                    try { read = output.Read(buffer, 0, buffer.Length); } catch (Exception) { break; }
                    if (read <= 0) break;
                    for (int offset = 0; offset < read; offset += 512) {
                        int size = Math.Min(512, read - offset);
                        Enqueue("{\"t\":\"o\",\"d\":\"" + Convert.ToBase64String(buffer, offset, size) + "\"}");
                    }
                }
            } catch (Exception) { }
            int code = -1;
            if (childProcess != IntPtr.Zero) {
                if (WaitForSingleObject(childProcess, 5000) == 0) {
                    uint value;
                    if (GetExitCodeProcess(childProcess, out value)) code = unchecked((int)value);
                }
            }
            Enqueue("{\"t\":\"x\",\"c\":" + code + "}");
            childExited = true;
        }

        // Only the main loop writes.
        public void WriteInput(byte[] data) {
            if (done || data == null || data.Length == 0) return;
            if (input == null) throw new InvalidOperationException("PowerShell has not started.");
            input.Write(data, 0, data.Length);
            input.Flush();
        }

        public void Resize(int columns, int lines) {
            if (hpc == IntPtr.Zero) return;
            try { ResizePseudoConsole(hpc, new COORD((short)Math.Max(1, columns), (short)Math.Max(1, lines))); } catch (Exception) { }
        }

        public void Dispose() {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            try { if (!outbound.IsAddingCompleted) outbound.CompleteAdding(); } catch (Exception) { }
            done = true;
            if (writerThread != null && !writerThread.Join(1500)) {
                cancelWrite = true;
                writerThread.Join();
            }
            transmit.Dispose();
            receive.Dispose();
            if (childProcess != IntPtr.Zero && !childExited) {
                TerminateProcess(childProcess, 1);
                WaitForSingleObject(childProcess, 1000);
            }
            if (hpc != IntPtr.Zero) { ClosePseudoConsole(hpc); hpc = IntPtr.Zero; }
            if (readerThread != null) readerThread.Join(3000);
            try { if (input != null) input.Dispose(); } catch (Exception) { }
            try { if (output != null) output.Dispose(); } catch (Exception) { }
            if (childProcess != IntPtr.Zero) { CloseHandle(childProcess); childProcess = IntPtr.Zero; }
            if (channel != IntPtr.Zero) { WTSVirtualChannelClose(channel); channel = IntPtr.Zero; }
        }
    }
}
'@
}
# Only one host per logon session. Two hosts on the same dynamic channel would
# read the same incoming start/input messages (one gets the start command, the
# other the keystrokes), leaving the terminal half-alive with input that only
# sometimes responds. Acquire before opening the channel; a leftover host keeps
# the mutex, so the new attempt tells the user to close the old window instead
# of silently creating a second shell.
$hostMutex = $null
$hostMutexOwned = $false
try {
    $hostMutex = [System.Threading.Mutex]::new($false, 'Local\Nexterm.RdpConPty.Host')
    try { $hostMutexOwned = $hostMutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $hostMutexOwned = $true }
} catch { $hostMutexOwned = $true }
if (-not $hostMutexOwned) {
    Write-Host 'Nexterm RDP PowerShell is already running in this session.'
    Write-Host 'Use its terminal tab, or close that PowerShell window and start again.'
    return
}
$dvc = $null
try {
    # Keep the channel name in sync with desktop/console.rs.
    $dvc = New-Object Nexterm.DvcConPty 'Nexterm::RdpConPty::2'
    Write-Host 'Nexterm | Sharing PowerShell over RDP' -ForegroundColor Cyan
    Write-Host 'Close this window to stop sharing.'
    while (-not $dvc.Done) {
        $line = $dvc.ReadLine()
        if ($dvc.ChildExited) { break }
        if (-not $line) { continue }
        try { $message = $line | ConvertFrom-Json } catch { continue }
        if ($message.t -eq 's') { break }
        switch ($message.t) {
            'i' { $dvc.Start([string]$message.d, [int]$message.c, [int]$message.r) }
            'd' { $dvc.WriteInput([Convert]::FromBase64String([string]$message.d)) }
            'z' { $dvc.Resize([int]$message.c, [int]$message.r) }
        }
    }
} catch {
    if ($dvc -ne $null) {
        try { $dvc.Send((@{ t = 'e'; m = $_.Exception.Message } | ConvertTo-Json -Compress)); Start-Sleep -Milliseconds 500 } catch { }
    }
    throw
} finally {
    if ($dvc -ne $null) { $dvc.Dispose() }
    Write-Host 'Nexterm | PowerShell sharing stopped.'
    if ($hostMutex -ne $null) {
        try { if ($hostMutexOwned) { $hostMutex.ReleaseMutex() } } catch { }
        try { $hostMutex.Dispose() } catch { }
    }
}
