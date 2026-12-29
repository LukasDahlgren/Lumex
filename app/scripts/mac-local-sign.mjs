// Creates and reuses a per-machine self-signed Code Signing certificate in a dedicated
// keychain (~/.config/lumex/signing/) for local macOS updates (`update:mac`, `update:mac:remote`).
//
// Ad-hoc signatures (`--sign -`) change the bundle's CDHash on every update, which causes macOS
// Keychain to invalidate "Always Allow" for "Lumex Safe Storage" and prompt for the login password
// again. Signing the outer Lumex.app bundle with a persistent local certificate keeps its
// Designated Requirement (`identifier "com.lukasdahlgren.lumex" and certificate leaf = H"..."`)
// identical across rebuilds and works unattended over headless SSH because the signing keychain
// is separate from `login.keychain-db`.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCAL_SIGN_COMMON_NAME = "Lumex Local Sign";
export const KEYCHAIN_FILENAME = "lumex-local-sign.keychain-db";
export const PASSWORD_FILENAME = "keychain.pass";
export const CERT_FILENAME = "lumex-local-sign.crt";

export function defaultLocalSignDir() {
  if (process.env.LUMEX_MAC_SIGN_DIR) {
    return path.resolve(process.env.LUMEX_MAC_SIGN_DIR);
  }
  return path.join(os.homedir(), ".config", "lumex", "signing");
}

/**
 * Extracts the 40-hex SHA-1 hash for `commonName` from `security find-identity` output.
 * Parses `Matching identities` (including self-signed certs marked `CSSMERR_TP_NOT_TRUSTED`).
 */
export function parseSigningIdentityHash(output, commonName = DEFAULT_LOCAL_SIGN_COMMON_NAME) {
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line);
    if (match && match[2] === commonName) {
      return match[1].toUpperCase();
    }
  }
  return null;
}

/**
 * Resolves the signing mode from environment overrides without touching the filesystem.
 * - `LUMEX_MAC_SIGN_IDENTITY=-` forces ad-hoc signing.
 * - Any other non-empty `LUMEX_MAC_SIGN_IDENTITY` uses that identity (+ optional `LUMEX_MAC_SIGN_KEYCHAIN`).
 * - Otherwise uses the persistent local self-signed keychain.
 */
export function resolveMacSignConfig(env = process.env) {
  const rawIdentity = (env.LUMEX_MAC_SIGN_IDENTITY ?? "").trim();
  if (rawIdentity === "-") {
    return { mode: "adhoc", identity: "-" };
  }
  if (rawIdentity) {
    const keychain = (env.LUMEX_MAC_SIGN_KEYCHAIN ?? "").trim() || null;
    return { mode: "custom", identity: rawIdentity, keychain };
  }
  return { mode: "local" };
}

function runQuiet(command, args, failureMessage) {
  try {
    return execFileSync(command, args, { stdio: "pipe", encoding: "utf8" });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    // Never include command argv (may carry the keychain password) in thrown errors.
    throw new Error(stderr ? `${failureMessage}: ${stderr}` : failureMessage);
  }
}

function findIdentityInKeychain(keychainPath, commonName) {
  const out = runQuiet(
    "/usr/bin/security",
    ["find-identity", "-p", "codesigning", keychainPath],
    `Failed to inspect signing keychain ${keychainPath}`,
  );
  return parseSigningIdentityHash(out, commonName);
}

function unlockKeychain(keychainPath, password) {
  runQuiet(
    "/usr/bin/security",
    ["unlock-keychain", "-p", password, keychainPath],
    `Failed to unlock signing keychain ${keychainPath}`,
  );
}

/**
 * Ensures the persistent self-signed Code Signing identity exists in `dir` and returns it.
 * Never silently regenerates an existing broken keychain, because changing the certificate
 * would silently invalidate Keychain "Always Allow" grants.
 */
