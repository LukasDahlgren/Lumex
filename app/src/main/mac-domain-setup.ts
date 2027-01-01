/**
 * Sets up this Mac to host browser streaming at the owner's own domain: Caddy and the login gateway, as two
 * launchd services with accounts of their own. The plan and the reasons are in docs/plans/mac-domain-hosting.md.
 *
 * Everything that needs no privileges happens here as the user: checking the domain, downloading and building.
 * The result is one archive. A single administrator step copies it to a folder only root can open, checks its
 * SHA-256 and runs the install script from that copy, so nothing can be swapped in between.
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DomainSetupInput, DomainSetupResult, DomainSetupState } from "../shared/types";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { MAC_DOMAIN_ROOT } from "./domain-host-paths";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { BROWSER_SHARE_ARG } from "./browser-share-lifecycle";
import { checkDomainRecord } from "./web-share-access";
import { normalizeCustomDomain } from "./web-share-http";
import { getWebShareManagementClient, type WebShareManagementClient } from "./web-share-management";

const LOGIN_AGENT = "com.lumex.browser-share";
const SERVICE_PLIST = "com.lumex.web-share.gateway.plist";
const STAGE_PREFIX = "lumex-domain-setup-";
/** Go's sources and build files need most of it. All of it is deleted afterwards. */
const BUILD_BYTES = 3 * 1024 ** 3;
const CERTIFICATE_WAIT_MS = 120_000;
/** The formats the Cloudflare module accepts. It would print any other token in its log. */
const TOKEN_RE = /^(?:[A-Za-z0-9_-]{35,50}|cf(?:ut|at)_[A-Za-z0-9_-]{32,256})$/;
const PASSWORD_PROMPT = "Lumex needs an administrator password once, to install the sign-in service for your web address. It runs apart from your account and files.";
const REMOVE_PROMPT = "Lumex needs an administrator password to remove the sign-in service for your web address.";

interface Pins {
  go: { url: string; sha256: string };
  node: { version: string; url: string; sha256: string; binarySha256: string };
  caddy: { version: string; binarySha256: string };
}

/** Readable by everyone on the Mac, so it holds no secrets. */
interface InstalledSetup {
  host?: string;
  caddy?: string;
  node?: string;
}

interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
}

export interface MacDomainSetupDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  /** dist/mac-web-share, made by copy-renderer.mjs. */
  bundleDir?: string;
  /** Where the services are installed. */
  root?: string;
  daemonsDir?: string;
  loginAgentsDir?: string;
  appPath?: string;
  settingsFile?: string;
  tmpDir?: string;
  /** Rejects with the command's error output. */
  run?: (command: string, args: string[], options?: RunOptions) => Promise<void>;
  download?: (url: string, file: string) => Promise<void>;
  freeBytes?: (dir: string) => number;
  checkRecord?: typeof checkDomainRecord;
  management?: () => Pick<WebShareManagementClient, "setPassword">;
  waitForCertificate?: (domain: string) => Promise<boolean>;
}

export interface MacDomainSetup {
  getState(): DomainSetupState;
  /** First setup, repair and update are the same: it is safe to run again. */
  setUp(input: DomainSetupInput): Promise<DomainSetupResult>;
  remove(stopSharing: () => Promise<void>): Promise<DomainSetupResult>;
  setStartsAtLogin(on: boolean): DomainSetupResult;
}

class SetupError extends Error {
  constructor(message: string, readonly needsDetails = false) { super(message); }
}

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const appleScriptString = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const xmlText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The only text that runs as root from outside the checked archive. It is visible in `ps`, so it has no secrets. */
export function adminCommand(archive: string, sha256: string, args: string[]): string {
  return [
    "set -e",
    "umask 077",
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "work=$(mktemp -d /private/var/root/lumex-web-share.XXXXXX)",
    `trap 'rm -rf "\${work:?}"' EXIT`,
    `cp ${shellQuote(archive)} "$work/payload.tar"`,
    `echo "${sha256}  $work/payload.tar" | shasum -a 256 -c - >/dev/null`,
    'mkdir "$work/payload"',
    'tar -xf "$work/payload.tar" -C "$work/payload"',
    `/bin/sh "$work/payload/install.sh" ${args.map(shellQuote).join(" ")}`,
  ].join("\n");
}

