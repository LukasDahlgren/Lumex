// Some CLI versions return 1 even when the TV reports that it resumed the app.
export function reportedResume(error, appId) {
  if (error.status !== 1 || error.signal || error.code) return false;
  const lines = [error.stdout, error.stderr].join("\n").split(/\r?\n/).map(line => line.trim());
  return lines.includes(`app_id[${appId}] resumed`)
    && lines.includes("Could not launch the null application.")
    && !lines.some(line => line.startsWith("cmd_ret:") && !/^cmd_ret:\s*0$/.test(line))
    && !lines.some(line => /fail|error|terminated|stopped|connection lost/i.test(line));
}

// Retail TV firmware can exit zero even when the package manager reports failure.
export function closeInstalledApp(sdbShell, appId) {
  const apps = sdbShell("applist");
  if (!apps.includes(`'${appId}'`)) {
    if (!/^\s*'[^']+'\s+'[^']+'/m.test(apps) && apps.trim()) {
      throw new Error("Could not read the TV's installed apps: " + apps.trim());
    }
    return;
  }
  const packageId = appId.split(".")[0];
  const result = sdbShell("kill", packageId);
  const lines = result.trim().split(/\r?\n/).map(line => line.trim());
  if (![ `Pkgid: ${packageId} is Terminated`, `Pkgid: ${packageId} is already Terminated` ].includes(lines[0])
      || lines.slice(1).some(line => !/^spend time for pkgcmd is \[\d+\]ms$/.test(line))) {
    throw new Error("Could not confirm Lumex closed on the TV: " + result.trim());
  }
}
