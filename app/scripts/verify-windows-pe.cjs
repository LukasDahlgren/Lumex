const fs = require("node:fs");
const path = require("node:path");

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_DLL = 0x2000;
const PE32_PLUS_MAGIC = 0x20b;

const IMAGE_DLLCHARACTERISTICS_HIGH_ENTROPY_VA = 0x0020;
const IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE = 0x0040;
const IMAGE_DLLCHARACTERISTICS_NX_COMPAT = 0x0100;
const IMAGE_DLLCHARACTERISTICS_GUARD_CF = 0x4000;

const IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS = 20;
const IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT = 0x0001;

const IMAGE_LOAD_CONFIG64_GUARD_FLAGS_OFFSET = 0x90;
const IMAGE_LOAD_CONFIG64_MIN_GUARD_SIZE = IMAGE_LOAD_CONFIG64_GUARD_FLAGS_OFFSET + 4;
const IMAGE_GUARD_CF_INSTRUMENTED = 0x00000100;

/**
 * Inspect security-relevant PE32+ headers, Load Configuration GuardFlags, and
 * Extended DLL Characteristics (CETCOMPAT) from a file path or Buffer.
 */
function inspectPeSecurity(fileOrBuffer, label) {
  const name = label || (typeof fileOrBuffer === "string" ? path.basename(fileOrBuffer) : "<buffer>");
  const buf = Buffer.isBuffer(fileOrBuffer) ? fileOrBuffer : fs.readFileSync(fileOrBuffer);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`${name} is not a valid PE image (missing MZ header)`);
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== 0x4550) {
    throw new Error(`${name} is not a valid PE image (missing PE signature)`);
  }

  const machine = buf.readUInt16LE(peOff + 4);
  const numSec = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const characteristics = buf.readUInt16LE(peOff + 22);
  const optOff = peOff + 24;
  if (optSize < 112 || optOff + optSize > buf.length) {
    throw new Error(`${name} has a truncated PE optional header`);
  }

  const magic = buf.readUInt16LE(optOff);
  if (magic !== PE32_PLUS_MAGIC) {
    throw new Error(`${name} is not PE32+ (x64)`);
  }
  const dllCharacteristics = buf.readUInt16LE(optOff + 70);
  const numDataDirs = buf.readUInt32LE(optOff + 108);
  const ddOff = optOff + 112;
  const readDataDir = (index) => {
    const entryOff = ddOff + index * 8;
    if (index >= numDataDirs || entryOff + 8 > optOff + optSize) {
      return { rva: 0, size: 0 };
    }
    return {
      rva: buf.readUInt32LE(entryOff),
      size: buf.readUInt32LE(entryOff + 4),
    };
  };

  const debugDir = readDataDir(6);
  const loadCfgDir = readDataDir(10);

  const secOff = optOff + optSize;
  if (secOff + numSec * 40 > buf.length) {
    throw new Error(`${name} has a truncated PE section table`);
  }
  const sections = [];
  for (let i = 0; i < numSec; i += 1) {
    const o = secOff + i * 40;
    sections.push({
      vs: buf.readUInt32LE(o + 8),
      va: buf.readUInt32LE(o + 12),
      rs: buf.readUInt32LE(o + 16),
      raw: buf.readUInt32LE(o + 20),
    });
  }
  const rvaToOff = (rva) => {
    for (const s of sections) {
      if (rva >= s.va && rva < s.va + Math.max(s.vs, s.rs)) {
        const delta = rva - s.va;
        if (delta < s.rs && s.raw + delta < buf.length) return s.raw + delta;
        return -1;
      }
    }
    return -1;
  };

  let exDllCharacteristics = 0;
  if (debugDir.rva && debugDir.size) {
    const off = rvaToOff(debugDir.rva);
    if (off < 0 || off + debugDir.size > buf.length) {
      throw new Error(`${name}: invalid PE debug directory RVA`);
    }
    for (let i = 0; i + 28 <= debugDir.size; i += 28) {
      const type = buf.readUInt32LE(off + i + 12);
      const sz = buf.readUInt32LE(off + i + 16);
      const rawPtr = buf.readUInt32LE(off + i + 24);
      if (type === IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS && sz >= 4 && rawPtr > 0 && rawPtr + 4 <= buf.length) {
        exDllCharacteristics |= buf.readUInt32LE(rawPtr);
      }
    }
  }

  let loadCfgStructSize = 0;
  let guardFlags = 0;
  if (loadCfgDir.rva && loadCfgDir.size) {
    const off = rvaToOff(loadCfgDir.rva);
    if (off < 0 || off + 4 > buf.length) {
      throw new Error(`${name}: invalid PE load configuration directory RVA`);
    }
    loadCfgStructSize = buf.readUInt32LE(off);
    if (
      // The directory entry can be smaller than the versioned structure. Check its own size and raw section.
      loadCfgStructSize >= IMAGE_LOAD_CONFIG64_MIN_GUARD_SIZE &&
      rvaToOff(loadCfgDir.rva + IMAGE_LOAD_CONFIG64_MIN_GUARD_SIZE - 1) === off + IMAGE_LOAD_CONFIG64_MIN_GUARD_SIZE - 1
    ) {
      guardFlags = buf.readUInt32LE(off + IMAGE_LOAD_CONFIG64_GUARD_FLAGS_OFFSET);
    }
  }

  return {
    machine,
    isX64: machine === IMAGE_FILE_MACHINE_AMD64,
    magic,
    isPe32Plus: magic === PE32_PLUS_MAGIC,
    isDll: Boolean(characteristics & IMAGE_FILE_DLL),
    dllCharacteristics,
    highEntropyVA: Boolean(dllCharacteristics & IMAGE_DLLCHARACTERISTICS_HIGH_ENTROPY_VA),
    dynamicBase: Boolean(dllCharacteristics & IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE),
    nxCompat: Boolean(dllCharacteristics & IMAGE_DLLCHARACTERISTICS_NX_COMPAT),
    guardCF: Boolean(dllCharacteristics & IMAGE_DLLCHARACTERISTICS_GUARD_CF),
    loadCfgSize: loadCfgDir.size,
    loadCfgStructSize,
    guardFlags,
    guardCfInstrumented: Boolean(guardFlags & IMAGE_GUARD_CF_INSTRUMENTED),
    exDllCharacteristics,
    cetCompat: Boolean(exDllCharacteristics & IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT),
  };
}

