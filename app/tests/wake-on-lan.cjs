const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { test } = require("node:test");
const { broadcastAddress, lanMacs, magicPacket, sendMagicPackets } = require("../dist/main/wake-on-lan");
const { privateLanInterfaces } = require("../dist/main/lan-network");

const MAC = "3c:22:fb:01:0a:ff";

test("a magic packet is six 0xff bytes and the address sixteen times", () => {
  const packet = magicPacket(MAC);
  assert.equal(packet.length, 102);
  assert.equal(packet.toString("hex"), "ff".repeat(6) + "3c22fb010aff".repeat(16));
});

test("the broadcast address follows the network mask", () => {
  assert.equal(broadcastAddress({ address: "192.168.1.20", netmask: "255.255.255.0" }), "192.168.1.255");
  assert.equal(broadcastAddress({ address: "10.0.5.20", netmask: "255.255.252.0" }), "10.0.7.255");
  assert.equal(broadcastAddress({ address: "10.0.5.20", netmask: "" }), null);
});

test("only home network adapters are offered, Ethernet and Wi-Fi first", () => {
  const entry = (address, mac, extra = {}) => [{ address, netmask: "255.255.255.0", family: "IPv4", mac, internal: false, ...extra }];
  const lans = privateLanInterfaces({
    lo0: entry("127.0.0.1", "00:00:00:00:00:00", { internal: true }),
    utun4: entry("10.9.0.2", "02:00:00:00:00:01"),
    "vEthernet (WSL)": entry("172.20.0.1", "00:15:5d:00:00:01"),
    "USB LAN": entry("192.168.1.30", "3c:22:fb:01:0a:aa"),
    Ethernet: entry("192.168.1.20", "3C-22-FB-01-0A-FF"),
    Public: entry("8.8.8.8", "3c:22:fb:01:0a:fe"),
  });
  assert.deepEqual(lans.map((l) => l.address), ["192.168.1.20", "192.168.1.30"]);
  assert.deepEqual(lanMacs(lans), [MAC, "3c:22:fb:01:0a:aa"]);
  assert.deepEqual(lanMacs([]), []);
});

test("the packet goes out, and having no network or address is reported", async (t) => {
  const socket = dgram.createSocket("udp4");
  t.after(() => socket.close());
  await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const received = new Promise((resolve) => socket.once("message", resolve));
  // A mask without host bits makes the "broadcast" address the loopback address itself.
  const loopback = [{ address: "127.0.0.1", netmask: "255.255.255.255", mac: MAC }];
  assert.equal(await sendMagicPackets([MAC], loopback, socket.address().port), true);
  assert.deepEqual(await received, magicPacket(MAC));
  assert.equal(await sendMagicPackets([MAC], []), false);
  assert.equal(await sendMagicPackets(["nonsense"], loopback), false);
});
