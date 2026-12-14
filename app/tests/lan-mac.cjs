const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const {
  arpCommandFor,
  createMacResolver,
  isApprovedFor,
  isBlockedFor,
  isMacChangedFor,
  learnMissingMac,
  normalizeMac,
  parseArpOutput,
} = require(path.join(dist, "main/lan-mac.js"));

// Captured shapes of `ARP.EXE -a <ip>` on Windows 11 (English and German UI) and `arp -n <ip>` on macOS 15.
const WINDOWS_EN = [
  "",
  "Interface: 192.168.1.10 --- 0x12",
  "  Internet Address      Physical Address      Type",
  "  192.168.1.20          3c-22-fb-01-0a-ff     dynamic   ",
  "",
].join("\r\n");
const WINDOWS_DE = [
  "",
  "Schnittstelle: 192.168.1.10 --- 0x12",
  "  Internetadresse       Physische Adresse     Typ",
  "  192.168.1.20          3C-22-FB-01-0A-FF     dynamisch ",
  "",
].join("\r\n");
const WINDOWS_TWO_INTERFACES = [
  "Interface: 10.0.0.5 --- 0x9",
  "  Internet Address      Physical Address      Type",
  "  10.0.0.1              aa-bb-cc-dd-ee-01     dynamic",
  "  10.0.0.255            ff-ff-ff-ff-ff-ff     static",
  "Interface: 192.168.1.10 --- 0x12",
  "  Internet Address      Physical Address      Type",
  "  192.168.1.2           aa-bb-cc-dd-ee-02     dynamic",
  "  192.168.1.20          aa-bb-cc-dd-ee-20     dynamic",
].join("\r\n");
const WINDOWS_NONE = "No ARP Entries Found.\r\n";
const MAC_OS = "? (192.168.1.20) at 3c:22:fb:1:a:ff on en0 ifscope [ethernet]\n";
const MAC_OS_INCOMPLETE = "? (192.168.1.20) at (incomplete) on en0 ifscope [ethernet]\n";
const MAC_OS_NONE = "192.168.1.20 (192.168.1.20) -- no entry\n";
const LINUX = [
  "Address                  HWtype  HWaddress           Flags Mask            Iface",
  "192.168.1.20             ether   3c:22:fb:01:0a:ff   C                     eth0",
].join("\n");

test("MACs are normalized; broadcast, zero, multicast and junk are rejected", () => {
  assert.equal(normalizeMac("3C-22-FB-01-0A-FF"), "3c:22:fb:01:0a:ff");
  assert.equal(normalizeMac("3c:22:fb:1:a:ff"), "3c:22:fb:01:0a:ff", "macOS drops leading zeros");
  assert.equal(normalizeMac("ff-ff-ff-ff-ff-ff"), null);
  assert.equal(normalizeMac("00:00:00:00:00:00"), null);
  assert.equal(normalizeMac("01:00:5e:00:00:fb"), null, "multicast");
  assert.equal(normalizeMac("3c:22-fb:01:0a:ff"), null, "mixed separators");
  assert.equal(normalizeMac("3c:22:fb:01:0a"), null);
  assert.equal(normalizeMac("(incomplete)"), null);
  assert.equal(normalizeMac(42), null);
});

test("ARP output is parsed on Windows (any UI language), macOS and Linux", () => {
  const want = "3c:22:fb:01:0a:ff";
  assert.equal(parseArpOutput(WINDOWS_EN, "192.168.1.20"), want);
  assert.equal(parseArpOutput(WINDOWS_DE, "192.168.1.20"), want);
  assert.equal(parseArpOutput(MAC_OS, "192.168.1.20"), want);
  assert.equal(parseArpOutput(LINUX, "192.168.1.20"), want);
  assert.equal(parseArpOutput(WINDOWS_TWO_INTERFACES, "192.168.1.20"), "aa:bb:cc:dd:ee:20");
  assert.equal(parseArpOutput(WINDOWS_TWO_INTERFACES, "192.168.1.2"), "aa:bb:cc:dd:ee:02", "no prefix match on 192.168.1.20");
  assert.equal(parseArpOutput(WINDOWS_TWO_INTERFACES, "10.0.0.255"), null, "broadcast row");
  assert.equal(parseArpOutput(WINDOWS_NONE, "192.168.1.20"), null);
  assert.equal(parseArpOutput(MAC_OS_INCOMPLETE, "192.168.1.20"), null);
  assert.equal(parseArpOutput(MAC_OS_NONE, "192.168.1.20"), null);
  assert.equal(parseArpOutput(WINDOWS_EN, "192.168.1.2"), null, "the interface line is not a client row");
  assert.equal(parseArpOutput(WINDOWS_EN, "not-an-ip"), null);
});

