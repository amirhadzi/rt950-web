import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { StockReaderClient, STOCK_READER, validateReaderImage, validateStockRecoveryImage, installStockReader, writeBootloaderImage } from "../js/stock-reader.mjs";

const encoder = new TextEncoder();
const text = (s) => encoder.encode(s);
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
// Independent bitwise fixtures, rather than the implementation's CRC/framing helpers.
function crc32(data) {
  let c = 0xffffffff;
  for (const b of data) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function crc16(data) {
  let c = 0;
  for (const b of data) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = ((c << 1) ^ (c & 0x8000 ? 0x1021 : 0)) & 65535;
  }
  return c;
}
const le = (value) => Uint8Array.of(value, value >>> 8, value >>> 16, value >>> 24);
function dumpFrame(kind, address, data) {
  const header = join(Uint8Array.of(70, 68, kind, 0), le(address), Uint8Array.of(data.length, data.length >>> 8));
  const body = join(header, data);
  return join(body, le(crc32(body)));
}
function bootResponse(command, result = 6) {
  const body = Uint8Array.of(command, 0, result, 0, 0);
  const c = crc16(body);
  return Uint8Array.of(0xaa, ...body, c >>> 8, c & 255, 0x55);
}
function rawBtf() {
  const out = new Uint8Array(4096).fill(255), d = new DataView(out.buffer);
  d.setUint32(0, 0x20018000, true);
  d.setUint32(4, 0x08003801, true);
  out.set(text("RT-950      "), 0x3e0);
  out.set(text("RT-950      "), 0xbe0);
  out.fill(0, 0x400, 0x410); // zero key
  return out;
}
function fixture(options = {}) {
  const spi = new Uint8Array((options.mib ?? 2) * 1024 * 1024).fill(255);
  spi.fill(0x52, 0xf000, 0x10000);
  if (options.pending) { spi[0x300000] = 0x5a; spi[0x300001] = 0xa5; }
  if (options.blankCalibration) spi.fill(255, 0xf000, 0x10000);
  const checksum = crc32(spi);
  const marker = new Uint8Array(16).fill(255);
  marker.set(text("UV85"));
  const icons = new Uint8Array(161472).fill(options.blankIcons ? 255 : 0x33);
  let clock = 0, state = "ascii", position = 0, broken = false, repeated = false;
  let alteredUid = false, checksumQueries = 0, mdumps = 0;
  const queue = [], writes = [], binaryWrites = [];
  const enqueue = (data) => {
    // Split protocol boundaries independently of the sender's writes.
    const pattern = options.fragmented ? [1, 2, 7, 61, 511, 3072] : [4096];
    for (let at = 0, i = 0; at < data.length; i++) {
      const n = Math.min(pattern[i % pattern.length], data.length - at);
      queue.push(data.slice(at, at + n));
      at += n;
    }
  };
  const sendBlock = () => {
    if (position === spi.length) {
      state = "end";
      const end = join(le(0), le(spi.length), le(options.endCrcBad ? checksum ^ 1 : checksum), le(0));
      enqueue(dumpFrame(69, 0, end));
      return;
    }
    let address = position;
    let payload = spi.slice(position, position + 4096);
    if (options.futureAddress && position === 0) address = 4096;
    const frame = dumpFrame(66, address, payload);
    if (options.alwaysBadCrc || (options.badCrc && !broken)) { frame[frame.length - 1] ^= 1; broken = true; }
    if (options.shortFrame && !broken) { broken = true; enqueue(frame.slice(0, 30)); }
    else enqueue(frame);
  };
  const transport = {
    kind: options.kind ?? "serial", baudRate: options.baud ?? 115200,
    async read({ timeoutMs }) {
      if (queue.length) return queue.shift();
      clock += timeoutMs;
      return new Uint8Array();
    },
    discardInput() { queue.length = 0; },
    async write(input) {
      const data = input.slice();
      writes.push(data);
      if (data[0] === 0xaa) {
        binaryWrites.push(data);
        const cmd = data[1];
        if (options.bootFail === cmd) enqueue(bootResponse(cmd, 0xe2));
        else if (!options.bootSilent && !(options.silentEnd && cmd === 0x45)) enqueue(bootResponse(cmd));
        if (options.abortAtCount && cmd === 4) options.abortAtCount.abort();
        return;
      }
      if (data[0] === 0x18) { state = "ascii"; queue.length = 0; return; }
      if (state === "data" && data[0] === 0x15) { sendBlock(); return; }
      if (state === "data" && data[0] === 6) {
        if (options.duplicate && !repeated) {
          repeated = true;
          const payload = spi.slice(position, position + 4096);
          if (options.conflictingDuplicate) payload[0] ^= 1;
          enqueue(dumpFrame(66, position, payload));
        } else { position += 4096; sendBlock(); }
        return;
      }
      if (state === "end" && data[0] === 6) {
        state = "ascii";
        enqueue(text("\r\nfdump end crc32 " + checksum.toString(16).toUpperCase().padStart(8, "0") + ", " + spi.length + " bytes in 512 blocks, 0 resends, 100 ms\r\n> "));
        return;
      }
      const command = new TextDecoder().decode(data).trim();
      if (command === "PROGRAMBT9000U") { enqueue(Uint8Array.of(6)); return; }
      if (command === "UPDATE" || command === "reboot") return;
      if (command === "FDS1") {
        state = "data";
        if (options.noSync) return;
        enqueue(text("FDOK"));
        sendBlock();
        return;
      }
      if (command === "") { enqueue(text("\r\n> ")); return; }
      if (command === "sys") {
        const uid = options.zeroUid ? "000000000000000000000000" : alteredUid ? "123456780102030411223345" : "123456780102030411223344";
        enqueue(text("sys\r\nreader 0.9.9 uid " + uid + "\r\n> "));
      } else if (command === "flash") {
        enqueue(text("flash\r\nflash id " + ((options.mib ?? 2) === 4 ? "EF4016" : "EF4015") + " (Winbond, " + (options.capacityMismatch ? 4096 : spi.length / 1024) + " KB) status 00\r\n> "));
      } else if (command.startsWith("mdump ")) {
        mdumps++;
        const pieces = command.split(" "), address = Number(pieces[1]), size = Number(pieces[2]);
        const source = address === 0x080f0000 ? marker : icons;
        let reply = command + "\r\n";
        for (let i = 0; i < size; i += 32) {
          if (options.missingLine && i === 32) continue;
          const data = source.subarray(i, i + 32);
          let sum = data.reduce((n, b) => (n + b) & 255, 0);
          if (options.mdumpBad && i === 0) sum ^= 1;
          reply += (address + i).toString(16).toUpperCase() + ":" +
            Array.from(data, (v) => v.toString(16).toUpperCase().padStart(2, "0")).join("") +
            "*" + sum.toString(16).toUpperCase().padStart(2, "0") + "\r\n";
        }
        reply += (options.noDumpEnd ? "" : "dump: end\r\n") + "> ";
        enqueue(text(reply));
      } else if (command.startsWith("fdump ")) {
        if (options.onDump) options.onDump();
        position = 0;
        enqueue(text(command + "\r\nfdump 000000 " + spi.length.toString(16).toUpperCase() + " 115200 ready, clock 120 MHz\r\n"));
      } else if (command === "flashcrc") {
        checksumQueries++;
        if (options.swapUid) alteredUid = true;
        const check = options.independentCrcBad ? checksum ^ 1 : checksum;
        enqueue(text("flashcrc\r\nflash crc32 " + (check >>> 0).toString(16).toUpperCase().padStart(8, "0") + " over " + spi.length / 1024 + " KB, 1 s\r\n> "));
      } else throw new Error("Unexpected fake command: " + command);
    },
  };
  const deps = { transport, now: () => clock, sleep: async (ms) => { clock += ms; } };
  return { spi, marker, icons, checksum, queue, writes, binaryWrites, deps, transport, get checksumQueries() { return checksumQueries; }, get mdumps() { return mdumps; } };
}