/**
 * Verify a Lumex-built Windows x64 binary (sandbox launcher, stream plugin,
 * native player, minimal FFmpeg/ffprobe, or sandbox test helper).
 */
function verifyLumexWindowsBinary(fileOrBuffer, options = {}) {
  const label = options.label || (typeof fileOrBuffer === "string" ? path.basename(fileOrBuffer) : "<binary>");
  const info = inspectPeSecurity(fileOrBuffer, label);
  const failures = [];
  if (!info.isX64) failures.push("AMD64 machine type");
  if (options.expectDll === true && !info.isDll) failures.push("IMAGE_FILE_DLL characteristic");
  if (options.expectDll === false && info.isDll) failures.push("executable (non-DLL) image");
  if (!info.dynamicBase) failures.push("DYNAMIC_BASE");
  if (!info.highEntropyVA) failures.push("HIGH_ENTROPY_VA");
  if (!info.nxCompat) failures.push("NX_COMPAT");
  if (!info.guardCF) failures.push("GUARD_CF");
  if (!(info.loadCfgSize > 0)) failures.push("Load Configuration Directory");
  if (!info.guardCfInstrumented) failures.push("LoadConfig IMAGE_GUARD_CF_INSTRUMENTED");
  if (!info.cetCompat) failures.push("CET_COMPAT");
  if (failures.length > 0) {
    throw new Error(`${label} failed Windows PE security verification: missing ${failures.join(", ")}`);
  }
  return info;
}

/**
 * Verify baseline compatibility-safe PE hardening for the pinned third-party
 * Windows libmpv-2.dll without requiring CFG/CETCOMPAT that upstream shinchiro
 * builds currently omit. Returns any absent strict mitigations for reporting.
 */
function verifyThirdPartyLibmpvDll(fileOrBuffer, options = {}) {
  const label = options.label || (typeof fileOrBuffer === "string" ? path.basename(fileOrBuffer) : "libmpv-2.dll");
  const info = inspectPeSecurity(fileOrBuffer, label);
  const failures = [];
  if (!info.isX64) failures.push("AMD64 machine type");
  if (!info.isDll) failures.push("IMAGE_FILE_DLL characteristic");
  if (!info.highEntropyVA) failures.push("HIGH_ENTROPY_VA");
  if (!info.dynamicBase) failures.push("DYNAMIC_BASE");
  if (!info.nxCompat) failures.push("NX_COMPAT");
  if (failures.length > 0) {
    throw new Error(`${label} failed Windows PE baseline verification: missing ${failures.join(", ")}`);
  }

  const missingStrictMitigations = [];
  if (!info.guardCF) missingStrictMitigations.push("GUARD_CF");
  if (!info.guardCfInstrumented) missingStrictMitigations.push("GUARD_CF_INSTRUMENTED");
  if (!info.cetCompat) missingStrictMitigations.push("CET_COMPAT");
  return { info, missingStrictMitigations };
}

