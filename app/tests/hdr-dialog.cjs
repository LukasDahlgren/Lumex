const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const options = { title: "HDR movie", type: "info", format: "HDR10", message: "Turn on HDR for this movie?",
  detail: "Windows HDR is off on the playback display.", buttons: ["Enable HDR & play", "Play anyway", "Cancel"], defaultId: 0, cancelId: 2 };

function mainFixture() {
  const ipcMain = new EventEmitter();
  const contents = new EventEmitter();
  const sent = [];
  contents.mainFrame = {};
  contents.isDestroyed = () => false;
  contents.isLoadingMainFrame = () => false;
  contents.send = (channel, prompt) => sent.push({ channel, prompt });
  const window = { isDestroyed: () => false, webContents: contents };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "../dist/main/hdr-prompt.js"), "utf8"), {
    exports, require: (name) => name === "electron" ? { ipcMain } : require(name),
  });
  return { ipcMain, contents, window, sent, ask: () => exports.showHdrPrompt(window, options),
    reply: (id, choice, event = { sender: contents, senderFrame: contents.mainFrame }) =>
      ipcMain.emit("gwatch:hdr-prompt-response", event, id, choice) };
}

test("custom HDR prompt accepts only a matching response from the window's main frame", async () => {
  const fixture = mainFixture();
  let settled = false;
  const result = fixture.ask().then((value) => { settled = true; return value; });
  const { channel, prompt } = fixture.sent[0];
  assert.equal(channel, "gwatch:hdr-prompt");
  fixture.reply("other-request", 0);
  fixture.reply(prompt.id, -1);
  fixture.reply(prompt.id, 999);
  fixture.reply(prompt.id, "0");
  fixture.reply(prompt.id, 0, { sender: {}, senderFrame: fixture.contents.mainFrame });
  fixture.reply(prompt.id, 0, { sender: fixture.contents, senderFrame: {} });
  await Promise.resolve();
  assert.equal(settled, false);
  fixture.reply(prompt.id, 1);
  assert.equal(await result, 1);
  assert.equal(fixture.ipcMain.listenerCount("gwatch:hdr-prompt-response"), 0);
  assert.equal(fixture.contents.eventNames().length, 0);
});

test("closing, crashing or reloading cancels the pending HDR prompt and removes listeners", async () => {
  for (const event of ["destroyed", "render-process-gone", "did-start-navigation"]) {
    const fixture = mainFixture();
    const result = fixture.ask();
    fixture.contents.emit(event, {}, "file:///app.html", false, true);
    assert.equal(await result, options.cancelId);
    assert.equal(fixture.ipcMain.listenerCount("gwatch:hdr-prompt-response"), 0);
    assert.equal(fixture.contents.eventNames().length, 0);
  }
});

test("a replacement HDR prompt cancels the previous request without confusing responses", async () => {
  const fixture = mainFixture();
  const first = fixture.ask();
  const second = fixture.ask();
  assert.equal(await first, options.cancelId);
  fixture.reply(fixture.sent[0].prompt.id, 0);
  assert.equal(fixture.ipcMain.listenerCount("gwatch:hdr-prompt-response"), 1);
  fixture.reply(fixture.sent[1].prompt.id, 0);
  assert.equal(await second, 0);
});

function rendererFixture() {
  let receive;
  const responses = [];
  const nodes = new Map();
  const create = () => {
    const handlers = new Map();
    return { dataset: {}, textContent: "", children: [], classList: { add() {} },
      addEventListener: (event, callback) => handlers.set(event, callback),
      emit: (event, data = {}) => handlers.get(event)?.(data),
      replaceChildren() { this.children = []; }, append(child) { this.children.push(child); },
      focus() { document.activeElement = this; },
    };
  };
  const document = { activeElement: null, createElement: create, getElementById: (id) => nodes.get(id) };
  for (const id of ["hdrDialog", "hdrActions", "hdrHeading", "hdrDetail", "hdrFormat", "closeHdrDialogBtn"]) nodes.set(id, create());
  const dialog = nodes.get("hdrDialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.emit("close"); };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "../src/renderer/hdr-dialog.js"), "utf8"), {
    document, window: { gwatch: {
      onHdrPrompt: (callback) => { receive = callback; },
      respondHdrPrompt: (...args) => responses.push(args),
    } },
  });
  return { document, dialog, nodes, responses, show: (overrides = {}) => receive({ ...options, id: "request-1", ...overrides }) };
}

test("custom HDR dialog renders safe text, focuses the primary action and responds once", () => {
  const fixture = rendererFixture();
  fixture.show({ detail: "<img onerror=bad()>" });
  assert.equal(fixture.dialog.open, true);
  assert.equal(fixture.nodes.get("hdrDetail").textContent, "<img onerror=bad()>");
  assert.equal(fixture.document.activeElement.textContent, "Enable HDR & play");
  const buttons = fixture.nodes.get("hdrActions").children;
  assert.deepEqual(buttons.map((button) => button.textContent), ["Cancel", "Play anyway", "Enable HDR & play"]);
  buttons[2].emit("click");
  buttons[2].emit("click");
  assert.equal(fixture.dialog.open, false);
  assert.deepEqual(fixture.responses, [["request-1", 0]]);
});

test("Escape, close button and programmatic dismissal all cancel playback", () => {
  for (const action of ["escape", "close-button", "close"]) {
    const fixture = rendererFixture();
    fixture.show();
    if (action === "escape") fixture.dialog.emit("cancel", { preventDefault() {} });
    if (action === "close-button") fixture.nodes.get("closeHdrDialogBtn").emit("click");
    if (action === "close") fixture.dialog.close();
    assert.deepEqual(fixture.responses, [["request-1", options.cancelId]]);
    assert.equal(fixture.dialog.open, false);
  }
});
