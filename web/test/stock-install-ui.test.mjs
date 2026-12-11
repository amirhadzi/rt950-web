import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { prepareStockSsb } from "../js/stock-ssb.mjs";
import { StockInstallUI } from "../js/stock-install-ui.mjs";
import { SerialTransport } from "../js/transports.mjs";
import { StockReaderClient, STOCK_READER } from "../js/stock-reader.mjs";
import { FirmwareFlasher, bootCrc16 } from "../js/flasher.mjs";
import { parseFirmware } from "../js/firmware.mjs";
import { firmware, packageParts } from "./firmware-fixtures.mjs";
import { stockInput, referenceCrc32, syntheticSsb, syntheticSsbSource } from "./stock-install-fixtures.mjs";

const ids = [
  "recovery-file", "firmware-file", "latest", "connect", "reader-install",
  "reader-resume", "capture", "save", "saved-file", "check", "install",
  "disconnect", "cancel", "stock-confirm", "reader-confirm", "unsigned",
  "install-confirm", "status", "progress", "recovery-summary",
  "firmware-summary", "release-notes", "backup-summary", "ssb-skip", "ssb-warning",
];
class Element {
  constructor(id = "") {
    this.id = id;
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this.files = [];
    this.value = "";
    this.textContent = "";
    this.events = new Map();
    this.classes = new Set();
    this.classList = { toggle: (name, enabled) =>
      enabled ? this.classes.add(name) : this.classes.delete(name) };
  }
  addEventListener(name, callback) {
    if (!this.events.has(name)) this.events.set(name, []);
    this.events.get(name).push(callback);
  }
  async fire(name) {
    if (this.disabled) return;
    await Promise.all((this.events.get(name) ?? []).map((f) => f()));
  }
  removeAttribute(name) { delete this[name]; }
  click() { this.clicked = true; return this.fire("click"); }
  remove() { this.removed = true; }
}
function documentFixture() {
  const controls = new Map(ids.map((id) => ["stock-" + id, new Element("stock-" + id)]));
  const anchors = [];
  return {
    controls, anchors,
    body: { append: (node) => anchors.push(node) },
    createElement: () => new Element(),
    getElementById(id) {
      assert.ok(controls.has(id), "controller requested a missing DOM element: " + id);
      return controls.get(id);
    },
  };
}
function replaceGlobal(t, name, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
}
function controller(t, { blocked = false } = {}) {
  let blockedValue = blocked, changes = 0, released = 0;
  replaceGlobal(t, "isSecureContext", true);
  replaceGlobal(t, "navigator", {
    serial: {},
    wakeLock: { request: async () => ({ release: async () => { released++; } }) },
  });
  const doc = documentFixture(), events = [];
  const ui = new StockInstallUI({
    document: doc, blocked: () => blockedValue, changed: () => { changes++; },
    activity: (...args) => events.push(args), notice: () => {},
  });
  return {
    ui, doc, events,
    get changes() { return changes; },
    get released() { return released; },
    setBlocked(value) { blockedValue = value; ui.availability(); },
  };
}
function cable() {
  return {
    kind: "serial", baudRate: 115200, closes: 0,
    async close() { this.closes++; },
    async read() { throw new Error("Unexpected device read in controller test"); },
    async write() { throw new Error("Unexpected device write in controller test"); },
  };
}
function selectedFile(bytes, name = "original.fbin") {
  const snapshot = bytes.slice();
  return { name, size: snapshot.length, arrayBuffer: async () => snapshot.slice().buffer };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function files(ui) {
  ui.stockHash = "b".repeat(64);
  ui.firmware = await parseFirmware(firmware());
  ui.availability();
}
function acknowledgements(ui) {
  for (const id of ["stock-confirm", "reader-confirm", "unsigned", "install-confirm"])
    ui.$(id).checked = true;
  ui.availability();
}
async function capturedUI(t) {
  const context = controller(t), { ui } = context, input = stockInput();
  await files(ui);
  acknowledgements(ui);
  ui.transport = cable();
  ui.reader = new StockReaderClient({ transport: ui.transport });
  ui.readerReady = ui.readerWritten = true;
  t.mock.method(StockReaderClient.prototype, "capture", async function ({ signal, onProgress }) {
    assert.equal(this.transport, ui.transport);
    assert.equal(signal.aborted, false);
    onProgress({ stage: "backup", canCancel: true, completed: input.spi.length, total: input.spi.length });
    return { ...input, capacity: input.spi.length };
  });
  t.mock.method(StockReaderClient.prototype, "inspect", async function ({ signal, onProgress } = {}) {
    assert.equal(this.transport, ui.transport);
    if (signal?.aborted) throw new Error("Read cancelled");
    onProgress?.({ stage: "backup", canCancel: true });
    return { uid: input.uid, capacity: input.spi.length, marker: input.marker, icons: input.icons };
  });
  t.mock.method(StockReaderClient.prototype, "flashCrc", async () => ({
    capacity: input.spi.length, crc32: referenceCrc32(input.spi),
  }));
  ui.availability();
  await ui.$("capture").fire("click");
  assert.ok(ui.captured);
  return { ...context, input };
}
async function savedUI(t) {
  const context = await capturedUI(t), { ui } = context;
  ui.$("saved-file").files = [selectedFile(ui.captured.bytes)];
  await ui.$("saved-file").fire("change");
  assert.ok(ui.savedBytes);
  return context;
}

test("controller DOM elements exist once in the integrated first-install page", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  for (const id of ids)
    assert.equal(html.split('id="stock-' + id + '"').length - 1, 1, id);
});

