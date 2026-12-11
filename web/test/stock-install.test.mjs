import test from "node:test";
import assert from "node:assert/strict";
import { prepareStockSsb, STOCK_SSB_SHA256 } from "../js/stock-ssb.mjs";
import { parseFirmware } from "../js/firmware.mjs";
import { firmware as packFirmware } from "./firmware-fixtures.mjs";
import { createStockBackup } from "../js/stock-backup.mjs";
import { FlashError, prepareStockInstall } from "../js/flasher.mjs";
import {
  StockRig, stockInput, stockReady, fixtureCapture, storageHeader,
  referenceCrc32, OTHER_UID, OTHER_UID_BYTES, packageParts, syntheticSsb,
} from "./stock-install-fixtures.mjs";

function noWrites(rig) {
  assert.equal(rig.mcuWrites.length, 0, "no MCU count/data command may escape refusal");
  assert.equal(rig.spiWrites.length, 0, "no SPI mutation may escape refusal");
  assert.equal(rig.ssbWrites.length, 0, "no SSB mutation may escape refusal");
}
async function installFailure(options, pattern, stage) {
  await assert.rejects(options.rig.flasher().install(options), (error) => {
    assert.ok(error instanceof FlashError);
    assert.match(error.message, pattern);
    assert.equal(error.stage, stage);
    assert.equal(error.wrote, stage !== "preflight");
    return true;
  });
}