/**
 * Verify every Windows native executable/DLL shipped in a packaged Lumex build.
 */
function verifyWindowsBuildBundle(appRoot) {
  const lumexBinaries = [
    { rel: "release-native/LumexPlayerPrototype.exe", expectDll: false },
    { rel: "resources-bin/LumexMediaSandbox.exe", expectDll: false },
    { rel: "resources-bin/LumexMpvStream.dll", expectDll: true },
    { rel: "resources-bin/ffmpeg.exe", expectDll: false },
    { rel: "resources-bin/ffprobe.exe", expectDll: false },
  ];
  const results = {};
  for (const entry of lumexBinaries) {
    const full = path.join(appRoot, entry.rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Windows native bundle file is missing: ${entry.rel}`);
    }
    results[entry.rel] = verifyLumexWindowsBinary(full, { expectDll: entry.expectDll, label: entry.rel });
  }
  const libmpvRel = "resources-libmpv/libmpv-2.dll";
  const libmpvFull = path.join(appRoot, libmpvRel);
  if (!fs.existsSync(libmpvFull)) {
    throw new Error(`Windows native bundle file is missing: ${libmpvRel}`);
  }
  const libmpv = verifyThirdPartyLibmpvDll(libmpvFull, { label: libmpvRel });
  return { lumexBinaries: results, libmpv };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const mode = args[0];
  try {
    if (mode === "--strict") {
      let expectDll;
      let target = args[1];
      if (target === "--dll" || target === "--exe") {
        expectDll = target === "--dll";
        target = args[2];
      }
      if (!target) throw new Error("Usage: verify-windows-pe.cjs --strict [--dll|--exe] <file>");
      verifyLumexWindowsBinary(target, { expectDll });
      console.log(`[windows-pe] Verified strict PE security headers: ${path.basename(target)}`);
    } else if (mode === "--libmpv") {
      const target = args[1];
      if (!target) throw new Error("Usage: verify-windows-pe.cjs --libmpv <libmpv-2.dll>");
      const { missingStrictMitigations } = verifyThirdPartyLibmpvDll(target);
      if (missingStrictMitigations.length > 0) {
        console.log(
          `[windows-pe] Verified baseline PE headers for ${path.basename(target)} (x64 DLL, DYNAMIC_BASE, HIGH_ENTROPY_VA, NX_COMPAT); ` +
          `known third-party gaps: ${missingStrictMitigations.join(", ")} (keeps player on non-strict CFG and CET compatibility mode).`,
        );
      } else {
        console.log(`[windows-pe] Verified full PE security headers for ${path.basename(target)} (strict CFG/CET candidate).`);
      }
    } else if (mode === "--bundle") {
      const target = args[1];
      if (!target) throw new Error("Usage: verify-windows-pe.cjs --bundle <appRoot>");
      const report = verifyWindowsBuildBundle(target);
      const gaps = report.libmpv.missingStrictMitigations;
      console.log(
        `[windows-pe] Verified 5 Lumex Windows binaries (CFG+CETCOMPAT) and libmpv-2.dll baseline` +
        (gaps.length ? ` (known libmpv-2.dll gaps: ${gaps.join(", ")})` : " (full CFG+CETCOMPAT)"),
      );
    } else {
      throw new Error("Usage: verify-windows-pe.cjs (--strict [--dll|--exe] <file> | --libmpv <file> | --bundle <appRoot>)");
    }
  } catch (error) {
    console.error(`[windows-pe] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

module.exports = {
  IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE,
  IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT,
  IMAGE_DLLCHARACTERISTICS_GUARD_CF,
  IMAGE_DLLCHARACTERISTICS_HIGH_ENTROPY_VA,
  IMAGE_DLLCHARACTERISTICS_NX_COMPAT,
  IMAGE_FILE_DLL,
  IMAGE_FILE_MACHINE_AMD64,
  IMAGE_GUARD_CF_INSTRUMENTED,
  PE32_PLUS_MAGIC,
  inspectPeSecurity,
  verifyLumexWindowsBinary,
  verifyThirdPartyLibmpvDll,
  verifyWindowsBuildBundle,
};