test("initial connection requires files secure context and Web Serial", async (t) => {
  const { ui } = controller(t);
  assert.equal(ui.active, false);
  assert.equal(ui.$("connect").disabled, true);
  await files(ui);
  assert.equal(ui.$("connect").disabled, false);
  Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: false });
  ui.availability();
  assert.equal(ui.$("connect").disabled, true);
  Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });
  navigator.serial = undefined;
  ui.availability();
  assert.equal(ui.$("connect").disabled, true);
});

test("normal-console ownership and a running operation block new stock work", async (t) => {
  const context = controller(t, { blocked: true }), { ui } = context;
  await files(ui);
  let calls = 0;
  t.mock.method(SerialTransport, "request", async () => { calls++; return cable(); });
  await ui.connect();
  await ui.run(() => { calls++; });
  assert.equal(calls, 0);
  context.setBlocked(false);
  const gate = deferred(), entered = deferred();
  const running = ui.run(async () => { entered.resolve(); await gate.promise; });
  await entered.promise;
  assert.equal(ui.active, true);
  assert.equal(ui.$("connect").disabled, true);
  assert.equal(ui.$("recovery-file").disabled, true);
  await ui.run(() => { calls++; });
  assert.equal(calls, 0);
  gate.resolve();
  await running;
  assert.equal(ui.busy, false);
  assert.equal(context.released, 1);
});

test("port chooser starts on click and a failed choice leaves the flow retryable", async (t) => {
  const { ui } = controller(t);
  await files(ui);
  const gate = deferred(), order = [];
  t.mock.method(SerialTransport, "request", () => { order.push("chooser"); return gate.promise; });
  const pending = ui.connect();
  assert.deepEqual(order, ["chooser"]);
  assert.equal(ui.busy, true);
  gate.reject(new Error("No cable selected"));
  await pending;
  assert.equal(ui.active, false);
  assert.equal(ui.$("connect").disabled, false);
  assert.match(ui.$("status").textContent, /No cable selected/);
});

test("failed file selection clears firmware and cannot open the cable", async (t) => {
  const { ui } = controller(t);
  await files(ui);
  ui.$("firmware-file").files = [selectedFile(new Uint8Array([1, 2, 3]), "bad.ffw")];
  await ui.$("firmware-file").fire("change");
  assert.equal(ui.firmware, null);
  assert.equal(ui.$("connect").disabled, true);
  assert.equal(ui.$("status").classes.has("error"), true);
});

test("reader resume must succeed before capture and disconnect invalidates readiness", async (t) => {
  const { ui } = controller(t);
  await files(ui);
  ui.transport = cable();
  ui.availability();
  assert.equal(ui.$("capture").disabled, true);
  let attempts = 0;
  t.mock.method(StockReaderClient.prototype, "inspect", async function ({ signal }) {
    attempts++;
    assert.ok(signal instanceof AbortSignal);
    if (attempts === 1) throw new Error("Reader did not start");
  });
  await ui.$("reader-resume").fire("click");
  assert.equal(ui.readerReady, false);
  assert.equal(ui.$("capture").disabled, true);
  assert.equal(ui.$("reader-resume").disabled, false);
  await ui.$("reader-resume").fire("click");
  assert.equal(ui.readerReady, true);
  assert.equal(ui.$("capture").disabled, false);
  const first = ui.transport;
  await ui.$("disconnect").fire("click");
  assert.equal(first.closes, 1);
  assert.equal(ui.readerReady, false);
  assert.equal(ui.reader, null);
  assert.equal(ui.prepared, null);
  const second = cable();
  t.mock.method(SerialTransport, "request", async () => second);
  await ui.connect();
  assert.equal(ui.$("reader-resume").disabled, false);
  assert.equal(ui.$("capture").disabled, true);
  await ui.$("reader-resume").fire("click");
  assert.equal(ui.reader.transport, second);
  assert.equal(ui.readerReady, true);
});