test("independent storage-header and boot CRC fixtures have known encodings", () => {
  assert.equal(referenceCrc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(Buffer.from(storageHeader(0xffffffff)).toString("hex"),
    "465252540300ffffffffffffffffffffe5daed23");
});

test("stock preflight requires the saved complete capture before contacting the reader", async () => {
  const captured = await fixtureCapture();
  for (const saved of [new Uint8Array(), captured.bytes.slice(0, -1),
    Uint8Array.from(captured.bytes, (value, index) => index === 100 ? value ^ 1 : value)]) {
    const rig = new StockRig();
    await assert.rejects(stockReady({ rig, captured, savedBackupBytes: saved }), /Saved file/);
    assert.equal(rig.trace.length, 0);
    noWrites(rig);
  }
});

test("copied capture handles and unacknowledged installation cannot establish stock preflight", async () => {
  const captured = await fixtureCapture();
  for (const override of [
    { captured: { ...captured } },
    { allowUnsigned: false },
    { sameRadioConfirmed: false },
  ]) {
    const rig = new StockRig();
    await assert.rejects(stockReady({ rig, ...override }), /capture session|acknowledgement|Confirm/);
    noWrites(rig);
  }
});

test("stock preflight compares live UID capacity marker icons and whole-chip CRC", async () => {
  const cases = [
    ["UID", (rig) => { rig.readerState.uid = OTHER_UID; }, /does not match/],
    ["capacity", (rig) => { rig.readerState.capacity = 8 * 1024 * 1024; }, /capacity changed/],
    ["marker", (rig) => { rig.readerState.marker[0] ^= 1; }, /marker changed/],
    ["icons", (rig) => { rig.readerState.icons[100] ^= 1; }, /icons changed/],
    ["storage", (rig) => { rig.spi[0x90000] ^= 1; }, /storage changed/],
    ["CRC capacity", (rig) => { rig.options.crcCapacity = 8 * 1024 * 1024; }, /storage changed/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const rig = new StockRig();
    mutate(rig);
    await assert.rejects(stockReady({ rig }), pattern, name);
    noWrites(rig);
  }
});

test("stock preflight refuses a reader bound to another cable", async () => {
  const rig = new StockRig();
  await assert.rejects(stockReady({
    rig, readerClient: { ...rig.readerClient, transport: new StockRig() },
  }), /exact cable/);
  noWrites(rig);
});

test("a valid 2 MiB backup cannot approve this layout-3 installation", async () => {
  const input = stockInput(2 * 1024 * 1024), rig = new StockRig(input);
  const captured = await createStockBackup(input);
  await assert.rejects(stockReady({ rig, captured }), /at least 4 MiB/);
  assert.equal(rig.trace.length, 0);
  noWrites(rig);
});

test("an 8 MiB stock capture can preflight when its actual reader matches", async () => {
  const input = stockInput(8 * 1024 * 1024), rig = new StockRig(input);
  const captured = await createStockBackup(input);
  const ready = await stockReady({ rig, captured });
  assert.equal(ready.preflight.identity.capacity, input.spi.length);
  assert.equal(ready.preflight.initialStock, true);
  noWrites(rig);
});

test("recognized Ferrite storage cannot become an original stock capture", async () => {
  const input = stockInput(), rig = new StockRig(input);
  input.spi.set(storageHeader(referenceCrc32(input.spi.subarray(0xf000, 0x10000)), 2));
  await assert.rejects(createStockBackup(input), /layout header/);
  noWrites(rig);
});

test("complete stock installation verifies storage while first-run setup is open", async () => {
  const ready = await stockReady(), { rig } = ready;
  assert.equal(rig.mode, "reader");
  noWrites(rig);
  const result = await rig.flasher().install(ready);
  assert.equal(result.complete, true);
  assert.equal(result.partsVerified, 1);
  assert.equal(result.layoutStamped, true);
  assert.equal(rig.setupOpen, true, "setup completion must not be required to write packaged parts");
  assert.deepEqual(Buffer.concat(rig.blocks), packageParts().btf);
  assert.deepEqual(rig.spi.subarray(0x90000, 0x90000 + packageParts().part.length),
    packageParts().part);
  assert.equal(rig.trace.filter((e) => e.kind === "reader-inspect").length, 2);
  assert.equal(rig.trace.filter((e) => e.kind === "reader-crc").length, 2);
  const headers = rig.trace.filter((e) => e.kind === "read" && e.address === 0);
  assert.deepEqual(headers.map((e) => [e.length, e.stamped]), [[20, false], [20, true]]);
  const crcReads = rig.trace.filter((e) => e.kind === "spi" && e.type === 0x61);
  assert.deepEqual(crcReads.map((e) => e.stamped), [false, true]);
  const index = (predicate) => rig.trace.findIndex(predicate);
  const beforePart = index((e) => e.kind === "read" && e.address === 0);
  const firstErase = index((e) => e.kind === "spi" && e.type === 0x62 && e.payload[0] === 0);
  const firstCrc = index((e) => e.kind === "spi" && e.type === 0x61);
  const stamp = index((e) => e.kind === "spi" && e.type === 0x62 && e.payload[0] === 2);
  assert.ok(beforePart < firstErase && firstErase < firstCrc && firstCrc < stamp);
  assert.deepEqual(rig.spi.subarray(0xf000, 0x10000), rig.input.spi.subarray(0xf000, 0x10000));
});

test("reader identity or storage changes after preflight stop before MCU writes", async () => {
  for (const mutate of [
    (rig) => { rig.readerState.uid = OTHER_UID; },
    (rig) => { rig.spi[0x15000] ^= 1; },
    (rig) => { rig.readerState.marker[2] ^= 1; },
    (rig) => { rig.readerState.icons[80] ^= 1; },
  ]) {
    const ready = await stockReady();
    mutate(ready.rig);
    await installFailure(ready, /does not match|storage changed|changed after backup/, "preflight");
    noWrites(ready.rig);
  }
});

test("stock installation requires the private proof and exact selected files", async () => {
  const ready = await stockReady();
  await assert.rejects(ready.rig.flasher().install({
    ...ready, preflight: { ...ready.preflight },
  }), /exact files/);
  await assert.rejects(ready.rig.flasher().install({
    ...ready, backup: { ...ready.backup },
  }), /exact files/);
  await assert.rejects(ready.rig.flasher().install({
    ...ready, confirmInstall: false,
  }), /explicit Install action/);
  noWrites(ready.rig);
});

test("post-flash UID changes stop before writing any SPI assets", async () => {
  const ready = await stockReady({ rig: new StockRig(undefined, { postFlashUid: OTHER_UID_BYTES }) });
  await installFailure(ready, /UID/, "starting");
  assert.ok(ready.rig.mcuWrites.length > 0);
  assert.equal(ready.rig.spiWrites.length, 0);
});

test("HELLO reporting 3/3 cannot conceal a failed storage mount", async () => {
  const ready = await stockReady({ rig: new StockRig(undefined, { storeFailed: true }) });
  await installFailure(ready, /NotFound/, "starting");
  assert.equal(ready.rig.spiWrites.length, 0);
});

test("first-boot header must have exact length valid magic layout CRC and captured calibration", async () => {
  for (const fault of ["short", "magic", "layout", "crc", "calibration"]) {
    const ready = await stockReady({ rig: new StockRig(undefined, { headerFault: fault }) });
    await installFailure(ready, /header|initialise|calibration/, "starting");
    assert.equal(ready.rig.spiWrites.length, 0, fault);
  }
});

test("post-flash old or missing layouts are refused rather than silently migrated", async () => {
  for (const layout of [0, 2, 255]) {
    const ready = await stockReady({ rig: new StockRig(undefined, { layout }) });
    await installFailure(ready, /layout 3/, "starting");
    assert.equal(ready.rig.spiWrites.length, 0);
  }
});

test("wrong running MCU build cannot receive its package's SPI parts", async () => {
  const ready = await stockReady({ rig: new StockRig(undefined, { runningBuild: "fedcba9876543210" }) });
  await installFailure(ready, /build ID/, "starting");
  assert.equal(ready.rig.spiWrites.length, 0);
});

test("bad part CRC prevents layout stamping", async () => {
  const ready = await stockReady({ rig: new StockRig(undefined, { badPartCrc: true }) });
  await installFailure(ready, /CRC readback mismatch/, "spi");
  assert.equal(ready.rig.stamped, false);
  assert.equal(ready.rig.spiWrites.some((e) => e.payload[0] === 2), false);
});

test("refused stamp leaves installation incomplete", async () => {
  const ready = await stockReady({ rig: new StockRig(undefined, { stampStatus: 4 }) });
  await installFailure(ready, /refused SPI operation/, "stamp");
  assert.equal(ready.rig.stamped, false);
});

test("reconnect verifies UID build storage header calibration and final part CRC again", async () => {
  const cases = [
    [{ postStampUid: OTHER_UID_BYTES }, /UID/],
    [{ postStampBuild: "fedcba9876543210" }, /build ID/],
    [{ postStampHeaderFault: "crc" }, /initialise/],
    [{ postStampHeaderFault: "calibration" }, /calibration/],
    [{ badFinalCrc: true }, /CRC readback mismatch/],
    [{ postStampLayout: 255 }, /Layout stamp did not complete/],
  ];
  for (const [options, pattern] of cases) {
    const ready = await stockReady({ rig: new StockRig(undefined, options) });
    await installFailure(ready, pattern, "stamp");
    assert.equal(ready.rig.stamped, true);
  }
});

test("aborted stock preflight propagates cancellation and never grants a write proof", async () => {
  const captured = await fixtureCapture();
  for (const when of ["already-aborted", "between-inspect-and-crc"]) {
    const rig = new StockRig(), controller = new AbortController();
    const parsed = await parseFirmware(packFirmware());
    let inspected = 0, checkedCrc = 0, granted;
    const inspect = rig.readerClient.inspect;
    rig.readerClient.inspect = async (options) => {
      assert.equal(options.signal, controller.signal);
      inspected++;
      return inspect(options);
    };
    rig.readerClient.flashCrc = async (options) => {
      assert.equal(options.signal, controller.signal);
      checkedCrc++;
      // Even a reader that finishes a pending read after cancellation must not
      // cause preflight to grant its private approval.
      return { capacity: rig.spi.length, crc32: referenceCrc32(rig.spi) };
    };
    if (when === "already-aborted") controller.abort();
    await assert.rejects(prepareStockInstall({
      transport: rig, firmware: parsed, capturedBackup: captured,
      savedBackupBytes: captured.bytes, readerClient: rig.readerClient,
      allowUnsigned: true, sameRadioConfirmed: true, signal: controller.signal,
      onProgress: () => { controller.abort(); },
    }).then((proof) => { granted = proof; }), /cancelled/);
    assert.equal(granted, undefined);
    assert.equal(inspected, when === "already-aborted" ? 0 : 1);
    if (when === "already-aborted") assert.equal(checkedCrc, 0);
    else assert.ok(checkedCrc <= 1);
    noWrites(rig);
  }
});


test("stock SSB proof rejects forged unavailable and wrong-source handles before reader access", async (t) => {
  const { handle } = await syntheticSsb(t);
  const missing = await prepareStockSsb(packageParts().btf);
  for (const [stockSsb, pattern] of [
    [{ ...handle }, /not prepared/],
    [missing, /not supported/],
    [handle, /does not come from/],
  ]) {
    const rig = new StockRig();
    await assert.rejects(stockReady({ rig, stockSsb }), pattern);
    assert.equal(rig.trace.length, 0);
    noWrites(rig);
  }
});

async function ssbReady(t, options = {}) {
  const { handle, patch } = await syntheticSsb(t);
  const input = { ...stockInput(), stockFirmwareSha256: handle.stockFirmwareSha256 };
  const rig = new StockRig(input, options), captured = await createStockBackup(input);
  return { ...await stockReady({ rig, captured, stockSsb: handle }), patch };
}

test("stock SSB preservation follows verified assets and requires final radio patch hash", async (t) => {
  const ready = await ssbReady(t), progress = [];
  assert.equal(ready.preflight.ssbIncluded, true);
  const result = await ready.rig.flasher().install({ ...ready, onProgress: (p) => progress.push(p) });
  assert.equal(result.complete, true);
  assert.equal(result.ssbVerified, true);
  assert.equal(result.layoutStamped, true);
  assert.equal(result.partsVerified, 1);
  assert.deepEqual(ready.rig.ssbBytes, ready.patch);
  assert.equal(Buffer.from(ready.rig.ssbDigest).toString("hex"), STOCK_SSB_SHA256);
  const trace = ready.rig.trace;
  const firstSsb = trace.findIndex((entry) => entry.type === 0x64);
  const finalPartCrc = trace.findIndex((entry) => entry.type === 0x61 && entry.stamped);
  assert.ok(finalPartCrc >= 0 && finalPartCrc < firstSsb);
  const commands = trace.filter((entry) => entry.type === 0x64);
  assert.deepEqual(commands.map((entry) => entry.payload[0]), [3, 0, ...new Array(64).fill(1), 2, 3]);
  assert.ok(progress.some((p) => p.stage === "ssb" && p.canCancel === false));
  assert.equal(progress.at(-1).stage, "complete");
});

test("failed SSB programming or final verification cannot report a complete installation", async (t) => {
  for (const [options, pattern] of [
    [{ ssbProgramStatus: 4 }, /refused SSB/],
    [{ badSsbVerify: true }, /did not verify/],
  ]) {
    const ready = await ssbReady(t, options), stages = [];
    await installFailure({ ...ready, onProgress: (p) => stages.push(p.stage) }, pattern, "ssb");
    assert.equal(ready.rig.stamped, true);
    assert.ok(ready.rig.ssbWrites.length > 0);
    assert.equal(stages.includes("complete"), false);
  }
});

test("failed normal asset verification prevents all SSB operations", async (t) => {
  const ready = await ssbReady(t, { badFinalCrc: true });
  await installFailure(ready, /CRC readback mismatch/, "stamp");
  assert.equal(ready.rig.trace.some((entry) => entry.type === 0x64), false);
});
