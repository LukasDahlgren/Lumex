import path from "node:path";

/**
 * Full path of a Windows system program. Windows looks in the working folder before System32 when
 * a program is started by bare name, so a planted copy there would run instead.
 */
export function system32(...parts: string[]): string {
  return path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);
}

export function windowsPowerShell(): string {
  return system32("WindowsPowerShell", "v1.0", "powershell.exe");
}