test("reader metadata pins the audited upstream image; wrong images and forged handles never write", async () => {
  assert(Object.isFrozen(STOCK_READER));
  assert.equal(STOCK_READER.bytes, 38912);
  await assert.rejects(validateReaderImage(new Uint8Array(3)), /size/);
  await assert.rejects(validateReaderImage(new Uint8Array(STOCK_READER.bytes)), /SHA-256/);
  const f = fixture();
  await assert.rejects(installStockReader({ ...f.deps, reader: { ...STOCK_READER }, confirmReaderWrite: true }), /validated pinned/);
  assert.equal(f.writes.length, 0);
});

test("stock backup transport is USB serial at 115200 only", () => {
  assert.throws(() => new StockReaderClient(fixture({ kind: "ble" }).deps), /USB/);
  assert.throws(() => new StockReaderClient(fixture({ baud: 230400 }).deps), /115200/);
});

test("fragmented ASCII inspection validates UID byte order, JEDEC capacity and original MCU data", async () => {
  const f = fixture({ fragmented: true });
  const result = await new StockReaderClient(f.deps).inspect();
  assert.equal(result.uid, "F1B384G40C102H1K488G");
  assert.equal(result.capacity, f.spi.length);
  assert.deepEqual(result.marker, f.marker);
  assert.deepEqual(result.icons, f.icons);
  assert.equal(f.binaryWrites.length, 0);
});

