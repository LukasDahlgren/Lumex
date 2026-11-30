import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Node's Windows ChildProcess API only supports signals that terminate the process.
const windowsProcessControl = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class TransferProcess {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeWaitHandle OpenProcess(uint access, bool inherit, int id);

    [DllImport("ntdll.dll")]
    public static extern int NtSuspendProcess(SafeWaitHandle process);

    [DllImport("ntdll.dll")]
    public static extern int NtResumeProcess(SafeWaitHandle process);
}
'@

$handle = [TransferProcess]::OpenProcess(0x0800, $false, $env:GWATCH_TRANSFER_PID)
try {
    if ($handle.IsInvalid) { throw 'Could not open transfer process.' }

    # Keep the handle open while verifying the process and changing its state.
    $transfer = Get-CimInstance Win32_Process -Filter "ProcessId = $env:GWATCH_TRANSFER_PID"
    $address = [regex]::Escape($env:GWATCH_TRANSFER_RC_ADDR)
    $addressArg = '(?:^|\s)--rc-addr\s+"?' + $address + '"?(?:\s|$)'
    if (!$transfer -or $transfer.ParentProcessId -ne $env:GWATCH_TRANSFER_PARENT_PID -or
        $transfer.CommandLine -notmatch $addressArg) {
        throw 'Transfer process is no longer running.'
    }

    if ($env:GWATCH_TRANSFER_PAUSE -eq '1') {
        $status = [TransferProcess]::NtSuspendProcess($handle)
    } else {
        $status = [TransferProcess]::NtResumeProcess($handle)
    }
    if ($status -ne 0) { throw "Process control failed (NTSTATUS $status)." }
} finally {
    $handle.Dispose()
}
`;

export async function setTransferProcessPaused(
  proc: ChildProcess,
  rcAddr: string,
  paused: boolean,
): Promise<void> {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
    throw new Error("Transfer process is no longer running.");
  }

  if (process.platform !== "win32") {
    process.kill(proc.pid, paused ? "SIGSTOP" : "SIGCONT");
    return;
  }

  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32",
    "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = Buffer.from(windowsProcessControl, "utf16le").toString("base64");
  await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], {
    windowsHide: true,
    env: {
      ...process.env,
      GWATCH_TRANSFER_PID: String(proc.pid),
      GWATCH_TRANSFER_PARENT_PID: String(process.pid),
      GWATCH_TRANSFER_RC_ADDR: rcAddr,
      GWATCH_TRANSFER_PAUSE: paused ? "1" : "0",
    },
  });
}
