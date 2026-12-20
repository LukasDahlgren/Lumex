// Web Sharing host & mDNS unit tests (headless, no real network I/O).
// Runs against compiled output: LUMEX_DIST_MAIN (dir containing web-share-mdns.js) or ../dist/main.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, after } = require("node:test");

// A private build dir outside app/ cannot resolve app/node_modules (electron) on its own.
const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const mdns = require(path.join(distMain, "web-share-mdns.js"));
const host = require(path.join(distMain, "web-share-host.js"));
const ws = require(path.join(distMain, "web-share.js"));
const hostRcloneStreamServer = require(path.join(distMain, "rclone", "stream-server.js"));
const hostRclonePrefetch = require(path.join(distMain, "rclone", "prefetch.js"));
const hostRcloneProxy = require(path.join(distMain, "rclone", "proxy.js"));

const {
  MDNS_MULTICAST_ADDR,
  MDNS_PORT,
  MAX_MDNS_PACKET_BYTES,
  DNS_TYPE,
  DNS_CLASS,
  isRfc1918Ipv4,
  candidateHostName,
  encodeDnsName,
  decodeDnsName,
  buildMdnsPacket,
  parseMdnsPacket,
  startWebShareMdns,
} = mdns;

const {
  applyShareRestrictions,
  extractBoundEndpoint,
  findCachedPosterFile,
  posterFileStem,
  readCachedPosterFile,
  sniffPosterImageType,
  verifyLocalVideoHeader,
  verifyStreamVideoHeader,
  withMdnsUrl,
} = host;

// ---------- Fake UDP socket & deterministic fake clock ----------

class FakeMdnsSocket extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.bound = null;
    this.memberships = [];
    this.droppedMemberships = [];
    this.multicastInterface = null;
    this.multicastTtl = null;
    this.multicastLoopback = null;
    this.sent = [];
    this.closed = false;
  }

  bind(port, address) {
    this.bound = { port, address };
    queueMicrotask(() => {
      if (this.opts.bindError) {
        this.emit("error", this.opts.bindError);
      } else {
        this.emit("listening");
      }
    });
  }

  addMembership(multicastAddress, multicastInterface) {
    if (this.opts.membershipError) throw this.opts.membershipError;
    this.memberships.push({ multicastAddress, multicastInterface });
  }

  dropMembership(multicastAddress, multicastInterface) {
    this.droppedMemberships.push({ multicastAddress, multicastInterface });
  }

  setMulticastInterface(iface) {
    this.multicastInterface = iface;
  }

  setMulticastTTL(ttl) {
    this.multicastTtl = ttl;
  }

  setMulticastLoopback(flag) {
    this.multicastLoopback = flag;
  }

  send(msg, port, address, callback) {
    const entry = { msg: Buffer.from(msg), port, address, packet: parseMdnsPacket(Buffer.from(msg)) };
    this.sent.push(entry);
    this.opts.onSend?.(entry, this);
    if (callback) queueMicrotask(() => callback(null));
  }

  receive(msg, address, port = MDNS_PORT) {
    this.emit("message", Buffer.from(msg), { address, port });
  }

  close(callback) {
    this.closed = true;
    if (callback) queueMicrotask(() => callback());
  }

  unref() {}
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    get now() { return now; },
    get pendingCount() { return timers.size; },
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
            earliest = t;
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        now = earliest.at;
        earliest.fn();
        await flushMicrotasks();
      }
      now = target;
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// ---------- mDNS packet build/parse round-trip ----------