export function adminAppleScript(command: string, prompt: string): string {
  return `do shell script ${appleScriptString(command)} with prompt ${appleScriptString(prompt)} with administrator privileges`;
}

/** What went wrong in the administrator step, in words for the Sharing page. */
export function adminErrorMessage(detail: string): string {
  if (/-128\b/.test(detail)) return "Cancelled. Nothing was changed.";
  const code = /lumex-error:([a-z0-9_]+)/.exec(detail)?.[1] ?? "";
  if (code.startsWith("port_")) return `Another program on this Mac already uses port ${code.slice(5)}. Close it and try again.`;
  if (code === "accounts") return "macOS didn't let Lumex create the service's own account. Try again and choose Allow if macOS asks.";
  if (code === "start_failed") return "The sign-in service didn't start. Try again.";
  return "The installation failed. Try again.";
}

/**
 * Starts Lumex hidden with browser streaming on, like the Windows auto-host task. `-n` because macOS may already have
 * reopened Lumex, and `open` then drops the arguments: a second Lumex hands them to the running one and ends.
 */
export function loginAgentPlist(appPath: string): string {
  const args = ["/usr/bin/open", "-ngj", "-a", appPath, "--args", BROWSER_SHARE_ARG];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LOGIN_AGENT}</string>
	<key>ProgramArguments</key>
	<array>
${args.map((arg) => `\t\t<string>${xmlText(arg)}</string>`).join("\n")}
	</array>
	<key>RunAtLoad</key>
	<true/>