test("cancelled capture clears old proof and permits another read", async (t) => {
  const { ui } = await capturedUI(t);
  ui.savedBytes = ui.captured.bytes;
  ui.prepared = { stale: true };
  const entered = deferred();
  t.mock.method(StockReaderClient.prototype, "capture", ({ signal, onProgress }) => {
    onProgress({ stage: "backup", canCancel: true });
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      const error = new Error("Read cancelled"); error.name = "AbortError"; reject(error);
    }, { once: true }));
  });
  const pending = ui.$("capture").fire("click");
  await entered.promise;
  assert.equal(ui.captured, null);
  assert.equal(ui.savedBytes, null);
  assert.equal(ui.prepared, null);
  assert.equal(ui.$("cancel").disabled, false);
  await ui.$("cancel").fire("click");
  await pending;
  assert.equal(ui.busy, false);
  assert.equal(ui.abort, null);
  assert.equal(ui.$("capture").disabled, false);
  assert.equal(ui.$("check").disabled, true);
  assert.match(ui.$("status").textContent, /Read cancelled/);
});

test("download alone grants no proof; exact reopened bytes unlock only the checks", async (t) => {
  const { ui, doc } = await capturedUI(t);
  let blob;
  t.mock.method(URL, "createObjectURL", (value) => { blob = value; return "blob:synthetic"; });
  t.mock.method(URL, "revokeObjectURL", () => {});
  t.mock.method(globalThis, "setTimeout", (fn) => { fn(); return 0; });
  await ui.$("save").fire("click");
  assert.equal(doc.anchors.length, 1);
  assert.equal(doc.anchors[0].clicked, true);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), ui.captured.bytes);
  assert.equal(ui.savedBytes, null);
  assert.equal(ui.$("check").disabled, true);
  ui.$("saved-file").files = [selectedFile(ui.captured.bytes.slice(0, -1))];
  await ui.$("saved-file").fire("change");
  assert.equal(ui.savedBytes, null);
  assert.match(ui.$("status").textContent, /does not match/);
  ui.$("saved-file").files = [selectedFile(ui.captured.bytes)];
  await ui.$("saved-file").fire("change");
  assert.ok(ui.savedBytes);
  assert.equal(ui.$("check").disabled, false);
  assert.equal(ui.$("install").disabled, true);
});

test("real preflight proof is invalidated by changed acknowledgements or a new saved file", async (t) => {
  const { ui } = await savedUI(t);
  await ui.$("check").fire("click");
  assert.ok(ui.prepared?.preflight.initialStock);
  assert.equal(ui.$("install").disabled, false);
  ui.$("unsigned").checked = false;
  await ui.$("unsigned").fire("change");
  assert.equal(ui.prepared, null);
  assert.equal(ui.$("install").disabled, true);
  assert.equal(ui.$("check").disabled, true);
  ui.$("unsigned").checked = true;
  await ui.$("unsigned").fire("change");
  await ui.$("check").fire("click");
  ui.$("saved-file").files = [selectedFile(new Uint8Array(1))];
  await ui.$("saved-file").fire("change");
  assert.equal(ui.prepared, null);
  assert.equal(ui.savedBytes, null);
  assert.equal(ui.$("install").disabled, true);
});

test("read-only preflight cancellation reaches the reader and never produces install proof", async (t) => {
  const { ui } = await savedUI(t), entered = deferred();
  t.mock.method(StockReaderClient.prototype, "flashCrc", ({ signal }) => {
    assert.ok(signal instanceof AbortSignal);
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort",
      () => reject(new Error("Checksum read cancelled")), { once: true }));
  });
  const pending = ui.$("check").fire("click");
  await entered.promise;
  assert.equal(ui.$("cancel").disabled, false);
  await ui.$("cancel").fire("click");
  await pending;
  assert.equal(ui.prepared, null);
  assert.equal(ui.communityWritten, false);
  assert.equal(ui.$("check").disabled, false);
  assert.equal(ui.$("install").disabled, true);
});