for (const [name, options, message] of [
  ["bad MCU sum", { mdumpBad: true }, /checksum/],
  ["missing MCU line", { missingLine: true }, /address/],
  ["missing MCU terminator", { noDumpEnd: true }, /incomplete/],
  ["JEDEC-size disagreement", { capacityMismatch: true }, /JEDEC/],
  ["nonstock icons", { blankIcons: true }, /stock menu icons/],
  ["empty UID", { zeroUid: true }, /valid radio UID/],
]) test("inspection rejects " + name, async () => {
  const f = fixture(options);
  await assert.rejects(new StockReaderClient(f.deps).inspect(), message);
});

test("complete fragmented capture retries a CRC failure, accepts an identical duplicate and independently checks the whole SPI", async () => {
  const f = fixture({ fragmented: true, badCrc: true, duplicate: true });
  const updates = [];
  const result = await new StockReaderClient(f.deps).capture({ onProgress: (p) => updates.push(p) });
  assert.deepEqual(result.spi, f.spi);
  assert.equal(result.crc32, f.checksum);
  assert.equal(f.checksumQueries, 1);
  assert.equal(f.mdumps, 3);
  assert(f.writes.some((b) => b.length === 1 && b[0] === 0x15));
  assert.equal(f.binaryWrites.length, 0);
  assert.equal(updates.filter((p) => p.completed === f.spi.length).length, 1);
});

for (const [name, options, message] of [
  ["different repeated bytes", { duplicate: true, conflictingDuplicate: true }, /Repeated SPI/],
  ["future block address", { futureAddress: true }, /out of order/],
  ["end CRC mismatch", { endCrcBad: true }, /Whole SPI dump CRC/],
  ["independent CRC mismatch", { independentCrcBad: true }, /independent checksum/],
  ["radio swap", { swapUid: true }, /identity.*changed/],
  ["pending stock update", { mib: 4, pending: true }, /pending stock update/],
  ["blank calibration", { blankCalibration: true }, /calibration sector is blank/],
  ["sync timeout", { noSync: true }, /sync timed out/],
  ["repeatedly damaged frames", { alwaysBadCrc: true }, /Too many damaged/],
]) test("capture rejects " + name, async () => {
  const f = fixture(options);
  await assert.rejects(new StockReaderClient(f.deps).capture(), message);
  assert.equal(f.binaryWrites.length, 0);
});

test("read cancellation sends CAN and leaves the installed reader without any firmware writes", async () => {
  const controller = new AbortController();
  const f = fixture({ onDump: () => controller.abort() });
  await assert.rejects(new StockReaderClient(f.deps).capture({ signal: controller.signal }), /cancelled.*reader remains installed/);
  assert.equal(f.binaryWrites.length, 0);
  assert(f.writes.some((b) => b.length === 4 && b.every((v) => v === 0x18)));
});

test("public whole-chip CRC operation is bounded and reports numeric CRC and capacity", async () => {
  const f = fixture();
  assert.deepEqual(await new StockReaderClient(f.deps).flashCrc(), { crc32: f.checksum, capacity: f.spi.length });
  assert.equal(f.binaryWrites.length, 0);
});

test("bootloader upload requires confirmation and validates BTF before any transport write", async () => {
  const f = fixture();
  await assert.rejects(writeBootloaderImage({ ...f.deps, btf: rawBtf() }), /confirmation/);
  await assert.rejects(writeBootloaderImage({ ...f.deps, btf: new Uint8Array(3072), confirmWrite: true }), /stack vector/);
  assert.equal(f.writes.length, 0);
});