test("mDNS packet build/parse round-trip covers queries, A/PTR/SRV/TXT, cache-flush and goodbye", () => {
  const query = buildMdnsPacket({
    id: 0,
    isResponse: false,
    questions: [
      { name: "lumex.local", type: DNS_TYPE.A, qclass: DNS_CLASS.IN, unicastResponse: true },
      { name: "_http._tcp.local", type: DNS_TYPE.PTR, qclass: DNS_CLASS.IN, unicastResponse: false },
    ],
  });
  const parsedQuery = parseMdnsPacket(query);
  assert.ok(parsedQuery);
  assert.equal(parsedQuery.id, 0);
  assert.equal(parsedQuery.isResponse, false);
  assert.equal(parsedQuery.questions.length, 2);
  assert.deepEqual(parsedQuery.questions[0], {
    name: "lumex.local",
    type: DNS_TYPE.A,
    qclass: DNS_CLASS.IN,
    unicastResponse: true,
  });
  assert.deepEqual(parsedQuery.questions[1], {
    name: "_http._tcp.local",
    type: DNS_TYPE.PTR,
    qclass: DNS_CLASS.IN,
    unicastResponse: false,
  });

  const response = buildMdnsPacket({
    id: 0,
    isResponse: true,
    authoritative: true,
    answers: [
      { name: "lumex.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 120, address: "192.168.1.42" },
      { name: "_http._tcp.local", type: DNS_TYPE.PTR, rclass: DNS_CLASS.IN, cacheFlush: false, ttl: 120, target: "Lumex._http._tcp.local" },
      { name: "Lumex._http._tcp.local", type: DNS_TYPE.SRV, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 120, priority: 0, weight: 0, port: 47100, target: "lumex.local" },
      { name: "Lumex._http._tcp.local", type: DNS_TYPE.TXT, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 120, txt: ["path=/"] },
    ],
  });
  const parsedResp = parseMdnsPacket(response);
  assert.ok(parsedResp);
  assert.equal(parsedResp.isResponse, true);
  assert.equal(parsedResp.authoritative, true);
  assert.equal(parsedResp.answers.length, 4);
  assert.equal(parsedResp.answers[0].address, "192.168.1.42");
  assert.equal(parsedResp.answers[0].cacheFlush, true);
  assert.equal(parsedResp.answers[0].ttl, 120);
  assert.equal(parsedResp.answers[1].target, "Lumex._http._tcp.local");
  assert.equal(parsedResp.answers[1].cacheFlush, false);
  assert.equal(parsedResp.answers[2].port, 47100);
  assert.equal(parsedResp.answers[2].target, "lumex.local");
  assert.equal(parsedResp.answers[2].cacheFlush, true);
  assert.deepEqual(parsedResp.answers[3].txt, ["path=/"]);

  // Goodbye packet (TTL 0) round-trips with ttl === 0.
  const goodbye = parseMdnsPacket(buildMdnsPacket({
    isResponse: true,
    authoritative: true,
    answers: [{ name: "lumex.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 0, address: "10.0.0.5" }],
  }));
  assert.ok(goodbye);
  assert.equal(goodbye.answers[0].ttl, 0);
  assert.equal(goodbye.answers[0].address, "10.0.0.5");
});

test("decodeDnsName handles valid RFC 1035 compression pointers", () => {
  // Header (12 bytes) + "lumex.local" at offset 12 (13 bytes -> offset 25) + "foo" + pointer to offset 18 ("local")
  const header = Buffer.alloc(12);
  const first = encodeDnsName("lumex.local"); // offset 12: [5,l,u,m,e,x, 5,l,o,c,a,l, 0] -> "local" starts at 12 + 6 = 18
  const compressed = Buffer.from([3, 0x66, 0x6f, 0x6f, 0xc0, 18]); // "foo" + ptr(18)
  const buf = Buffer.concat([header, first, compressed]);
  const decoded = decodeDnsName(buf, 12 + first.length);
  assert.deepEqual(decoded, { name: "foo.local", nextOffset: buf.length });
});

// ---------- Malformed mDNS packet rejection ----------

test("parseMdnsPacket rejects truncated, oversized, cyclic, and malformed packets", () => {
  // Too short & oversized.
  assert.equal(parseMdnsPacket(Buffer.alloc(0)), null);
  assert.equal(parseMdnsPacket(Buffer.alloc(11)), null);
  assert.equal(parseMdnsPacket(Buffer.alloc(MAX_MDNS_PACKET_BYTES + 1)), null);

  // Truncated question (claims 1 question, no body).
  const truncQ = Buffer.alloc(12);
  truncQ.writeUInt16BE(1, 4);
  assert.equal(parseMdnsPacket(truncQ), null);

  // Self-referencing compression pointer loop at offset 12 (0xc0 0x0c).
  const selfLoop = Buffer.alloc(18);
  selfLoop.writeUInt16BE(1, 4);
  selfLoop[12] = 0xc0;
  selfLoop[13] = 0x0c;
  assert.equal(parseMdnsPacket(selfLoop), null);

  // Two-node compression pointer cycle: offset 12 -> 14 -> 12.
  const twoCycle = Buffer.alloc(20);
  twoCycle.writeUInt16BE(1, 4);
  twoCycle[12] = 0xc0; twoCycle[13] = 14;
  twoCycle[14] = 0xc0; twoCycle[15] = 12;
  assert.equal(parseMdnsPacket(twoCycle), null);

  // Compression pointer chain exceeding jump cap (> 16 hops).
  const hopBuf = Buffer.alloc(12 + 20 * 2 + 1 + 4);
  hopBuf.writeUInt16BE(1, 4);
  for (let i = 0; i < 20; i += 1) {
    const pos = 12 + i * 2;
    const next = pos + 2;
    hopBuf[pos] = 0xc0;
    hopBuf[pos + 1] = next;
  }
  hopBuf[12 + 40] = 0; // root terminator
  assert.equal(parseMdnsPacket(hopBuf), null);

  // Out-of-bounds compression pointer.
  const oobPtr = Buffer.alloc(18);
  oobPtr.writeUInt16BE(1, 4);
  oobPtr[12] = 0xc0;
  oobPtr[13] = 0xff;
  assert.equal(parseMdnsPacket(oobPtr), null);

  // Reserved label type bits (0x40 and 0x80).
  for (const badTag of [0x41, 0x81]) {
    const badLabel = Buffer.alloc(18);
    badLabel.writeUInt16BE(1, 4);
    badLabel[12] = badTag;
    assert.equal(parseMdnsPacket(badLabel), null);
  }

  // Excessive section counts (DoS protection).
  const hugeCount = Buffer.alloc(12);
  hugeCount.writeUInt16BE(1000, 4);
  assert.equal(parseMdnsPacket(hugeCount), null);

  // Malformed A record (rdlength = 3 instead of 4).
  const badA = Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    encodeDnsName("lumex.local"),
    Buffer.from([0, DNS_TYPE.A, 0x80, DNS_CLASS.IN, 0, 0, 0, 120, 0, 3, 192, 168, 1]),
  ]);
  assert.equal(parseMdnsPacket(badA), null);

  // Truncated RDATA (declares rdlength 10, only 2 bytes follow).
  const truncRdata = Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    encodeDnsName("lumex.local"),
    Buffer.from([0, DNS_TYPE.TXT, 0x80, DNS_CLASS.IN, 0, 0, 0, 120, 0, 10, 1, 0x61]),
  ]);
  assert.equal(parseMdnsPacket(truncRdata), null);

  // Malformed TXT record whose length byte overflows rdlength.
  const badTxt = Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    encodeDnsName("Lumex._http._tcp.local"),
    Buffer.from([0, DNS_TYPE.TXT, 0x80, DNS_CLASS.IN, 0, 0, 0, 120, 0, 3, 10, 0x61, 0x62]),
  ]);
  assert.equal(parseMdnsPacket(badTxt), null);
});