test("pre-write failure keeps reader usable but clears approval for a fresh check", async (t) => {
  const { ui } = await savedUI(t);
  await ui.$("check").fire("click");
  const original = ui.transport;
  t.mock.method(FirmwareFlasher.prototype, "install", async ({ onProgress }) => {
    onProgress({ stage: "preflight", canCancel: true });
    const error = new Error("Radio changed before writing"); error.wrote = false; throw error;
  });
  await ui.$("install").fire("click");
  assert.equal(ui.transport, original);
  assert.equal(ui.readerReady, true);
  assert.equal(ui.communityWritten, false);
  assert.equal(ui.prepared, null);
  assert.equal(ui.$("check").disabled, false);
});

test("write boundary disables cancellation and a verified result closes the first-install cable", async (t) => {
  const { ui } = await savedUI(t);
  await ui.$("check").fire("click");
  const entered = deferred(), finish = deferred(), original = ui.transport;
  let writeSignal;
  t.mock.method(FirmwareFlasher.prototype, "install", async ({ signal, onProgress, preflight, backup }) => {
    assert.ok(preflight.initialStock && backup.uid);
    writeSignal = signal;
    onProgress({ stage: "mcu", canCancel: false });
    entered.resolve();
    await finish.promise;
    return { complete: true };
  });
  const pending = ui.$("install").fire("click");
  await entered.promise;
  assert.equal(ui.communityWritten, true);
  assert.equal(ui.$("cancel").disabled, true);
  await ui.$("cancel").fire("click");
  assert.equal(writeSignal.aborted, false);
  finish.resolve();
  await pending;
  assert.equal(ui.done, true);
  assert.equal(original.closes, 1);
  assert.equal(ui.transport, null);
  assert.equal(ui.prepared, null);
  assert.equal(ui.$("capture").disabled, true);
  assert.equal(ui.$("connect").disabled, true);
  assert.match(ui.$("status").textContent, /Installation complete/);
});

test("partial community installation closes ownership and blocks a new original capture", async (t) => {
  const { ui } = await savedUI(t);
  await ui.$("check").fire("click");
  const original = ui.transport;
  t.mock.method(FirmwareFlasher.prototype, "install", async ({ onProgress }) => {
    onProgress({ stage: "mcu", canCancel: false });
    const error = new Error("Block not acknowledged"); error.wrote = true; throw error;
  });
  await ui.$("install").fire("click");
  assert.equal(original.closes, 1);
  assert.equal(ui.done, false);
  assert.equal(ui.communityWritten, true);
  assert.equal(ui.prepared, null);
  assert.match(ui.$("status").textContent, /incomplete.*Recovery/);
  ui.transport = cable();
  ui.availability();
  for (const id of ["reader-install", "reader-resume", "capture", "check", "install"])
    assert.equal(ui.$(id).disabled, true, id);
  await assert.rejects(ui.capture(), /Reconnect/);
});

test("an interrupted real reader upload offers retry and resume, not capture", async (t) => {
  const { ui } = controller(t);
  await files(ui);
  acknowledgements(ui);
  const image = new Uint8Array(await readFile(new URL("../reader/ferrite-reader-0.9.9.btf", import.meta.url)));
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, STOCK_READER.path);
    return new Response(image, { status: 200, headers: { "content-length": String(image.length) } });
  });
  const port = cable(), queue = [];
  port.discardInput = async () => { queue.length = 0; };
  port.read = async ({ timeoutMs }) => {
    if (queue.length) return queue.shift();
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    return new Uint8Array();
  };
  port.write = async (bytes) => {
    if (bytes[0] !== 0xaa) return;
    if (bytes[1] === 3) throw new Error("Synthetic interrupted MCU transfer");
    const reply = Uint8Array.of(0xaa, bytes[1], 0, 6, 0, 0, 0, 0, 0x55);
    const crc = bootCrc16(reply.subarray(1, 6));
    reply[6] = crc >>> 8; reply[7] = crc & 255; queue.push(reply);
  };
  ui.transport = port;
  ui.availability();
  await ui.$("reader-install").fire("click");
  assert.equal(ui.readerWritten, true);
  assert.equal(ui.readerReady, false);
  assert.equal(ui.$("reader-install").disabled, false);
  assert.equal(ui.$("reader-resume").disabled, false);
  assert.equal(ui.$("capture").disabled, true);
  assert.match(ui.$("status").textContent, /startup is unconfirmed|retry.*reader/);
});