test("bootloader writer follows stock handshake and disables cancellation at COUNT", async () => {
  const controller = new AbortController();
  const f = fixture({ abortAtCount: controller });
  const reports = [];
  const result = await writeBootloaderImage({ ...f.deps, btf: rawBtf(), confirmWrite: true, signal: controller.signal, onProgress: (p) => reports.push(p) });
  assert.equal(result.wrote, true);
  assert.deepEqual(f.binaryWrites.map((b) => b[1]), [0x42, 0x0a, 2, 4, 3, 3, 3, 3, 0x45]);
  const count = f.binaryWrites.find((b) => b[1] === 4);
  assert.deepEqual([...count.subarray(6, 8)], [0, 3]);
  assert(reports.filter((p) => p.stage === "mcu").every((p) => p.wrote && !p.canCancel));
  assert(f.writes.some((b) => new TextDecoder().decode(b) === "UPDATE"));
});

test("COUNT refusal records uncertain write; earlier model refusal records no write", async () => {
  for (const cmd of [2, 4]) {
    const f = fixture({ bootFail: cmd });
    await assert.rejects(writeBootloaderImage({ ...f.deps, btf: rawBtf(), confirmWrite: true }), (e) => e.wrote === (cmd === 4));
    assert.equal(f.binaryWrites.filter((b) => b[1] === 3).length, 0);
  }
});

test("unacknowledged/out-of-order data is not silently treated as written", async () => {
  const f = fixture({ bootFail: 3 });
  await assert.rejects(writeBootloaderImage({ ...f.deps, btf: rawBtf(), confirmWrite: true }), (e) => e.wrote && /incomplete/.test(e.message));
});

test("pre-write cancellation never sends bootloader commands", async () => {
  const f = fixture(), controller = new AbortController();
  controller.abort();
  await assert.rejects(writeBootloaderImage({ ...f.deps, btf: rawBtf(), confirmWrite: true, signal: controller.signal }), (e) => e.name === "AbortError" && e.wrote === false);
  assert.equal(f.writes.length, 0);
});



test("short SPI frame is retried before the reader's own resend timeout", async () => {
  const f = fixture({ shortFrame: true });
  const result = await new StockReaderClient(f.deps).capture();
  assert.deepEqual(result.spi, f.spi);
  assert(f.writes.some((b) => b.length === 1 && b[0] === 0x15));
});

test("concurrent reader operations are refused before overlapping cable reads", async () => {
  const f = fixture(), client = new StockReaderClient(f.deps);
  const inspection = client.inspect();
  await assert.rejects(client.flashCrc(), /active operation/);
  await inspection;
});

test("ASCII and receive buffering have strict bounds", async () => {
  for (const response of [new Uint8Array(65537), text("X".repeat(513)), Uint8Array.of(255)]) {
    const f = fixture();
    f.transport.write = async () => { f.queue.push(response); };
    await assert.rejects(new StockReaderClient(f.deps).probe(), /buffer|line exceeds|non-ASCII/);
  }
});


test("stock recovery validation rejects only known nonstock banners after BTF checks", async () => {
  for (const banner of ["Ferrite terminal", "Ferrite reader ", "fdump <addr> <len>", "Ferrite restorer: BACK13"]) {
    const image = rawBtf();
    image.set(text(banner), 0xc00);
    await assert.rejects(validateStockRecoveryImage(image), /not stock firmware/);
  }
  await assert.rejects(validateStockRecoveryImage(new Uint8Array(3072)), /stack vector/);
  const input = rawBtf();
  input.set(text("RT950 stock build V0.29"), 0xc00);
  const expectedHash = createHash("sha256").update(input).digest("hex");
  const pending = validateStockRecoveryImage(input);
  input.fill(0);
  const result = await pending;
  assert.deepEqual(result, { sha256: expectedHash, byteLength: 4096 });
  assert(Object.isFrozen(result));
});

test("explicit END refusal fails while a missing restart ACK is allowed", async () => {
  const refused = fixture({ bootFail: 0x45 });
  await assert.rejects(writeBootloaderImage({ ...refused.deps, btf: rawBtf(), confirmWrite: true }),
    (e) => e.wrote === true && /rejected END/.test(e.message));
  const restarted = fixture({ silentEnd: true });
  assert.equal((await writeBootloaderImage({ ...restarted.deps, btf: rawBtf(), confirmWrite: true })).wrote, true);
});