test("isRfc1918Ipv4 allows only private RFC 1918 IPv4 addresses", () => {
  for (const ok of ["10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "192.168.1.20", "::ffff:192.168.1.5"]) {
    assert.equal(isRfc1918Ipv4(ok), true, ok);
  }
  for (const bad of ["127.0.0.1", "8.8.8.8", "169.254.1.1", "100.64.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1", "::1", "fe80::1", "192.168.1.01", "192.168.1.999", "", undefined]) {
    assert.equal(isRfc1918Ipv4(bad), false, String(bad));
  }
});

// ---------- mDNS responder lifecycle, query filtering, conflict rename, platform fail-soft ----------

test("mDNS responder probes, announces twice (1s apart), answers RFC 1918 queries, ignores non-RFC1918, and sends goodbye on stop", async () => {
  const clock = createFakeClock();
  const sock = new FakeMdnsSocket();

  const startPromise = startWebShareMdns({
    address: "192.168.1.20",
    port: 47100,
    createSocket: () => sock,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: () => {},
  });

  // Allow bind + probe #1 to fire.
  await flushMicrotasks();
  assert.deepEqual(sock.bound, { port: MDNS_PORT, address: "0.0.0.0" });
  assert.deepEqual(sock.memberships, [{ multicastAddress: MDNS_MULTICAST_ADDR, multicastInterface: "192.168.1.20" }]);
  assert.equal(sock.multicastInterface, "192.168.1.20");
  assert.equal(sock.multicastTtl, 255);

  // Advance through 3 probes (3 * 250 ms = 750 ms).
  await clock.advance(750);
  const handle = await startPromise;
  assert.ok(handle);
  assert.equal(handle.hostName, "lumex.local");
  assert.equal(ws.isAllowedHost(`${handle.hostName}:47100`, "192.168.1.20", 47100), true);

  // 3 probes + announcement #1 should be sent so far.
  const probes = sock.sent.filter((s) => s.packet && !s.packet.isResponse);
  const initialAnns = sock.sent.filter((s) => s.packet && s.packet.isResponse);
  assert.equal(probes.length, 3);
  assert.equal(initialAnns.length, 1);
  assert.equal(initialAnns[0].address, MDNS_MULTICAST_ADDR);
  assert.equal(initialAnns[0].port, MDNS_PORT);

  // Verify cache-flush bit: true on A/SRV/TXT, false on shared PTR.
  const aRec = initialAnns[0].packet.answers.find((r) => r.type === DNS_TYPE.A);
  const ptrRec = initialAnns[0].packet.answers.find((r) => r.type === DNS_TYPE.PTR);
  const srvRec = initialAnns[0].packet.answers.find((r) => r.type === DNS_TYPE.SRV);
  const txtRec = initialAnns[0].packet.answers.find((r) => r.type === DNS_TYPE.TXT);
  assert.equal(aRec?.address, "192.168.1.20");
  assert.equal(aRec?.cacheFlush, true);
  assert.equal(aRec?.ttl, 120);
  assert.equal(ptrRec?.target, "Lumex._http._tcp.local");
  assert.equal(ptrRec?.cacheFlush, false);
  assert.equal(srvRec?.port, 47100);
  assert.equal(srvRec?.target, "lumex.local");
  assert.equal(srvRec?.cacheFlush, true);
  assert.deepEqual(txtRec?.txt, ["path=/"]);
  assert.equal(txtRec?.cacheFlush, true);

  // 1 second later, announcement #2 fires.
  await clock.advance(1000);
  assert.equal(sock.sent.filter((s) => s.packet && s.packet.isResponse).length, 2);

  // Queries from non-RFC1918 senders are ignored completely.
  const aQuery = buildMdnsPacket({
    questions: [{ name: "LUMEX.LOCAL", type: DNS_TYPE.A, qclass: DNS_CLASS.IN }],
  });
  const countBeforeNonLan = sock.sent.length;
  for (const badSender of ["8.8.8.8", "127.0.0.1", "169.254.10.2", "100.64.0.5", "::1"]) {
    sock.receive(aQuery, badSender, MDNS_PORT);
  }
  // Malformed packet from RFC 1918 sender is also ignored cleanly.
  sock.receive(Buffer.from([1, 2, 3]), "192.168.1.50", MDNS_PORT);
  assert.equal(sock.sent.length, countBeforeNonLan);

  // Query from RFC 1918 sender receives a multicast A response with cache-flush.
  sock.receive(aQuery, "192.168.1.55", MDNS_PORT);
  assert.equal(sock.sent.length, countBeforeNonLan + 1);
  const reply = sock.sent.at(-1);
  assert.equal(reply.address, MDNS_MULTICAST_ADDR);
  assert.equal(reply.port, MDNS_PORT);
  assert.equal(reply.packet.isResponse, true);
  assert.equal(reply.packet.answers.length, 1);
  assert.equal(reply.packet.answers[0].name, "lumex.local");
  assert.equal(reply.packet.answers[0].address, "192.168.1.20");
  assert.equal(reply.packet.answers[0].cacheFlush, true);

  // QU (unicast-response) query replies directly to the RFC 1918 requester.
  const quQuery = buildMdnsPacket({
    questions: [{ name: "lumex.local", type: DNS_TYPE.A, qclass: DNS_CLASS.IN, unicastResponse: true }],
  });
  sock.receive(quQuery, "10.0.0.9", MDNS_PORT);
  const quReply = sock.sent.at(-1);
  assert.equal(quReply.address, "10.0.0.9");
  assert.equal(quReply.port, MDNS_PORT);
  assert.equal(quReply.packet.answers[0].address, "192.168.1.20");

  // DNS-SD PTR query for _http._tcp.local returns PTR answer + SRV/TXT/A additionals.
  const ptrQuery = buildMdnsPacket({
    questions: [{ name: "_http._tcp.local", type: DNS_TYPE.PTR, qclass: DNS_CLASS.IN }],
  });
  sock.receive(ptrQuery, "172.16.5.4", MDNS_PORT);
  const ptrReply = sock.sent.at(-1);
  assert.equal(ptrReply.packet.answers[0].type, DNS_TYPE.PTR);
  assert.equal(ptrReply.packet.answers[0].target, "Lumex._http._tcp.local");
  assert.equal(ptrReply.packet.additionals.length, 3);

  // Stop sends a TTL=0 goodbye packet and closes the socket (and is idempotent).
  const countBeforeStop = sock.sent.length;
  await handle.stop();
  assert.equal(sock.sent.length, countBeforeStop + 1);
  const goodbye = sock.sent.at(-1);
  assert.equal(goodbye.address, MDNS_MULTICAST_ADDR);
  assert.equal(goodbye.port, MDNS_PORT);
  assert.ok(goodbye.packet.answers.length >= 1);
  for (const rr of goodbye.packet.answers) {
    assert.equal(rr.ttl, 0, "goodbye records must have TTL 0");
  }
  assert.equal(sock.closed, true);
  assert.deepEqual(sock.droppedMemberships, [{ multicastAddress: MDNS_MULTICAST_ADDR, multicastInterface: "192.168.1.20" }]);
  assert.equal(clock.pendingCount, 0);

  // Second stop() is a no-op.
  await handle.stop();
  assert.equal(sock.sent.length, countBeforeStop + 1);
});

test("mDNS conflict detection renames lumex.local -> lumex-2.local -> lumex-3.local and ignores TTL=0 / non-RFC1918", async () => {
  assert.equal(candidateHostName("lumex", 1), "lumex.local");
  assert.equal(candidateHostName("lumex", 2), "lumex-2.local");

  const clock = createFakeClock();
  const seenProbeNames = [];
  const sock = new FakeMdnsSocket({
    onSend(entry, s) {
      if (!entry.packet || entry.packet.isResponse) return;
      const probed = entry.packet.questions[0]?.name;
      if (!probed) return;
      seenProbeNames.push(probed);

      if (probed === "lumex.local") {
        // Another RFC 1918 host already owns lumex.local -> conflict!
        const conflict = buildMdnsPacket({
          isResponse: true,
          authoritative: true,
          answers: [{ name: "lumex.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 120, address: "192.168.1.99" }],
        });
        queueMicrotask(() => s.receive(conflict, "192.168.1.99", MDNS_PORT));
      } else if (probed === "lumex-2.local") {
        // Simultaneous probe tiebreak: peer with higher IP wins -> conflict!
        const tiebreak = buildMdnsPacket({
          isResponse: false,
          questions: [{ name: "lumex-2.local", type: DNS_TYPE.ANY, qclass: DNS_CLASS.IN }],
          authorities: [{ name: "lumex-2.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, ttl: 120, address: "192.168.1.250" }],
        });
        queueMicrotask(() => s.receive(tiebreak, "192.168.1.250", MDNS_PORT));
      } else if (probed === "lumex-3.local") {
        // Goodbye (TTL=0) and non-RFC1918 response must NOT trigger a conflict.
        const goodbye = buildMdnsPacket({
          isResponse: true,
          authoritative: true,
          answers: [{ name: "lumex-3.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 0, address: "192.168.1.77" }],
        });
        const nonLan = buildMdnsPacket({
          isResponse: true,
          authoritative: true,
          answers: [{ name: "lumex-3.local", type: DNS_TYPE.A, rclass: DNS_CLASS.IN, cacheFlush: true, ttl: 120, address: "8.8.8.8" }],
        });
        queueMicrotask(() => {
          s.receive(goodbye, "192.168.1.77", MDNS_PORT);
          s.receive(nonLan, "8.8.8.8", MDNS_PORT);
        });
      }
    },
  });

  const startPromise = startWebShareMdns({
    address: "192.168.1.20",
    port: 47100,
    createSocket: () => sock,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: () => {},
  });

  await flushMicrotasks();
  await clock.advance(1000);
  const handle = await startPromise;
  assert.ok(handle);
  assert.equal(handle.hostName, "lumex-3.local");
  assert.equal(handle.serviceInstance, "Lumex 3._http._tcp.local");
  assert.ok(seenProbeNames.includes("lumex.local"));
  assert.ok(seenProbeNames.includes("lumex-2.local"));
  assert.equal(seenProbeNames.filter((n) => n === "lumex-3.local").length, 3);
  assert.equal(ws.isAllowedHost(`${handle.hostName}:47100`, "192.168.1.20", 47100), true);
  await handle.stop();
});

test("mDNS fails soft (returns null, logs) on Windows-style port 5353 bind/membership conflicts and non-RFC1918 addresses", async () => {
  const logs = [];
  const err = Object.assign(new Error("bind EADDRINUSE 0.0.0.0:5353"), { code: "EADDRINUSE" });
  const sock = new FakeMdnsSocket({ bindError: err });
  const res = await startWebShareMdns({
    address: "192.168.1.20",
    port: 47100,
    createSocket: () => sock,
    log: (m) => logs.push(m),
  });
  assert.equal(res, null);
  assert.equal(sock.closed, true);
  assert.ok(logs.some((m) => m.includes("EADDRINUSE")));

  const memErr = Object.assign(new Error("addMembership EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" });
  const sock2 = new FakeMdnsSocket({ membershipError: memErr });
  const res2 = await startWebShareMdns({
    address: "192.168.1.20",
    port: 47100,
    createSocket: () => sock2,
    log: () => {},
  });
  assert.equal(res2, null);
  assert.equal(sock2.closed, true);

  // Non-RFC1918 address fails soft without even creating a socket.
  let socketCreated = false;
  const res3 = await startWebShareMdns({
    address: "127.0.0.1",
    port: 47100,
    createSocket: () => { socketCreated = true; return new FakeMdnsSocket(); },
    log: () => {},
  });
  assert.equal(res3, null);
  assert.equal(socketCreated, false);
});

// ---------- Poster path containment & image validation ----------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-webshare-host-test-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from("VP8 ")]);

test("poster disk reader enforces realpath containment, image magic bytes, extensions, and size cap", async () => {
  const cacheDir = path.join(tmpRoot, "poster-cache");
  const outsideDir = path.join(tmpRoot, "outside");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const posterUrl = "https://image.tmdb.org/t/p/w342/example.jpg";
  const jpgName = `${posterFileStem(posterUrl)}.jpg`;
  fs.writeFileSync(path.join(cacheDir, jpgName), JPEG_BYTES);
  fs.writeFileSync(path.join(cacheDir, "sample.png"), PNG_BYTES);
  fs.writeFileSync(path.join(cacheDir, "sample.webp"), WEBP_BYTES);
  fs.writeFileSync(path.join(cacheDir, "spoofed.jpg"), Buffer.from("<svg onload=alert(1)></svg>"));
  fs.writeFileSync(path.join(cacheDir, "vector.svg"), Buffer.from("<svg></svg>"));
  fs.writeFileSync(path.join(cacheDir, ".hidden.jpg"), JPEG_BYTES);
  fs.writeFileSync(path.join(cacheDir, "empty.jpg"), Buffer.alloc(0));
  fs.writeFileSync(path.join(cacheDir, "huge.jpg"), Buffer.concat([JPEG_BYTES, Buffer.alloc(4096)]));
  fs.writeFileSync(path.join(outsideDir, "secret.jpg"), JPEG_BYTES);

  // Valid JPEG/PNG/WebP inside cacheDir succeed.
  assert.equal(findCachedPosterFile(cacheDir, posterUrl), jpgName);
  const jpg = await readCachedPosterFile(cacheDir, jpgName);
  assert.equal(jpg?.contentType, "image/jpeg");
  assert.ok(jpg?.data.equals(JPEG_BYTES));

  const png = await readCachedPosterFile(cacheDir, "sample.png");
  assert.equal(png?.contentType, "image/png");
  assert.ok(png?.data.equals(PNG_BYTES));

  const webp = await readCachedPosterFile(cacheDir, "sample.webp");
  assert.equal(webp?.contentType, "image/webp");
  assert.ok(webp?.data.equals(WEBP_BYTES));

  // Traversal, dotfiles, separators, NULs, disallowed extensions, spoofed magic bytes, empty, and oversized all fail.
  for (const badName of [
    "../outside/secret.jpg",
    "..\\outside\\secret.jpg",
    "sub/sample.jpg",
    ".hidden.jpg",
    "vector.svg",
    "spoofed.jpg",
    "empty.jpg",
    "sample.jpg\0.png",
    "C:secret.jpg",
    "missing.jpg",
  ]) {
    assert.equal(await readCachedPosterFile(cacheDir, badName), null, badName);
  }

  // Size cap enforced.
  assert.equal(await readCachedPosterFile(cacheDir, "huge.jpg", 1024), null);
  assert.equal(sniffPosterImageType(Buffer.from("GIF89a")), null);

  // Symlink escaping cacheDir is rejected via realpath containment.
  const escapeLink = path.join(cacheDir, "escape.jpg");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(outsideDir, "secret.jpg"), escapeLink);
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege.
  }
  if (symlinkCreated) {
    assert.equal(await readCachedPosterFile(cacheDir, "escape.jpg"), null);
  }
});

// ---------- Share restrictions, header safety, and mDNS URL decoration ----------

test("applyShareRestrictions mirrors TV Sharing selectedOnly, cleanedOnly, and deepCleanedOnly rules", () => {
  const entries = [
    { relPath: "Movies/Alpha.mp4", title: "Alpha.mp4", size: 100 },
    { relPath: "Movies/Beta.mp4", title: "Beta.mp4", size: 200 },
    { relPath: "Movies/Gamma.mkv", title: "Gamma.mkv", size: 300 },
    { relPath: "@local/Local.mp4", title: "Local.mp4", size: 400, localPath: "/tmp/Local.mp4" },
  ];
  const base = { cleanedOnly: false, deepCleanedOnly: false, selectedOnly: false, selectedPaths: [] };

  // Default: all entries shared.
  assert.equal(applyShareRestrictions(entries, base, []).length, 4);

  // selectedOnly with empty selection fails closed.
  assert.equal(applyShareRestrictions(entries, { ...base, selectedOnly: true, selectedPaths: [] }, []).length, 0);

  // selectedOnly restricts to listed paths.
  assert.deepEqual(
    applyShareRestrictions(entries, { ...base, selectedOnly: true, selectedPaths: ["Movies/Alpha.mp4", "@local/Local.mp4"] }, []).map((e) => e.relPath),
    ["Movies/Alpha.mp4", "@local/Local.mp4"],
  );

  // cleanedOnly restricts to sanitized Drive paths and excludes local files.
  assert.deepEqual(
    applyShareRestrictions(entries, { ...base, cleanedOnly: true }, ["Movies/Beta.mp4"]).map((e) => e.relPath),
    ["Movies/Beta.mp4"],
  );

  // Intersection of selectedOnly + deepCleanedOnly.
  assert.deepEqual(
    applyShareRestrictions(
      entries,
      { cleanedOnly: false, deepCleanedOnly: true, selectedOnly: true, selectedPaths: ["Movies/Alpha.mp4", "Movies/Beta.mp4"] },
      ["Movies/Beta.mp4", "Movies/Gamma.mkv"],
    ).map((e) => e.relPath),
    ["Movies/Beta.mp4"],
  );
});

test("video header safety check accepts valid MP4 ftyp header and rejects spoofed files", async () => {
  const mp4Header = Buffer.alloc(32);
  mp4Header.writeUInt32BE(24, 0);
  mp4Header.write("ftypisom", 4, "ascii");
  const goodFile = path.join(tmpRoot, "valid.mp4");
  const badFile = path.join(tmpRoot, "spoof.mp4");
  fs.writeFileSync(goodFile, mp4Header);
  fs.writeFileSync(badFile, Buffer.from("<html><body>not a video</body></html>"));

  assert.equal(await verifyLocalVideoHeader(goodFile, "valid.mp4"), true);
  assert.equal(await verifyLocalVideoHeader(badFile, "spoof.mp4"), false);
  assert.equal(await verifyStreamVideoHeader(async () => mp4Header, "drive.mp4"), true);
  assert.equal(await verifyStreamVideoHeader(async () => Buffer.from("not-an-mp4-header-at-all"), "drive.mp4"), false);
});

test("withMdnsUrl prepends http://<hostName>:<port>/ in front of the IP URL without duplicates", () => {
  const running = {
    running: true,
    port: 47100,
    urls: ["http://192.168.1.20:47100/"],
    devices: [],
  };
  assert.deepEqual(extractBoundEndpoint(running), { address: "192.168.1.20", port: 47100 });
  const decorated = withMdnsUrl(running, "lumex.local");
  assert.deepEqual(decorated.urls, ["http://lumex.local:47100/", "http://192.168.1.20:47100/"]);
  // Calling twice does not duplicate the mDNS URL.
  assert.deepEqual(withMdnsUrl(decorated, "lumex.local").urls, ["http://lumex.local:47100/", "http://192.168.1.20:47100/"]);
  // Port 80 omits the port.
  const port80 = withMdnsUrl({ running: true, port: 80, urls: ["http://192.168.1.20/"], devices: [] }, "lumex.local");
  assert.deepEqual(port80.urls, ["http://lumex.local/", "http://192.168.1.20/"]);
  // Stopped state is left untouched.
  const stopped = { running: false, urls: [], devices: [] };
  assert.deepEqual(withMdnsUrl(stopped, "lumex.local"), stopped);
  assert.equal(extractBoundEndpoint(stopped), null);
});

test("custom domain + LAN listener: the HTTPS domain stays primary and drives the pairing link", () => {
  const state = {
    running: true,
    port: 47100,
    urls: ["https://lumex.example.com/", "http://192.168.1.20:47100/"],
    pairingCode: "123456",
    devices: [],
  };
  // No mDNS in custom-domain mode: the order is unchanged and the link points at the domain.
  const decorated = withMdnsUrl(state, null);
  assert.deepEqual(decorated.urls, ["https://lumex.example.com/", "http://192.168.1.20:47100/"]);
  assert.equal(decorated.pairingLink, "https://lumex.example.com/#pair=123456");
  // The LAN URL is still discoverable as the bound endpoint.
  assert.deepEqual(extractBoundEndpoint(state), { address: "192.168.1.20", port: 47100 });
});

test("openPlaybackRangeStream serves ranges in-process without loopback proxy sockets and tracks active requests", async (t) => {
  const http = require("node:http");
  const { spawn } = require("node:child_process");
  const config = require(path.join(distMain, "config.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-inproc-stream-"));
  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));

  const payload = Buffer.alloc(128 * 1024, 0x41);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
  let backendHits = 0;
  let holdSlowRequest = null;

  const backendServer = http.createServer((req, res) => {
    backendHits += 1;
    if (req.url && req.url.endsWith("/Missing.mkv")) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
    if (req.url && req.url.endsWith("/Slow.mkv")) {
      res.writeHead(206, {
        "Content-Type": "video/x-matroska",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes 0-${payload.length - 1}/${payload.length}`,
        "Content-Length": String(payload.length),
      });
      res.write(payload.subarray(0, 1024));
      holdSlowRequest = () => {
        if (!res.destroyed) res.end(payload.subarray(1024));
      };
      return;
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ""));
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(payload.length) });
    res.end(payload);
  });

  await new Promise((resolve) => backendServer.listen(0, "127.0.0.1", resolve));
  const backendPort = backendServer.address().port;

  let child;
  t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const addrIdx = args.indexOf("--addr");
    const port = Number(args[addrIdx + 1].split(":").at(-1));
    // Spawn a tiny TCP forwarder to our in-test backendServer so rclone lifecycle matches production.
    child = spawn(process.execPath, ["-e", `
      const net = require("node:net");
      net.createServer((sock) => {
        const up = net.connect(${backendPort}, "127.0.0.1");
        sock.pipe(up);
        up.pipe(sock);
        sock.on("error", () => up.destroy());
        up.on("error", () => sock.destroy());
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    return child;
  });

  const rclonePath = path.join(distMain, "rclone.js");
  delete require.cache[require.resolve(rclonePath)];
  const rclone = require(rclonePath);

  t.after(() => {
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
    backendServer.close();
    try { child?.kill(); } catch {}
    delete require.cache[require.resolve(rclonePath)];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ensured = await rclone.ensureStreamServer("", 300);
  assert.equal(ensured.ok, true, ensured.error);

  // 1. In-process range read returns exact bytes with zero loopback proxy sockets opened.
  rclone.allowPlaybackPrefetch("Movies/Sample.mp4");
  const stream = await rclone.openPlaybackRangeStream("Movies/Sample.mp4", 0, 4095, { size: payload.length });
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(payload.subarray(0, 4096)));
  assert.equal(rclone.countOpenProxySockets(), 0);

  // 2. Second range read within cached head hits RAM without hitting backend again.
  const hitsBeforeCache = backendHits;
  const cachedStream = await rclone.openPlaybackRangeStream("Movies/Sample.mp4", 1024, 2047, { size: payload.length });
  const cachedChunks = [];
  for await (const c of cachedStream) cachedChunks.push(c);
  assert.ok(Buffer.concat(cachedChunks).equals(payload.subarray(1024, 2048)));
  assert.equal(backendHits, hitsBeforeCache);

  // 3. Active in-process stream keeps hasActiveStreamConnections() true so idle watchdog will not kill rclone.
  const slowStream = await rclone.openPlaybackRangeStream("Movies/Slow.mkv", 0, payload.length - 1, { size: payload.length });
  assert.equal(await rclone.hasActiveStreamConnections(), true);
  assert.equal(rclone.countOpenProxySockets(), 0);
  holdSlowRequest?.();
  const slowChunks = [];
  for await (const c of slowStream) slowChunks.push(c);
  assert.equal(Buffer.concat(slowChunks).length, payload.length);
  await flushMicrotasks();
  assert.equal(await rclone.hasActiveStreamConnections(), false);

  // 4. 404 rejects cleanly without unhandled stream errors.
  await assert.rejects(
    rclone.openPlaybackRangeStream("Movies/Missing.mkv", 0, 1023, { size: 1024 }),
    /Stream returned 404/,
  );
});

test("movieIdFor is deterministic and cached, and sharedEntries caches while invalidating immediately on restriction edits", (t) => {
  const store = require(path.join(distMain, "store.js"));
  const id1 = host.movieIdFor("Movies/CacheTest.mp4");
  const id2 = host.movieIdFor("Movies/CacheTest.mp4");
  assert.equal(id1, id2);
  assert.equal(id1.length, 22);

  let dlna = { cleanedOnly: false, deepCleanedOnly: false, selectedOnly: false, selectedPaths: [] };
  const snapshotMock = t.mock.method(store, "getLibrarySnapshot", () => ({
    version: 1,
    remote: "gdrive:",
    syncedAt: null,
    seededFromMeta: false,
    space: null,
    files: [
      { Path: "Movies/CacheTest.mp4", Name: "CacheTest.mp4", Size: 1024, MimeType: "video/mp4", ModTime: "2026-01-01T00:00:00Z" },
      { Path: "Movies/Other.mp4", Name: "Other.mp4", Size: 2048, MimeType: "video/mp4", ModTime: "2026-01-01T00:00:00Z" },
    ],
  }));
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getDlnaSettings", () => dlna);
  t.mock.method(store, "getOverride", () => null);

  host.invalidateSharedEntriesCache();
  assert.equal(host.resolveWebShareMovieRelPath(id1), "Movies/CacheTest.mp4");
  assert.equal(snapshotMock.mock.callCount(), 1);

  // Repeated lookup uses cached sharedEntries without re-reading library snapshot.
  const otherId = host.movieIdFor("Movies/Other.mp4");
  assert.equal(host.resolveWebShareMovieRelPath(otherId), "Movies/Other.mp4");
  assert.equal(snapshotMock.mock.callCount(), 1);

  // Changing share restrictions invalidates immediately on next sharedEntries() access.
  dlna = { cleanedOnly: false, deepCleanedOnly: false, selectedOnly: true, selectedPaths: ["Movies/CacheTest.mp4"] };
  assert.equal(host.resolveWebShareMovieRelPath("unknown-id-triggers-refresh"), undefined);
  assert.equal(snapshotMock.mock.callCount(), 2);

  host.invalidateSharedEntriesCache();
});

test("single-movie playability checks current Drive membership and restrictions on a warm cache", (t) => {
  const store = require(path.join(distMain, "store.js"));
  const file = { Path: "Movies/Current.mp4", Name: "Current.mp4", Size: 1024, MimeType: "video/mp4", ModTime: "" };
  let current = file;
  let archived = false;
  let settings = {};
  const snapshot = t.mock.method(store, "getLibrarySnapshot", () => ({ files: current ? [current] : [] }));
  t.mock.method(store, "getDriveLibraryEntry", () => current);
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getOverride", () => ({ archived }));
  t.mock.method(store, "getDlnaSettings", () => settings);
  t.mock.method(store, "getSanitizedDrivePaths", (deepCleanedOnly) =>
    current && store.isSanitizedDriveEntry(current.Path, current.Size, current.ModTime, deepCleanedOnly)
      ? [current.Path] : []);
  host.invalidateSharedEntriesCache();
  t.after(() => host.invalidateSharedEntriesCache());

  const id = host.movieIdFor(file.Path);
  assert.equal(host.isSharedMoviePlayable(id), true);
  current = null;
  assert.equal(host.isSharedMoviePlayable(id), false);
  assert.equal(snapshot.mock.callCount(), 1);
  current = file;
  settings = { selectedOnly: true, selectedPaths: ["Movies/Other.mp4"] };
  assert.equal(host.isSharedMoviePlayable(id), false);
  const cacheKey = `${file.Path}|${file.Size}|${file.ModTime}`;
  const sanitized = { version: 1, mode: "remux", cleanedAt: "2026-12-01T00:00:00Z" };
  store.setMetaEntry(cacheKey, { sanitized }, false, false);
  assert.equal(store.lookupMetaCached(cacheKey), null);
  settings = { cleanedOnly: true };
  assert.equal(host.isSharedMoviePlayable(id), true);
  const snapshotReads = snapshot.mock.callCount();
  assert.equal(host.isSharedMoviePlayable(id), true);
  assert.equal(snapshot.mock.callCount(), snapshotReads);

  settings = { deepCleanedOnly: true };
  assert.equal(host.isSharedMoviePlayable(id), false);
  store.setMetaEntry(cacheKey, {
    sanitized: { ...sanitized, mode: "reencode" },
    error: "cloud-unavailable",
    probedAt: 1,
  }, false, false);
  assert.equal(store.lookupMetaCached(cacheKey), null);
  host.invalidateSharedEntriesCache();
  assert.equal(host.isSharedMoviePlayable(id), true);
  current = { ...file, ModTime: "2026-12-02T00:00:00Z" };
  assert.equal(host.isSharedMoviePlayable(id), false);
  settings = {};
  archived = true;
  assert.equal(host.isSharedMoviePlayable(id), false);
});

test("openPlaybackRangeStream readOnlyCache serves RAM hits, skips uncached fills, caps bounded sockets, and recovers after destroyBackendAgents", async (t) => {
  const http = require("node:http");
  const { spawn } = require("node:child_process");
  const config = require(path.join(distMain, "config.js"));
  const rclone = require(path.join(distMain, "rclone.js"));
  const rcloneState = require(path.join(distMain, "rclone", "state.js"));
  const rclonePrefetch = require(path.join(distMain, "rclone", "prefetch.js"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-bounded-agent-"));

  t.mock.method(config, "getDataDir", () => tmp);
  t.mock.method(config, "getResolvedBins", () => ({ rclone: "rclone-fixture" }));

  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7) & 0xff;

  let backendHits = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let activeSockets = 0;
  let maxActiveSockets = 0;

  const backendServer = http.createServer((req, res) => {
    backendHits += 1;
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const finish = () => { inFlight -= 1; };
    res.once("close", finish);

    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ""));
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
    const slice = payload.subarray(start, end + 1);
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(206, {
        "Content-Type": "video/x-matroska",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
    };
    if (req.url && req.url.endsWith("/Burst.mkv")) {
      setTimeout(send, 30);
    } else {
      send();
    }
  });
  backendServer.on("connection", (sock) => {
    activeSockets += 1;
    if (activeSockets > maxActiveSockets) maxActiveSockets = activeSockets;
    sock.once("close", () => { activeSockets -= 1; });
  });

  await new Promise((resolve) => backendServer.listen(0, "127.0.0.1", resolve));
  const backendPort = backendServer.address().port;

  let child;
  t.mock.method(require("node:child_process"), "spawn", (_bin, args) => {
    const addrIdx = args.indexOf("--addr");
    const port = Number(args[addrIdx + 1].split(":").at(-1));
    child = spawn(process.execPath, ["-e", `
      const net = require("node:net");
      net.createServer((sock) => {
        const up = net.connect(${backendPort}, "127.0.0.1");
        sock.pipe(up);
        up.pipe(sock);
        sock.on("error", () => up.destroy());
        up.on("error", () => sock.destroy());
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    return child;
  });

  t.after(() => {
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
    rcloneState.destroyBackendAgents();
    backendServer.closeAllConnections?.();
    backendServer.close();
    try { child?.kill(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const readAll = async (stream) => {
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return Buffer.concat(chunks);
  };

  const ensured = await rclone.ensureStreamServer("", 300);
  assert.equal(ensured.ok, true, ensured.error);

  // 1. Uncached readOnlyCache read serves bytes without creating a range cache or starting fills.
  const hitsStart = backendHits;
  const uncached1 = await readAll(
    await rclone.openPlaybackRangeStream("Movies/Uncached.mp4", 0, 1023, { size: payload.length, readOnlyCache: true }),
  );
  assert.ok(uncached1.equals(payload.subarray(0, 1024)));
  assert.equal(backendHits, hitsStart + 1);
  assert.equal(rclonePrefetch.hasRangeCache("Movies/Uncached.mp4"), false);
  assert.equal(rclonePrefetch.isConfirmedPlayback("Movies/Uncached.mp4"), false);

  // Second readOnlyCache read also goes directly to backend (no head fill was started).
  const uncached2 = await readAll(
    await rclone.openPlaybackRangeStream("Movies/Uncached.mp4", 0, 1023, { size: payload.length, readOnlyCache: true }),
  );
  assert.ok(uncached2.equals(payload.subarray(0, 1024)));
  assert.equal(backendHits, hitsStart + 2);
  assert.equal(rclonePrefetch.hasRangeCache("Movies/Uncached.mp4"), false);

  // 2. When RAM cache is already populated, readOnlyCache serves from RAM with 0 backend hits.
  const prefetched = await rclone.prefetchPlaybackTarget("Movies/Cached.mp4", { windowBytes: 0 });
  assert.equal(prefetched, true);
  assert.equal(rclonePrefetch.hasRangeCache("Movies/Cached.mp4"), true);

  const hitsAfterWarm = backendHits;
  const ramHit = await readAll(
    await rclone.openPlaybackRangeStream("Movies/Cached.mp4", 1024, 2047, { size: payload.length, readOnlyCache: true }),
  );
  assert.ok(ramHit.equals(payload.subarray(1024, 2048)));
  assert.equal(backendHits, hitsAfterWarm);

  // 3. 16 concurrent bounded readOnlyCache requests are capped at boundedBackendAgent.maxSockets (6)
  //    and leave <= maxFreeSockets (4) idle sockets after completion.
  const boundedAgent = rcloneState.getBoundedBackendAgent();
  assert.equal(boundedAgent.maxSockets, 6);
  assert.equal(boundedAgent.maxFreeSockets, 4);
  maxInFlight = 0;
  maxActiveSockets = 0;

  const burstResults = await Promise.all(
    Array.from({ length: 16 }, (_, i) => {
      const start = i * 1024;
      const end = start + 1023;
      return rclone
        .openPlaybackRangeStream("Movies/Burst.mkv", start, end, { size: payload.length, readOnlyCache: true })
        .then(readAll)
        .then((buf) => ({ start, end, buf }));
    }),
  );
  for (const { start, end, buf } of burstResults) {
    assert.ok(buf.equals(payload.subarray(start, end + 1)));
  }
  assert.ok(maxInFlight <= boundedAgent.maxSockets, `expected maxInFlight (${maxInFlight}) <= ${boundedAgent.maxSockets}`);
  assert.ok(maxActiveSockets <= boundedAgent.maxSockets + 1, `expected bounded sockets (${maxActiveSockets})`);
  assert.equal(rclonePrefetch.hasRangeCache("Movies/Burst.mkv"), false);

  await flushMicrotasks();
  const freeSocketsCount = Object.values(boundedAgent.freeSockets).reduce((sum, list) => sum + (list?.length ?? 0), 0);
  assert.ok(freeSocketsCount <= boundedAgent.maxFreeSockets, `expected freeSockets (${freeSocketsCount}) <= ${boundedAgent.maxFreeSockets}`);

  // 4. destroyBackendAgents() tears down sockets and subsequent bounded reads recover cleanly.
  rcloneState.destroyBackendAgents();
  const afterDestroy = await readAll(
    await rclone.openPlaybackRangeStream("Movies/Burst.mkv", 2048, 3071, { size: payload.length, readOnlyCache: true }),
  );
  assert.ok(afterDestroy.equals(payload.subarray(2048, 3072)));
});

test("openHlsSource uses readOnlyCache without prefetch allowance for bounded reads and enables prefetch for open-ended reads", async (t) => {
  const { Readable } = require("node:stream");
  const store = require(path.join(distMain, "store.js"));

  const relPath = "Movies/HlsBounded.mp4";
  const fileSize = 64 * 1024;
  const mp4Header = Buffer.alloc(32);
  mp4Header.writeUInt32BE(24, 0);
  mp4Header.write("ftypisom", 4, "ascii");

  t.mock.method(store, "getLibrarySnapshot", () => ({
    version: 1,
    remote: "gdrive:",
    syncedAt: null,
    seededFromMeta: false,
    space: null,
    files: [
      { Path: relPath, Name: "HlsBounded.mp4", Size: fileSize, MimeType: "video/mp4", ModTime: "2026-01-01T00:00:00Z" },
    ],
  }));
  t.mock.method(store, "getLocalLibraryItemsWithStatus", () => []);
  t.mock.method(store, "getDlnaSettings", () => ({
    cleanedOnly: false,
    deepCleanedOnly: false,
    selectedOnly: false,
    selectedPaths: [],
  }));
  t.mock.method(store, "getOverride", () => null);
  t.mock.method(hostRcloneStreamServer, "ensureStreamServer", async () => ({
    ok: true,
    port: 47123,
    streamBase: "http://127.0.0.1:47123",
  }));

  const prefetchMock = t.mock.method(hostRclonePrefetch, "allowPlaybackPrefetch", () => {});
  const openCalls = [];
  t.mock.method(hostRcloneProxy, "openPlaybackRangeStream", async (p, start, end, options) => {
    openCalls.push({ relPath: p, start, end, options });
    return Readable.from([mp4Header]);
  });

  host.invalidateSharedEntriesCache();
  t.after(() => host.invalidateSharedEntriesCache());

  const src = await host.openHlsSource(host.movieIdFor(relPath));
  assert.ok(src);
  // Header verification prefix read uses readOnlyCache: true and does not call allowPlaybackPrefetch.
  assert.equal(prefetchMock.mock.callCount(), 0);
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].options?.readOnlyCache, true);

  // Bounded createStream(start, end) with end < size - 1 uses readOnlyCache: true and does NOT call allowPlaybackPrefetch.
  const { signal } = new AbortController();
  const boundedStream = await src.createStream(4096, 4096 + 4095, signal);
  for await (const _chunk of boundedStream) {}
  assert.equal(prefetchMock.mock.callCount(), 0);
  assert.equal(openCalls.length, 2);
  assert.equal(openCalls[1].options.signal, signal);
  assert.deepEqual(openCalls[1], {
    relPath,
    start: 4096,
    end: 4096 + 4095,
    options: { size: fileSize, signal, readOnlyCache: true },
  });

  // Full-remainder createStream(offset, size - 1) (as used by spawnLiveStream and ContinuousHlsSession)
  // is treated as open-ended: passes end = undefined, enables prefetch, and omits readOnlyCache.
  const fullRemainderStream = await src.createStream(4096, fileSize - 1, signal);
  for await (const _chunk of fullRemainderStream) {}
  assert.equal(prefetchMock.mock.callCount(), 1);
  assert.deepEqual(prefetchMock.mock.calls[0].arguments, [relPath]);
  assert.equal(openCalls.length, 3);
  assert.equal(openCalls[2].options.signal, signal);
  assert.deepEqual(openCalls[2], {
    relPath,
    start: 4096,
    end: undefined,
    options: { size: fileSize, signal },
  });

  // Open-ended createStream(start, undefined) enables prefetch and omits readOnlyCache.
  const openEndedStream = await src.createStream(0, undefined);
  for await (const _chunk of openEndedStream) {}
  assert.equal(prefetchMock.mock.callCount(), 2);
  assert.deepEqual(prefetchMock.mock.calls[1].arguments, [relPath]);
  assert.equal(openCalls.length, 4);
  assert.deepEqual(openCalls[3], {
    relPath,
    start: 0,
    end: undefined,
    options: { size: fileSize },
  });
});
