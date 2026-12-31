const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const config = require(path.join(dist, "main/config"));
const folders = require(path.join(dist, "main/folders"));
const events = require(path.join(dist, "main/sync-events"));
const { SyncEngine } = require(path.join(dist, "main/sync-engine"));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-folders-test-"));
  config.getDataDir = () => root;
  folders.loadFolders();
  const sent = [];
  events.setSyncSink((endpoint, payload) => sent.push({ endpoint, payload }));
  t.after(() => {
    events.setSyncSink(null);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("lumex-folders-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, sent };
}

test("folders persist multiple memberships, rename and safe deletion without Drive operations", (t) => {
  const { root, sent } = fixture(t);
  const one = folders.createFolder(" Weekend ");
  const two = folders.createFolder("Favorites");
  folders.setFolderMembership(one, "Movie.mkv", true);
  folders.setFolderMembership(two, "Movie.mkv", true);
  const count = sent.length;
  folders.setFolderMembership(one, "Movie.mkv", true);
  assert.equal(sent.length, count, "adding a movie twice is a no-op");
  folders.renameFolder(one, "Watch next");
  folders.loadFolders();
  assert.deepEqual(folders.getFolders()[one], { name: "Watch next", paths: ["Movie.mkv"] });
  folders.setFolderMembership(one, "Movie.mkv", false);
  assert.deepEqual(folders.getFolders()[two].paths, ["Movie.mkv"]);
  folders.deleteFolder(one);
  assert.equal(folders.getFolders()[one], undefined);
  assert.deepEqual(folders.getFolders()[two].paths, ["Movie.mkv"]);
  assert.ok(sent.every((op) => op.endpoint.startsWith("/api/folders/")));
  assert.deepEqual(fs.readdirSync(root), ["movie-folders.json"]);
});

test("restoring a deleted folder recreates it under a new ID with its members", (t) => {
  const { sent } = fixture(t);
  const id = folders.createFolder("Weekend");
  folders.setFolderMembership(id, "Movie.mkv", true);
  folders.setFolderMembership(id, "@local/device/Local.mkv", true);
  const snapshot = folders.getFolders()[id];
  folders.deleteFolder(id);
  sent.length = 0;
  const restored = folders.restoreFolder(snapshot.name, [...snapshot.paths, "Movie.mkv", "../escape.mkv"]);
  assert.notEqual(restored, id, "the cloud tombstones deleted IDs");
  assert.deepEqual(folders.getFolders()[restored], { name: "Weekend", paths: ["Movie.mkv", "@local/device/Local.mkv"] });
  assert.deepEqual(sent.map((op) => op.endpoint), ["/api/folders/create", "/api/folders/member"]);
  assert.deepEqual(sent[1].payload, { id: restored, path: "Movie.mkv", included: true });
  folders.loadFolders();
  assert.deepEqual(folders.getFolders()[restored].paths, ["Movie.mkv", "@local/device/Local.mkv"]);
});

test("cloud pulls preserve local movie membership and do not echo sync mutations", (t) => {
  const { sent } = fixture(t);
  const id = folders.createFolder("Favorites");
  folders.setFolderMembership(id, "@local/device/Local.mkv", true);
  assert.equal(sent.length, 1, "local paths must never enter the sync queue");
  folders.applyFolders({ [id]: { name: "Renamed on laptop", paths: ["Movie.mkv"] } });
  assert.deepEqual(folders.getFolders()[id].paths, ["Movie.mkv", "@local/device/Local.mkv"]);
  assert.equal(sent.length, 1);
  folders.renameFolderMovie("Movie.mkv", "Renamed.mkv");
  folders.removeFolderMovie("Renamed.mkv");
  assert.deepEqual(folders.getFolders()[id].paths, ["@local/device/Local.mkv"]);
  folders.applyFolders({});
  assert.deepEqual(folders.getFolders(), {});
  assert.equal(sent.length, 1);
});

test("folder validation and durable queue failures preserve the previous state", (t) => {
  fixture(t);
  for (const name of ["", " ", "x".repeat(101), "bad\0name"]) assert.throws(() => folders.createFolder(name));
  const id = folders.createFolder("Favorites");
  const before = folders.getFolders();
  events.setSyncSink(() => { throw new Error("disk full"); });
  assert.throws(() => folders.renameFolder(id, "Lost edit"), /disk full/);
  assert.throws(() => folders.deleteFolder(id), /disk full/);
  assert.throws(() => folders.setFolderMembership(id, "Movie.mkv", true), /disk full/);
  assert.deepEqual(folders.getFolders(), before);
  events.setSyncSink(null);
  assert.throws(() => folders.createFolder("Offline without setup"), /Set up cloud sync/);
});

test("library lifecycle keeps folder memberships attached to remote and local movies", (t) => {
  const { root } = fixture(t);
  for (const [getter, name] of [["getLibraryCachePath", "library-cache.json"], ["getLocalLibraryPath", "local-library.json"],
    ["getMetaCachePath", "media-cache.json"], ["getPosterCachePath", "poster-cache.json"], ["getOverridesPath", "media-overrides.json"]]) {
    config[getter] = () => path.join(root, name);
  }
  fs.writeFileSync(config.getMetaCachePath(), "{}");
  const store = require(path.join(dist, "main/store"));
  store.loadAllCaches();
  const id = folders.createFolder("Favorites");
  store.upsertLibraryItem("Movie.mkv");
  folders.setFolderMembership(id, "Movie.mkv", true);
  store.renameLibraryItem("Movie.mkv", "Renamed.mkv");
  assert.deepEqual(folders.getFolders()[id].paths, ["Renamed.mkv"]);
  store.setLibrarySnapshot([], null, null);
  assert.deepEqual(folders.getFolders()[id].paths, []);
  const diskPath = path.join(root, "Local.mkv");
  const renamedDiskPath = path.join(root, "Renamed local.mkv");
  fs.writeFileSync(diskPath, "fixture");
  const local = store.upsertLocalLibraryItem(diskPath).item;
  folders.setFolderMembership(id, local.path, true);
  fs.renameSync(diskPath, renamedDiskPath);
  const renamed = store.renameLocalLibraryItem(local.path, renamedDiskPath);
  assert.deepEqual(folders.getFolders()[id].paths, [renamed.path]);
  store.removeLocalLibraryItem(renamed.path);
  assert.deepEqual(folders.getFolders()[id].paths, []);
  assert.equal(fs.readFileSync(renamedDiskPath, "utf8"), "fixture");
});

test("offline folder operations survive restart and pull only the changed folder domain", async (t) => {
  const { root } = fixture(t);
  const filename = path.join(root, "outbox.json");
  const first = new SyncEngine({ filename, url: "http://localhost", token: "fixture", bootstrap: () => ({}),
    request: async () => { throw Error("offline"); }, apply: () => {} });
  events.setSyncSink((endpoint, payload) => first.enqueue(endpoint, payload));
  const id = folders.createFolder("Weekend");
  folders.setFolderMembership(id, "Movie.mkv", true);
  await first.flush(); first.stop();
  const pending = JSON.parse(fs.readFileSync(filename)).pending;
  assert.equal(pending.length, 3);
  const state = { library: { files: [] }, overrides: {}, meta: {}, posters: {}, preferences: {}, progress: {}, history: [],
    folders: { [id]: { name: "Weekend", paths: ["Movie.mkv"] } } };
  const revisions = Object.fromEntries(Object.keys(state).map((domain) => [domain, "1"]));
  const patches = []; let calls = 0;
  const second = new SyncEngine({ filename, url: "http://localhost", token: "fixture", bootstrap: () => ({}),
    request: async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.includeFolders, true);
      if (!calls++) {
        assert.deepEqual(body.operations, pending);
        return { ok: true, json: async () => ({ acknowledged: pending.map((op) => op.id), partial: true, state, revisions }) };
      }
      return { ok: true, json: async () => ({ acknowledged: [], partial: true,
        state: { folders: { [id]: { name: "Updated on laptop", paths: ["Movie.mkv"] } } }, revisions: { ...revisions, folders: "2" } }) };
    }, apply: (patch) => { patches.push(patch); if (patch.folders) folders.applyFolders(patch.folders); } });
  t.after(() => second.stop());
  await second.flush(); await second.flush();
  assert.equal(second.getStatus().pending, 0);
  assert.deepEqual(Object.keys(patches[1]), ["folders"]);
  assert.equal(folders.getFolders()[id].name, "Updated on laptop");
});

test("franchise kind persists through create, restore, and legacy cloud pulls", (t) => {
  const { sent } = fixture(t);
  const id = folders.createFolder("Dune", "franchise");
  assert.deepEqual(folders.getFolders()[id], { name: "Dune", paths: [], kind: "franchise" });
  assert.deepEqual(sent[0], { endpoint: "/api/folders/create", payload: { id, name: "Dune", kind: "franchise" } });
  folders.loadFolders();
  assert.equal(folders.getFolders()[id].kind, "franchise");
  // Older servers that do not return `kind` must not clear a locally known franchise kind.
  folders.applyFolders({ [id]: { name: "Dune", paths: ["Dune.2021.mkv"] } });
  assert.equal(folders.getFolders()[id].kind, "franchise");
  const restored = folders.restoreFolder("Dune", ["Dune.2021.mkv"], "franchise");
  assert.equal(folders.getFolders()[restored].kind, "franchise");
  const custom = folders.createFolder("Weekend");
  assert.equal(folders.getFolders()[custom].kind, undefined);
  assert.equal(folders.setFolderKindLocal(custom, "franchise"), true);
  assert.equal(folders.setFolderKindLocal(custom, "franchise"), false);
  assert.equal(folders.getFolders()[custom].kind, "franchise");
});