export function ensureLocalSigningIdentity({
  dir = defaultLocalSignDir(),
  commonName = DEFAULT_LOCAL_SIGN_COMMON_NAME,
} = {}) {
  if (process.platform !== "darwin") {
    throw new Error("Local macOS code signing is only supported on macOS.");
  }

  const keychainPath = path.join(dir, KEYCHAIN_FILENAME);
  const passPath = path.join(dir, PASSWORD_FILENAME);
  const certPath = path.join(dir, CERT_FILENAME);

  const hasKeychain = existsSync(keychainPath);
  const hasPass = existsSync(passPath);

  if (hasKeychain || hasPass) {
    if (!hasKeychain || !hasPass) {
      throw new Error(
        `Incomplete local signing state in ${dir} (expected both ${KEYCHAIN_FILENAME} and ${PASSWORD_FILENAME}). `
        + `Remove ${dir} to generate a fresh certificate (you will need to click "Always Allow" once afterwards).`,
      );
    }
    const password = readFileSync(passPath, "utf8").trim();
    if (!password) {
      throw new Error(`Empty signing keychain password in ${passPath}.`);
    }
    unlockKeychain(keychainPath, password);
    const identity = findIdentityInKeychain(keychainPath, commonName);
    if (!identity) {
      throw new Error(
        `Signing keychain ${keychainPath} does not contain a code-signing identity named "${commonName}". `
        + `Remove ${dir} to regenerate it.`,
      );
    }
    return { identity, commonName, keychain: keychainPath, certPath, created: false };
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const password = randomBytes(32).toString("hex");
  const stage = mkdtempSync(path.join(os.tmpdir(), "lumex-local-sign-"));
  try {
    const configPath = path.join(stage, "cert.cnf");
    const keyPath = path.join(stage, "key.pem");
    const tmpCertPath = path.join(stage, "cert.pem");
    const p12Path = path.join(stage, "cert.p12");
    const tmpPassFile = path.join(stage, "p12.pass");

    writeFileSync(
      configPath,
      [
        "[req]",
        "distinguished_name = dn",
        "x509_extensions = ext",
        "prompt = no",
        "",
        "[dn]",
        `CN = ${commonName}`,
        "",
        "[ext]",
        "basicConstraints = critical, CA:FALSE",
        "keyUsage = critical, digitalSignature",
        "extendedKeyUsage = critical, codeSigning",
        "subjectKeyIdentifier = hash",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    writeFileSync(tmpPassFile, `${password}\n`, { mode: 0o600 });

    runQuiet(
      "/usr/bin/openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "7300",
        "-keyout", keyPath, "-out", tmpCertPath, "-config", configPath,
      ],
      "Failed to generate self-signed Code Signing certificate",
    );
    runQuiet(
      "/usr/bin/openssl",
      [
        "pkcs12", "-export",
        "-inkey", keyPath, "-in", tmpCertPath,
        "-passout", `file:${tmpPassFile}`,
        "-out", p12Path,
      ],
      "Failed to export Code Signing certificate to PKCS#12",
    );

    runQuiet("/usr/bin/security", ["create-keychain", "-p", password, keychainPath], `Failed to create ${keychainPath}`);
    chmodSync(keychainPath, 0o600);
    // No timeout or lock-on-sleep flags so headless SSH patches can sign reliably.
    runQuiet("/usr/bin/security", ["set-keychain-settings", keychainPath], `Failed to configure ${keychainPath}`);
    unlockKeychain(keychainPath, password);
    runQuiet(
      "/usr/bin/security",
      ["import", p12Path, "-k", keychainPath, "-P", password, "-T", "/usr/bin/codesign"],
      `Failed to import signing identity into ${keychainPath}`,
    );
    runQuiet(
      "/usr/bin/security",
      ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychainPath],
      `Failed to authorize codesign on ${keychainPath}`,
    );

    writeFileSync(passPath, `${password}\n`, { mode: 0o600 });
    chmodSync(passPath, 0o600);
    copyFileSync(tmpCertPath, certPath);
    chmodSync(certPath, 0o644);
  } catch (error) {
    rmSync(keychainPath, { force: true });
    rmSync(passPath, { force: true });
    rmSync(certPath, { force: true });
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const identity = findIdentityInKeychain(keychainPath, commonName);
  if (!identity) {
    throw new Error(`Created ${keychainPath}, but could not find signing identity "${commonName}" inside it.`);
  }
  return { identity, commonName, keychain: keychainPath, certPath, created: true };
}

/**
 * Signs the outer macOS `.app` bundle with hardened runtime while preserving its
 * identifier and entitlements. Uses the persistent local self-signed identity by default
 * so macOS Keychain ("Always Allow") survives updates without prompts.
 */
export function signMacAppBundle(appPath, options = {}) {
  const config = resolveMacSignConfig(options.env ?? process.env);

  if (config.mode === "adhoc") {
    runQuiet(
      "/usr/bin/codesign",
      ["--force", "--sign", "-", "--options", "runtime", "--preserve-metadata=identifier,entitlements", appPath],
      `Ad-hoc codesign failed for ${appPath}`,
    );
    return { mode: "adhoc", identity: "-" };
  }

  if (config.mode === "custom") {
    const args = ["--force", "--sign", config.identity];
    if (config.keychain) args.push("--keychain", config.keychain);
    args.push("--options", "runtime", "--preserve-metadata=identifier,entitlements", appPath);
    runQuiet("/usr/bin/codesign", args, `codesign failed for ${appPath} with identity "${config.identity}"`);
    return { mode: "custom", identity: config.identity, keychain: config.keychain };
  }

  const local = ensureLocalSigningIdentity({
    dir: options.dir,
    commonName: options.commonName,
  });
  runQuiet(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign", local.identity,
      "--keychain", local.keychain,
      "--options", "runtime",
      "--timestamp=none",
      "--preserve-metadata=identifier,entitlements",
      appPath,
    ],
    `Local codesign failed for ${appPath}`,
  );
  return { mode: "local", ...local };
}