</dict>
</plist>
`;
}

function runCommand(command: string, args: string[], { cwd, env, input }: RunOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: env ?? process.env, stdio: ["pipe", "ignore", "pipe"] });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => { errors = (errors + text).slice(-4000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(errors.trim() || `${path.basename(command)} failed`))));
    child.stdin.on("error", () => { /* it ended before reading everything */ });
    child.stdin.end(input ?? "");
  });
}

async function downloadFile(url: string, file: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(file, { mode: 0o600 }));
}

async function fileSha256(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

/**
 * True when this Mac answers at the address with a valid certificate. Loopback is allowed in both access modes, and
 * the gateway serves this file itself: the sign-in page would answer 503 until sharing is turned on.
 */
function addressWorks(domain: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.get({ host: "127.0.0.1", port: 443, servername: domain, headers: { Host: domain }, path: "/assets/login.js", agent: false, timeout: 5_000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function waitForCertificate(domain: string): Promise<boolean> {
  const deadline = Date.now() + CERTIFICATE_WAIT_MS;
  while (!await addressWorks(domain)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return true;
}

/** Relative paths of every file below a folder, sorted. */
function listFiles(dir: string, prefix = ""): string[] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(dir, rel) : [rel];
  }).sort();
}

export function createMacDomainSetup(deps: MacDomainSetupDeps = {}): MacDomainSetup {
  const bundleDir = deps.bundleDir ?? path.join(__dirname, "..", "mac-web-share");
  const root = deps.root ?? MAC_DOMAIN_ROOT;
  const daemonsDir = deps.daemonsDir ?? "/Library/LaunchDaemons";
  const loginAgent = path.join(deps.loginAgentsDir ?? path.join(os.homedir(), "Library", "LaunchAgents"), `${LOGIN_AGENT}.plist`);
  const appPath = deps.appPath ?? path.resolve(process.execPath, "..", "..", "..");
  const settingsFile = () => deps.settingsFile ?? path.join(getDataDir(), "web-share-settings.json");
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  const run = deps.run ?? runCommand;
  const download = deps.download ?? downloadFile;
  const freeBytes = deps.freeBytes ?? ((dir) => { const disk = fs.statfsSync(dir); return disk.bavail * disk.bsize; });
  const management = deps.management ?? getWebShareManagementClient;
  const supported = (deps.platform ?? process.platform) === "darwin" && (deps.arch ?? process.arch) === "arm64"
    && fs.existsSync(path.join(bundleDir, "install.sh"));
  const tokenFile = path.join(root, "shared-auth", "cloudflare-token.txt");

  let step: string | undefined;
  let outdatedCache: { at: number; value: boolean } | undefined;
  let pinsCache: Pins | undefined;
  const pins = () => (pinsCache ??= JSON.parse(fs.readFileSync(path.join(bundleDir, "pins.json"), "utf8")) as Pins);
  const installedSetup = () => readJsonFile<InstalledSetup>(path.join(root, "setup.json"));
  const isInstalled = () => fs.existsSync(path.join(daemonsDir, SERVICE_PLIST));

  /** Compares text as install.sh writes it, and without line endings in case someone copied a file by hand. */
  const library = path.dirname(daemonsDir);
  const sameFile = (bundled: string, installed: string) => {
    try {
      if (bundled.endsWith(".ttf")) return fs.statSync(bundled).size === fs.statSync(installed).size;
      const text = (file: string) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replaceAll("@LIBRARY@", library);
      return text(bundled) === text(installed);
    } catch {
      return false;
    }
  };
  const isOutdated = () => {
    if (outdatedCache && Date.now() - outdatedCache.at < 60_000) return outdatedCache.value;
    const setup = installedSetup();
    const files: Array<[string, string]> = [
      ["service.sb", path.join(root, "service.sb")],
      ...["gateway", "caddy"].map((name) => `com.lumex.web-share.${name}.plist`).map((name): [string, string] => [name, path.join(daemonsDir, name)]),
      ...["Caddyfile", "lumex-boundary.caddy"].map((name): [string, string] => [name, path.join(root, "caddy", "config", name)]),
      ...listFiles(path.join(bundleDir, "gateway")).map((rel): [string, string] => [`gateway/${rel}`, path.join(root, "gateway", "config", rel)]),
    ];
    const value = setup?.caddy !== pins().caddy.binarySha256 || setup?.node !== pins().node.binarySha256
      || files.some(([name, installed]) => !sameFile(path.join(bundleDir, name), installed));
    outdatedCache = { at: Date.now(), value };
    return value;
  };

  const getState = (): DomainSetupState => {
    const installed = supported && isInstalled();
    return {
      supported,
      installed,
      outdated: installed && !step && isOutdated(),
      ...(step ? { step } : {}),
      startsAtLogin: supported && fs.existsSync(loginAgent),
    };
  };

  const verifiedDownload = async (url: string, file: string, sha256: string) => {
    try {
      await download(url, file);
    } catch (err) {
      diagnosticLog("app", `[DomainSetup] Download failed: ${(err as Error).message}`);
      throw new SetupError("A download failed. Check the internet connection and try again.");
    }
    if (await fileSha256(file) !== sha256) throw new SetupError("A download was not the expected file. Try again later.");
  };

  const isPinned = async (name: "caddy" | "node") =>
    installedSetup()?.[name] === pins()[name].binarySha256
    && await fileSha256(path.join(root, "bin", name)).catch(() => "") === pins()[name].binarySha256;

  /** Adds the programs to the payload, unless the installed ones already are the pinned versions. */
  const addPrograms = async (stage: string, payload: string) => {
    const bin = path.join(payload, "bin");
    fs.mkdirSync(bin);
    const [hasCaddy, hasNode] = await Promise.all([isPinned("caddy"), isPinned("node")]);
    if (hasCaddy && hasNode) return;
    if (!hasCaddy && freeBytes(stage) < BUILD_BYTES) throw new SetupError("Free up 3 GB on this Mac first. Almost all of it is given back afterwards.");

    step = "Downloading. This takes a few minutes the first time…";
    const { go, node, caddy } = pins();
    const goArchive = path.join(stage, "go.tar.gz");
    const nodeArchive = path.join(stage, "node.tar.gz");
    await Promise.all([
      hasCaddy ? undefined : verifiedDownload(go.url, goArchive, go.sha256),
      hasNode ? undefined : verifiedDownload(node.url, nodeArchive, node.sha256),
    ]);
    if (!hasNode) {
      await run("/usr/bin/tar", ["-xzf", nodeArchive, "-C", bin, "--strip-components", "2", `node-v${node.version}-darwin-arm64/bin/node`]);
      if (await fileSha256(path.join(bin, "node")) !== node.binarySha256) throw new SetupError("A download was not the expected file. Try again later.");
    }
    if (!hasCaddy) {
      step = "Building the web server. About a minute…";
      await run("/usr/bin/tar", ["-xzf", goArchive, "-C", stage]);
      const source = path.join(stage, "caddy-build");
      copyBundled("caddy-build", source);
      await run(path.join(stage, "go", "bin", "go"), [
        "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags", "-s -w -buildid=", "-o", path.join(bin, "caddy"), ".",
      ], {
        cwd: source,
        // Only these settings: the user's own Go setup must not change the result.
        env: {
          PATH: "/usr/bin:/bin", HOME: stage, TMPDIR: stage, GOENV: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off", CGO_ENABLED: "0",
          GOPATH: path.join(stage, "gopath"), GOCACHE: path.join(stage, "gocache"), GOFLAGS: "-modcacherw", GOPROXY: "https://proxy.golang.org",
        },
      });
      if (await fileSha256(path.join(bin, "caddy")) !== caddy.binarySha256) throw new SetupError("The web server was not built as expected. Try again after updating Lumex.");
    }
  };

  /** Reads and writes instead of cpSync, which can't read folders inside app.asar. */
  const copyBundled = (from: string, to: string) => {
    for (const rel of listFiles(path.join(bundleDir, from))) {
      fs.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true });
      fs.writeFileSync(path.join(to, rel), fs.readFileSync(path.join(bundleDir, from, rel)));
    }
  };

  const asAdministrator = async (stage: string, payload: string, args: string[], prompt: string) => {
    const archive = path.join(stage, "payload.tar");
    await run("/usr/bin/tar", ["-cf", archive, "-C", payload, "."]);
    step = "Waiting for your Mac password…";
    const script = adminAppleScript(adminCommand(archive, await fileSha256(archive), args), prompt);
    try {
      await run("/usr/bin/osascript", ["-"], { input: script });
    } catch (err) {
      const detail = (err as Error).message;
      diagnosticLog("app", `[DomainSetup] Administrator step failed: ${detail.slice(-500)}`);
      throw new SetupError(adminErrorMessage(detail));
    }
  };

  const withStage = async (firstStep: string, job: (stage: string, payload: string) => Promise<string | undefined>): Promise<DomainSetupResult> => {
    if (!supported) return { ok: false, message: "This computer can't be set up from here.", state: getState() };
    if (step) return { ok: false, message: "Lumex is already working on it.", state: getState() };
    step = firstStep;
    let stage = "";
    let message: string | undefined;
    let failure: SetupError | undefined;
    try {
      for (const name of fs.readdirSync(tmpDir)) { // Left behind if Lumex was quit halfway.
        if (name.startsWith(STAGE_PREFIX)) fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
      }
      stage = fs.mkdtempSync(path.join(tmpDir, STAGE_PREFIX)); // Only this user can open it.
      const payload = path.join(stage, "payload");
      fs.mkdirSync(payload);
      message = await job(stage, payload);
    } catch (err) {
      if (!(err instanceof SetupError)) diagnosticLog("app", `[DomainSetup] ${(err as Error).message}`);
      failure = err instanceof SetupError ? err : new SetupError("Something went wrong. Try again.");
    } finally {
      if (stage) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
      step = undefined;
      outdatedCache = undefined;
    }
    if (failure) return { ok: false, message: failure.message, ...(failure.needsDetails ? { needsDetails: true } : {}), state: getState() };
    return { ok: true, ...(message ? { message } : {}), state: getState() };
  };

  const saveSettings = (change: (settings: Record<string, unknown>) => void) => {
    const settings = readJsonFile<Record<string, unknown>>(settingsFile()) ?? {};
    change(settings);
    writeJsonAtomicOrThrow(settingsFile(), settings);
  };

  const readDetails = (input: DomainSetupInput) => {
    const typed = input.domain?.trim().replace(/^https:\/\//i, "").replace(/\/$/, "");
    const domain = normalizeCustomDomain(typed || installedSetup()?.host);
    let token = input.token?.trim() ?? "";
    if (!token) {
      try { token = fs.readFileSync(tokenFile, "utf8").trim(); } catch { /* not set up yet, or by another user */ }
    }
    if (!typed && !domain || !token) throw new SetupError("Enter your web address and Cloudflare token.", true);
    // The last part of a real domain never starts with a digit; the gateway refuses it too.
    if (!domain || domain.split(".").length < 3 || !/\.[a-z][a-z0-9-]*[a-z0-9]$/.test(domain)) {
      throw new SetupError("Use an address below your domain, such as watch.example.com.", true);
    }
    if (!TOKEN_RE.test(token)) throw new SetupError("That doesn't look like a Cloudflare API token.", true);
    return { domain, token };
  };

  const setUp = (input: DomainSetupInput) => withStage("Checking your domain…", async (stage, payload) => {
    const firstTime = !isInstalled();
    const { domain, token } = readDetails(input);
    const password = input.password ?? "";
    if ((firstTime || password) && ([...password].length < 12 || new Set(password.toLowerCase()).size < 5)) {
      throw new SetupError("Choose a viewer password with at least 12 characters.");
    }
    const owner = os.userInfo().username;
    let record: Awaited<ReturnType<typeof checkDomainRecord>>;
    try {
      record = await (deps.checkRecord ?? checkDomainRecord)({ domain, token });
    } catch (err) {
      // A repair with the saved details must also work while Cloudflare can't be reached.
      if (firstTime || input.domain || input.token) throw new SetupError((err as Error).message || "Could not reach Cloudflare.");
      record = { create: null };
    }

    await addPrograms(stage, payload);
    copyBundled("gateway", path.join(payload, "gateway"));
    for (const name of fs.readdirSync(bundleDir)) {
      if (["gateway", "caddy-build", "pins.json"].includes(name)) continue;
      fs.writeFileSync(path.join(payload, name), fs.readFileSync(path.join(bundleDir, name)));
    }
    const setup: InstalledSetup = { host: domain, caddy: pins().caddy.binarySha256, node: pins().node.binarySha256 };
    fs.writeFileSync(path.join(payload, "setup.json"), JSON.stringify(setup));
    fs.writeFileSync(path.join(payload, "host"), domain);
    fs.writeFileSync(path.join(payload, "cloudflare-token"), token, { mode: 0o600 });
    await asAdministrator(stage, payload, ["install", owner], PASSWORD_PROMPT);

    step = "Starting…";
    saveSettings((settings) => {
      settings.customDomain = domain;
      settings.cloudflareTokenFile = tokenFile;
    });
    const notes: string[] = [];
    if (password) {
      const result = await management().setPassword(password);
      if (!result.ok) notes.push(`The viewer password was not saved: ${result.message ?? "the sign-in service didn't answer"}`);
    }
    if (record.create) {
      try {
        await record.create();
      } catch (err) {
        notes.push(`The address could not be added at Cloudflare: ${(err as Error).message}`);
      }
    }
    step = "Getting a certificate. Up to two minutes…";
    if (!await (deps.waitForCertificate ?? waitForCertificate)(domain)) {
      notes.push("There is no certificate for your address yet. If it doesn't open in a few minutes, check that the token can edit DNS for this domain.");
    }
    return notes.join(" ") || undefined;
  });

  const remove = (stopSharing: () => Promise<void>) => withStage("Removing…", async (stage, payload) => {
    fs.writeFileSync(path.join(payload, "install.sh"), fs.readFileSync(path.join(bundleDir, "install.sh")));
    await asAdministrator(stage, payload, ["uninstall"], REMOVE_PROMPT);
    await stopSharing(); // Last, so cancelling the password question really changes nothing.
    fs.rmSync(loginAgent, { force: true });
    saveSettings((settings) => {
      delete settings.customDomain;
      if (settings.cloudflareTokenFile === tokenFile) delete settings.cloudflareTokenFile;
    });
    return undefined;
  });

  const setStartsAtLogin = (on: boolean): DomainSetupResult => {
    if (!supported) return { ok: false, message: "Not available on this computer.", state: getState() };
    try {
      // launchd reads it at the next sign-in, so nothing starts or stops now.
      if (on) {
        fs.mkdirSync(path.dirname(loginAgent), { recursive: true });
        fs.writeFileSync(loginAgent, loginAgentPlist(appPath), { mode: 0o644 });
      } else fs.rmSync(loginAgent, { force: true });
      return { ok: true, state: getState() };
    } catch (err) {
      diagnosticLog("app", `[DomainSetup] Could not change the login item: ${(err as Error).message}`);
      return { ok: false, message: "Could not save that.", state: getState() };
    }
  };

  return { getState, setUp, remove, setStartsAtLogin };
}

let shared: MacDomainSetup | undefined;
export function getMacDomainSetup(): MacDomainSetup {
  return (shared ??= createMacDomainSetup());
}
