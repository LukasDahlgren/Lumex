const { test } = require("node:test");
const assert = require("node:assert/strict");
const { finishCleanSwap } = require("../dist/main/clean-swap.js");

function fixture(original = "Movie.mkv") {
  const target = "Movie.mkv";
  const swap = { original, target, stage: "stage", backup: "backup", originalId: "old",
    stagedId: "new", originalSize: 10, originalModTime: "old time", meta: {} };
  const old = { ID: "old", Size: 10, ModTime: "old time" };
  const clean = { ID: "new", Size: 8, ModTime: "new time" };
  const files = new Map([[original, old], ["stage", clean]]);
  const commits = [];
  const ops = {
    stat: async (name) => files.get(name) ?? null,
    move: async (from, to) => {
      assert.ok(files.has(from));
      assert.ok(!files.has(to));
      files.set(to, files.get(from));
      files.delete(from);
    },
    trash: async (name) => { files.delete(name); },
    commit: (file) => commits.push(file),
  };
  return { swap, old, clean, files, ops, commits };
}

test("failed publish restores the original and discards the stage", async () => {
  const { swap, ops, files, old, commits } = fixture();
  const move = ops.move;
  ops.move = async (from, to) => {
    if (from === "stage") throw new Error("move failed");
    await move(from, to);
  };
  assert.equal(await finishCleanSwap(swap, ops, true), false);
  assert.deepEqual([...files], [[swap.target, old]]);
  assert.deepEqual(commits, []);
});

test("successful publish is recognized even if the command times out", async () => {
  const { swap, ops, files, clean, commits } = fixture();
  const move = ops.move;
  ops.move = async (from, to) => {
    await move(from, to);
    throw new Error("timed out");
  };
  assert.equal(await finishCleanSwap(swap, ops, true), true);
  assert.deepEqual([...files], [[swap.target, clean]]);
  assert.deepEqual(commits, [clean]);
});

test("startup recovery restores an original parked before interruption", async () => {
  const { swap, ops, files, old } = fixture();
  await ops.move(swap.original, swap.backup);
  assert.equal(await finishCleanSwap(swap, ops, false), false);
  assert.deepEqual([...files], [[swap.original, old]]);
});

test("startup recovery verifies the published copy before retiring the backup", async () => {
  const { swap, ops, files, clean, commits } = fixture();
  await ops.move(swap.original, swap.backup);
  await ops.move(swap.stage, swap.target);
  assert.equal(await finishCleanSwap(swap, ops, false), true);
  assert.deepEqual([...files], [[swap.target, clean]]);
  assert.deepEqual(commits, [clean]);
});

test("a conflicting destination leaves the backup and stage available", async () => {
  const { swap, ops, files, old, clean } = fixture();
  await ops.move(swap.original, swap.backup);
  files.set(swap.target, { ID: "other" });
  await assert.rejects(finishCleanSwap(swap, ops, false), /changed/);
  assert.equal(files.get(swap.backup), old);
  assert.equal(files.get(swap.stage), clean);
});

test("an extension change keeps the original through publication", async () => {
  const { swap, ops, files, old, clean } = fixture("Movie.mp4");
  const move = ops.move;
  ops.move = async (from, to) => {
    assert.equal(files.get(swap.original), old);
    await move(from, to);
  };
  assert.equal(await finishCleanSwap(swap, ops, true), true);
  assert.deepEqual([...files], [[swap.target, clean]]);
});

test("a replacement original is never trashed after an extension change", async () => {
  const { swap, ops, files, clean } = fixture("Movie.mp4");
  const changed = { ID: "other" };
  await ops.move(swap.stage, swap.target);
  files.set(swap.original, changed);
  assert.equal(await finishCleanSwap(swap, ops, false), true);
  assert.equal(files.get(swap.original), changed);
  assert.equal(files.get(swap.target), clean);
});

test("backends without stable object IDs (S3, R2, B2, SFTP) publish and recover by size and modTime", async () => {
  const { swap, ops, files, old, clean, commits } = fixture();
  delete old.ID;
  delete clean.ID;
  swap.originalId = "";
  swap.stagedId = "";
  swap.stagedSize = clean.Size;
  swap.stagedModTime = clean.ModTime;
  assert.equal(await finishCleanSwap(swap, ops, true), true);
  assert.deepEqual([...files], [[swap.target, clean]]);
  assert.deepEqual(commits, [clean]);
});
