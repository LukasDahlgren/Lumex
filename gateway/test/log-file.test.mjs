import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLogFile } from "../src/log-file.mjs";

test("the log file is size-limited, keeps one older file and never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-gateway-log-"));
  try {
    const file = path.join(dir, "gateway.log");
    fs.writeFileSync(file, "earlier\n");
    const log = createLogFile(file, { maxBytes: 20 });
    log("one");
    assert.equal(fs.readFileSync(file, "utf8"), "earlier\none\n");
    log("a longer line");
    log("another long line");
    assert.equal(fs.readFileSync(file, "utf8"), "another long line\n");
    assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "a longer line\n");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["gateway.log", "gateway.log.1"]);
    createLogFile(path.join(dir, "missing", "gateway.log"))("lost");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