test("unload warning follows cable ownership and an unsaved capture", async (t) => {
  const { ui } = await capturedUI(t);
  assert.equal(ui.needsUnloadWarning, true);
  await ui.run(() => ui.close());
  assert.equal(ui.active, false);
  assert.equal(ui.needsUnloadWarning, true);
  ui.$("saved-file").files = [selectedFile(ui.captured.bytes)];
  await ui.$("saved-file").fire("change");
  assert.equal(ui.needsUnloadWarning, false);
});


test("reconnecting with a saved backup requires confirmed reader startup before checking", async (t) => {
  const { ui } = await savedUI(t);
  await ui.run(() => ui.close());
  assert.ok(ui.savedBytes, "keep the already saved original backup");
  t.mock.method(SerialTransport, "request", async () => cable());
  await ui.connect();
  assert.equal(ui.readerReady, false);
  assert.equal(ui.$("check").disabled, true);
  await ui.$("reader-resume").fire("click");
  assert.equal(ui.readerReady, true);
  assert.equal(ui.$("check").disabled, false);
});


test("missing and unknown SSB require acknowledgement before reader write and preflight", async (t) => {
  const { ui } = await savedUI(t);
  let readerAttempts = 0;
  t.mock.method(globalThis, "fetch", async () => { readerAttempts++; throw new Error("Unexpected reader download"); });
  for (const source of [packageParts().btf, syntheticSsbSource().btf]) {
    ui.stockSsb = await prepareStockSsb(source);
    assert.equal(ui.stockSsb.available, false);
    ui.readerReady = false;
    ui.$("ssb-skip").checked = false;
    ui.availability();
    assert.equal(ui.$("ssb-warning").hidden, false);
    assert.equal(ui.$("reader-install").disabled, true);
    await assert.rejects(ui.installReader(), /continue without.*SSB/);
    assert.equal(readerAttempts, 0);
    ui.readerReady = true;
    ui.availability();
    assert.equal(ui.$("check").disabled, true);
    await assert.rejects(ui.check(), /continue without USB/);
    assert.equal(ui.prepared, null);
    ui.$("ssb-skip").checked = true;
    await ui.$("ssb-skip").fire("change");
    assert.equal(ui.$("check").disabled, false);
    ui.readerReady = false;
    ui.availability();
    assert.equal(ui.$("reader-install").disabled, false);
    ui.readerReady = true;
    ui.availability();
    await ui.$("check").fire("click");
    assert.equal(ui.prepared.preflight.ssbIncluded, false);
    ui.$("ssb-skip").checked = false;
    await ui.$("ssb-skip").fire("change");
    assert.equal(ui.prepared, null);
    assert.equal(ui.$("install").disabled, true);
  }
});

test("a supported local SSB patch is included automatically and does not require skipping", async (t) => {
  const { ui } = await capturedUI(t);
  const { handle } = await syntheticSsb(t);
  ui.stockSsb = handle;
  ui.stockHash = handle.stockFirmwareSha256;
  await ui.$("capture").fire("click");
  ui.$("saved-file").files = [selectedFile(ui.captured.bytes)];
  await ui.$("saved-file").fire("change");
  assert.equal(ui.$("ssb-skip").checked, false);
  assert.equal(ui.$("ssb-warning").hidden, true);
  assert.equal(ui.$("check").disabled, false);
  await ui.$("check").fire("click");
  assert.equal(ui.prepared.preflight.ssbIncluded, true);
  assert.equal(ui.$("install").disabled, false);
});

test("selecting a different stock file clears the previous SSB loss acknowledgement", async (t) => {
  const { ui } = controller(t);
  await files(ui);
  ui.$("ssb-skip").checked = true;
  ui.$("recovery-file").files = [selectedFile(packageParts().btf, "stock.btf")];
  await ui.$("recovery-file").fire("change");
  assert.equal(ui.$("ssb-skip").checked, false);
  assert.equal(ui.stockSsb.status, "missing");
  assert.equal(ui.$("ssb-warning").hidden, false);
  assert.equal(ui.stockHash, ui.stockSsb.stockFirmwareSha256);
});
