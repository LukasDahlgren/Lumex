const assert = require("node:assert/strict");
const test = require("node:test");
const { DriveRequestTrace, isDriveRequestTraceEnabled } = require("../dist/main/drive-request-trace");

const record = (msg, source = "fshttp/http.go:343") => JSON.stringify({ msg, source }) + "\n";
const request = (pointer, path, headers = "", host = "www.googleapis.com") => (
  record(">".repeat(60)) +
  record(`HTTP REQUEST (req ${pointer})`) +
  record(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${headers}\r\n`) +
  record(">".repeat(60))
);
const response = (pointer, message) => (
  record("<".repeat(60)) +
  record(`HTTP RESPONSE (req ${pointer})`) +
  record(message) +
  record("<".repeat(60))
);

test("Drive request diagnostics require explicit opt-in", () => {
  const prior = process.env.GWATCH_TRACE_DRIVE_REQUESTS;
  try {
    delete process.env.GWATCH_TRACE_DRIVE_REQUESTS;
    assert.equal(isDriveRequestTraceEnabled(), false);
    process.env.GWATCH_TRACE_DRIVE_REQUESTS = " YES ";
    assert.equal(isDriveRequestTraceEnabled(), true);
  } finally {
    if (prior === undefined) delete process.env.GWATCH_TRACE_DRIVE_REQUESTS;
    else process.env.GWATCH_TRACE_DRIVE_REQUESTS = prior;
  }
});

test("counts media and metadata GET attempts, correlates results, and filters raw dump data", () => {
  const events = [];
  const normalLogs = [];
  let attempt = 0;
  const trace = new DriveRequestTrace(line => normalLogs.push(line), event => events.push(event), () => ++attempt);
  const normalError = record("googleapi: Error 403 downloadQuotaExceeded for movie.mkv", "serve/http/http.go:429");
  const input =
    request("0x1", "/drive/v3/files/private-id?alt=media&key=secret", "Authorization: XXXX\nRange: bytes=0-2047\r\n") +
    request("0x2", "/drive/v3/files/private-id?fields=size") +
    request("0x3", "/drive/v3/files?q=private-id") +
    request("0x4", "/drive/v3/files/private-id?alt=media", "", "localhost") +
    response("0x2", "HTTP/2.0 200 OK\r\nSet-Cookie: private-cookie\r\n") +
    response("0x1", "HTTP/1.1 403 Forbidden\r\n\r\n") +
    response("0x3", "HTTP/1.1 200 OK\r\n\r\n") +
    response("0x4", "HTTP/1.1 200 OK\r\n\r\n") +
    normalError +
    request("0x1", "/drive/v3/files/private-id?alt=media", "Range: bytes=0-2047\r\n") +
    response("0x1", "Error: dial endpoint private-host failed") +
    request("0x5", "/drive/v3/files/private-id?alt=media", "Range: private-range\r\n", "drive.googleapis.com") +
    response("0x5", "HTTP/2.0 206 Partial Content\r\n\r\n");

  for (let offset = 0; offset < input.length; offset += 53) trace.push(input.slice(offset, offset + 53));
  assert.deepEqual(normalLogs, [normalError]);
  assert.deepEqual(events, [
    { event: "request", attempt: 1, kind: "media", range: "bytes=0-2047" },
    { event: "request", attempt: 2, kind: "metadata", range: null },
    { event: "result", attempt: 2, status: 200 },
    { event: "result", attempt: 1, status: 403 },
    { event: "request", attempt: 3, kind: "media", range: "bytes=0-2047" },
    { event: "result", attempt: 3, status: "transport-error" },
    { event: "request", attempt: 4, kind: "media", range: null },
    { event: "result", attempt: 4, status: 206 },
  ]);
});

test("recognizes rclone 1.70.3's generic slog source and keeps ordinary stderr records", () => {
  const events = [];
  const normalLogs = [];
  const trace = new DriveRequestTrace(line => normalLogs.push(line), event => events.push(event), () => 1);
  const oldSource = "slog/logger.go:256";
  const ordinary = record("Failed to open a movie", oldSource);
  const input = request("0x1", "/drive/v3/files/private-id?alt=media") + response("0x1", "HTTP/1.1 206 Partial Content");
  trace.push(ordinary + input.replaceAll("fshttp/http.go:343", oldSource) + ordinary);
  assert.deepEqual(normalLogs, [ordinary, ordinary]);
  assert.deepEqual(events, [
    { event: "request", attempt: 1, kind: "media", range: null },
    { event: "result", attempt: 1, status: 206 },
  ]);
});
