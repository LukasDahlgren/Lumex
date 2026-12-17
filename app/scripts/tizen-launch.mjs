// Some CLI versions return 1 even when the TV reports that it resumed the app.
export function reportedResume(error, appId) {
  if (error.status !== 1 || error.signal || error.code) return false;
  const lines = [error.stdout, error.stderr].join("\n").split(/\r?\n/).map(line => line.trim());
  return lines.includes(`app_id[${appId}] resumed`)
    && lines.includes("Could not launch the null application.")
    && !lines.some(line => line.startsWith("cmd_ret:") && !/^cmd_ret:\s*0$/.test(line))
    && !lines.some(line => /fail|error|terminated|stopped|connection lost/i.test(line));
}

// Parses `sdb devices` for a specific `<ip>:<port>` serial. Only entries in state
// `device` with a real target name (not `<unknown>`) are ready for install/shell.
export function parseSdbDevice(listing, serial) {
  let fallback = null;
  for (const raw of String(listing || "").split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || /^List of devices\b/i.test(trimmed)) continue;
    const match = trimmed.match(/^(\S+)\s+(\S+)(?:\s+(.+))?$/);
    if (!match || match[1] !== serial) continue;
    const state = match[2];
    const target = match[3] ? match[3].trim() : null;
    const ready = state === "device" && Boolean(target) && target !== "<unknown>";
    const entry = { serial: match[1], state, target, ready };
    if (ready) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

export function isSdbConnectionError(error) {
  if (!error || error.code === "ENOENT") return false;
  const text = [error.stdout, error.stderr, error.message].filter(Boolean).join("\n");
  return /\berror:\s*(target not found|device offline|closed)\b|\b(target not found|device not found|device offline|connection lost)\b/i.test(text);
}

function errorDetail(error) {
  return String((error && (error.stderr || error.stdout || error.message)) || "").trim();
}

function formatDeviceHint(device) {
  if (!device) return "did not show up";
  return `showed up as "${device.state}"${device.target ? ` (${device.target})` : ""}`;
}

export function ensureSdbTarget(sdbRun, serial, { log = () => {}, allowReconnect = true } = {}) {
  const tryConnect = () => {
    try {
      return String(sdbRun(["connect", serial], { show: true }) || "");
    } catch (err) {
      return [err.stdout, err.stderr].filter(Boolean).join("\n");
    }
  };
  const readDevice = () => parseSdbDevice(sdbRun(["devices"]), serial);

  const connectOutput = tryConnect();
  let device = readDevice();
  if (device && device.ready) {
    return { target: device.target, reconnected: false };
  }

  // SDB reports "<serial> is already connected" even for stale offline entries without reconnecting.
  if (allowReconnect && (device || /already connected/i.test(connectOutput))) {
    const reason = device ? `${device.state}${device.target ? ` (${device.target})` : ""}` : "not listed";
    log(`TV connection at ${serial} looks stale (${reason}); reconnecting...`);
    try {
      sdbRun(["disconnect", serial], { show: true });
    } catch {
      // Ignore disconnect errors when clearing a stale entry.
    }
    tryConnect();
    device = readDevice();
    if (device && device.ready) {
      return { target: device.target, reconnected: true };
    }
  }

  const err = new Error(
    `The TV at ${serial} ${formatDeviceHint(device)} in "sdb devices". Make sure the TV is awake and Developer Mode is on with this computer's current IP (or run "sdb kill-server" and try again).`
  );
  err.sdbDevice = device;
  throw err;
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

export function prepareTvForInstall(sdbRun, serial, appId, { log = () => {} } = {}) {
  const { target, reconnected } = ensureSdbTarget(sdbRun, serial, { log });
  const shell = (...args) => sdbRun(["-s", serial, "shell", "0", ...args]);
  try {
    closeInstalledApp(shell, appId);
    return target;
  } catch (err) {
    if (!isSdbConnectionError(err)) throw err;
    const detail = errorDetail(err);
    if (reconnected) {
      throw new Error(
        `SDB could not reach ${serial} (${detail}). Make sure the TV is awake and Developer Mode has this computer's current IP (or run "sdb kill-server" and try again).`
      );
    }
    log(`SDB could not reach ${serial} (${detail}); reconnecting...`);
    try {
      sdbRun(["disconnect", serial], { show: true });
    } catch {
      // Ignore disconnect errors when clearing a stale entry.
    }
    const fresh = ensureSdbTarget(sdbRun, serial, { log, allowReconnect: false });
    try {
      closeInstalledApp(shell, appId);
      return fresh.target;
    } catch (retryErr) {
      if (isSdbConnectionError(retryErr)) {
        throw new Error(
          `SDB could not reach ${serial} after reconnecting (${errorDetail(retryErr)}). Make sure the TV is awake and Developer Mode has this computer's current IP (or run "sdb kill-server" and try again).`
        );
      }
      throw retryErr;
    }
  }
}