test("ARP commands use absolute paths per platform and only take a plain IPv4 argument", () => {
  assert.deepEqual(arpCommandFor("192.168.1.20", "win32", { SystemRoot: "D:\\Win" }), {
    command: "D:\\Win\\System32\\ARP.EXE", args: ["-a", "192.168.1.20"],
  });
  assert.deepEqual(arpCommandFor("192.168.1.20", "win32", {}).command, "C:\\Windows\\System32\\ARP.EXE");
  assert.deepEqual(arpCommandFor("192.168.1.20", "darwin"), { command: "/usr/sbin/arp", args: ["-n", "192.168.1.20"] });
  assert.equal(arpCommandFor("192.168.1.20; rm -rf /", "darwin"), null);
  assert.equal(arpCommandFor("-a", "win32"), null);
  assert.equal(arpCommandFor("::1", "darwin"), null);
  assert.equal(arpCommandFor("192.168.1.20", "freebsd"), null);
});

test("the resolver caches per IP, shares concurrent lookups and treats failures as unknown", async () => {
  let t = 0;
  const runs = [];
  const resolve = createMacResolver({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows" },
    now: () => t,
    ttlMs: 1000,
    run: async (cmd) => {
      runs.push(cmd.args[1]);
      if (cmd.args[1] === "192.168.1.66") throw new Error("spawn ENOENT");
      return WINDOWS_EN;
    },
  });
  const [a, b] = await Promise.all([resolve("192.168.1.20"), resolve("192.168.1.20")]);
  assert.equal(a, "3c:22:fb:01:0a:ff");
  assert.equal(b, a);
  assert.equal(runs.length, 1, "concurrent lookups share one ARP run");
  await resolve("192.168.1.20");
  assert.equal(runs.length, 1, "cached");
  t = 1001;
  await resolve("192.168.1.20");
  assert.equal(runs.length, 2, "re-read after the TTL");
  assert.equal(await resolve("192.168.1.66"), null);
  assert.equal(await resolve("bogus"), null);
  assert.equal(runs.includes("bogus"), false);
  resolve.clear();
  await resolve("192.168.1.20");
  assert.equal(runs.length, 4);
});

test("approvals are bound to the MAC; a different device on the same IP is asked again", () => {
  const tv = "3c:22:fb:01:0a:ff";
  const other = "aa:bb:cc:dd:ee:ff";
  const allowed = [{ ip: "192.168.1.20", mac: tv }, { ip: "192.168.1.30" }];
  assert.equal(isApprovedFor(allowed, "192.168.1.20", tv), true);
  assert.equal(isApprovedFor(allowed, "192.168.1.20", other), false);
  assert.equal(isMacChangedFor(allowed, "192.168.1.20", other), true);
  assert.equal(isMacChangedFor(allowed, "192.168.1.20", tv), false);
  assert.equal(isApprovedFor(allowed, "192.168.1.21", tv), false, "the MAC alone does not approve another IP");
  // Unknown MAC (no ARP entry or ARP unavailable) falls back to the IP, as before MAC binding.
  assert.equal(isApprovedFor(allowed, "192.168.1.20", null), true);
  assert.equal(isMacChangedFor(allowed, "192.168.1.20", null), false);
  // Legacy approvals without a MAC match any MAC once, then learn it.
  assert.equal(isApprovedFor(allowed, "192.168.1.30", other), true);
  const learned = learnMissingMac(allowed, "192.168.1.30", other);
  assert.deepEqual(learned, [{ ip: "192.168.1.20", mac: tv }, { ip: "192.168.1.30", mac: other }]);
  assert.equal(isApprovedFor(learned, "192.168.1.30", tv), false);
  assert.equal(learnMissingMac(learned, "192.168.1.30", other), null, "nothing left to learn");
  assert.equal(learnMissingMac(allowed, "192.168.1.30", null), null);
});

test("blocks hold for the IP and for the MAC on any IP", () => {
  const blocked = [{ ip: "192.168.1.40", mac: "aa:bb:cc:dd:ee:ff" }, { ip: "192.168.1.41" }];
  assert.equal(isBlockedFor(blocked, "192.168.1.40", null), true);
  assert.equal(isBlockedFor(blocked, "192.168.1.40", "11:22:33:44:55:66"), true);
  assert.equal(isBlockedFor(blocked, "192.168.1.99", "aa:bb:cc:dd:ee:ff"), true, "moved to another IP");
  assert.equal(isBlockedFor(blocked, "192.168.1.41", "aa:bb:cc:dd:ee:00"), true);
  assert.equal(isBlockedFor(blocked, "192.168.1.99", null), false);
});

test("a missing ARP binary resolves to unknown instead of throwing", async () => {
  const resolve = createMacResolver({ platform: "darwin", run: undefined, timeoutMs: 500 });
  const realArpMissing = !require("node:fs").existsSync("/usr/sbin/arp");
  const mac = await resolve("192.168.254.254");
  if (realArpMissing) assert.equal(mac, null);
  else assert.ok(mac === null || typeof mac === "string");
});
