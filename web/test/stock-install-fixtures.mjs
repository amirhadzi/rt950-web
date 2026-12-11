import assert from "node:assert/strict";
import { FirmwareFlasher, prepareStockInstall, uidText } from "../js/flasher.mjs";
import { parseFirmware, ICONS_LEN } from "../js/firmware.mjs";
import { createStockBackup } from "../js/stock-backup.mjs";
import { prepareStockSsb, STOCK_SSB_SHA256 } from "../js/stock-ssb.mjs";
import { firmware, packageParts, spiBackup, UID, UID_BYTES } from "./firmware-fixtures.mjs";

const encoder = new TextEncoder();
export const OTHER_UID_BYTES = Uint8Array.from({ length: 12 }, (_, i) => 30 - i);
export const OTHER_UID = uidText(OTHER_UID_BYTES);

// Independent bitwise reference CRCs, rather than the updater's implementations.
export function referenceCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++)
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function referenceBootCrc(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++)
      crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
export function storageHeader(calibrationCrc32, version = 3) {
  const bytes = new Uint8Array(20).fill(255), view = new DataView(bytes.buffer);
  bytes.set(encoder.encode("FRRT"));
  view.setUint16(4, version, true);
  view.setUint32(16, referenceCrc32(bytes.subarray(0, 16)), true);
  view.setUint32(6, calibrationCrc32, true);
  return bytes;
}
export function stockInput(capacity = 4 * 1024 * 1024) {
  const marker = new Uint8Array(16).fill(255);
  marker.set(encoder.encode("UV85"));
  return {
    spi: spiBackup(capacity), marker, icons: new Uint8Array(ICONS_LEN).fill(0x12),
    uid: UID, readerSha256: "a".repeat(64), stockFirmwareSha256: "b".repeat(64),
  };
}

let standardCapture;
export async function fixtureCapture() {
  standardCapture ??= createStockBackup(stockInput());
  return standardCapture;
}

// This models the documented reader/bootloader/LINK boundary. There is no
// production preflight stub: every integration test invokes the real flasher.
export class StockRig {
  constructor(input = stockInput(), options = {}) {
    this.input = input;
    this.options = options;
    this.kind = "serial";
    this.time = 0;
    this.mode = "reader";
    this.spi = input.spi.slice();
    this.readerState = {
      uid: input.uid, capacity: input.spi.length,
      marker: input.marker.slice(), icons: input.icons.slice(),
    };
    this.trace = [];
    this.queue = [];
    this.blocks = [];
    this.layout = options.layout ?? 3;
    this.stamped = false;
    this.calibrationCrc32 = referenceCrc32(input.spi.subarray(0xf000, 0x10000));
    this.readerClient = {
      transport: this,
      inspect: async () => {
        assert.equal(this.mode, "reader");
        this.trace.push({ kind: "reader-inspect" });
        return {
          ...this.readerState,
          marker: this.readerState.marker.slice(),
          icons: this.readerState.icons.slice(),
        };
      },
      flashCrc: async () => {
        assert.equal(this.mode, "reader");
        this.trace.push({ kind: "reader-crc" });
        return {
          capacity: this.options.crcCapacity ?? this.spi.length,
          crc32: this.options.readerCrc ?? referenceCrc32(this.spi),
        };
      },
    };
  }

  get spiWrites() {
    return this.trace.filter((e) => e.kind === "spi" && e.type === 0x62 &&
      [0, 1, 2].includes(e.payload[0]));
  }
  get ssbWrites() {
    return this.trace.filter((e) => e.kind === "spi" && e.type === 0x64 && [0, 1, 2].includes(e.payload[0]));
  }
  get mcuWrites() {
    return this.trace.filter((e) => e.kind === "boot" && [3, 4].includes(e.command));
  }
  async setBaudRate(rate) { assert.equal(rate, 115200); }
  async discardInput() { this.queue = []; }
  async read({ timeoutMs }) {
    if (this.queue.length) return this.queue.shift();
    this.time += timeoutMs;
    return new Uint8Array();
  }
  async write(bytes) {
    if (bytes[0] !== 0xaa) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const command = bytes[1], sequence = view.getUint16(2);
    const payload = bytes.slice(6, 6 + view.getUint16(4));
    assert.equal(bytes[bytes.length - 1], 0x55);
    assert.equal(referenceBootCrc(bytes.subarray(1, bytes.length - 3)),
      view.getUint16(bytes.length - 3));
    this.trace.push({ kind: "boot", command, sequence, payload });
    if (command === 3) this.blocks[sequence] = payload;
    if (command === 0x45) {
      this.mode = "firmware";
      this.spi.set(storageHeader(this.calibrationCrc32));
      this.setupOpen = true;
    }
    const reply = Uint8Array.of(0xaa, command, 0, 6, 0, 0, 0, 0, 0x55);
    const crc = referenceBootCrc(reply.subarray(1, 6));
    reply[6] = crc >>> 8;
    reply[7] = crc & 255;
    this.queue.push(reply);
  }

  link() {
    assert.equal(this.mode, "firmware", "stock must never be treated as running LINK");
    const rig = this, version = encoder.encode("0.9.9");
    const uid = () => rig.stamped
      ? rig.options.postStampUid ?? rig.options.postFlashUid ?? UID_BYTES
      : rig.options.postFlashUid ?? UID_BYTES;
    return {
      async hello() {
        rig.trace.push({ kind: "hello", stamped: rig.stamped });
        return { raw: Uint8Array.of(1, 240, 1, version.length, ...version,
          0x40, 4, 3, rig.layout, 0, 0, 0, 0) };
      },
      async uiText(what) {
        rig.trace.push({ kind: "ui", what, setupOpen: rig.setupOpen });
        if (what === 4) {
          const build = rig.stamped
            ? rig.options.postStampBuild ?? "0123456789abcdef"
            : rig.options.runningBuild ?? "0123456789abcdef";
          return `firmware version=0.9.9 build=${build} official=0 tx=0 bench=0 dry=0\nflash store=first_boot layout=3 found=3\ncal state=ok`;
        }
        assert.equal(what, 2);
        return "st scr=Setup act=A keyed=- remote=0 mode=off xb=0";
      },
      async ok(type, payload) {
        if (type === 2)
          return Uint8Array.of(version.length, ...version, ...new Uint8Array(8),
            0, 0x40, ...uid(), 3, rig.layout);
        assert.equal(type, 0x61);
        assert.equal(payload[0], 0);
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const address = view.getUint32(1, true), length = payload[5];
        rig.trace.push({ kind: "read", address, length, stamped: rig.stamped });
        if (address === 0) {
          assert.deepEqual([...payload], [0, 0, 0, 0, 0, 20]);
          if (rig.options.storeFailed) throw new Error("LINK NotFound: storage mount failed");
          let result = rig.spi.slice(0, 20);
          const out = new DataView(result.buffer);
          const fault = rig.stamped ? rig.options.postStampHeaderFault : rig.options.headerFault;
          if (fault === "magic") result[0] ^= 1;
          if (fault === "crc") result[16] ^= 1;
          if (fault === "layout") {
            result = storageHeader(rig.calibrationCrc32, 2);
          }
          if (fault === "calibration") out.setUint32(6, rig.calibrationCrc32 ^ 1, true);
          if (fault === "short") result = result.slice(0, 19);
          return result;
        }
        assert.ok(address >= 0xe000 && address + length <= 0xf000);
        return rig.spi.slice(address, address + length);
      },
      async request(type, payload) {
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const op = payload[0];
        rig.trace.push({ kind: "spi", type, payload: payload.slice(), stamped: rig.stamped });
        if (type === 0x64) {
          assert.equal(rig.stamped, true, "SSB starts only after normal assets and layout stamp");
          if (op === 3) {
            assert.equal(payload.length, 1);
            if (!rig.ssbStored) return { status: 0, data: Uint8Array.of(0) };
            const hash = rig.ssbDigest.slice();
            if (rig.options.badSsbVerify) hash[0] ^= 1;
            return { status: 0, data: Uint8Array.of(1, ...hash) };
          }
          if (op === 0) {
            assert.equal(payload.length, 37);
            rig.ssbBytes = new Uint8Array(view.getUint32(1, true)).fill(255);
            rig.ssbDigest = payload.slice(5);
            rig.ssbOffset = 0;
            return { status: 0, data: Uint8Array.of(0) };
          }
          if (op === 1) {
            if (rig.options.ssbProgramStatus)
              return { status: rig.options.ssbProgramStatus, data: new Uint8Array() };
            assert.equal(view.getUint16(1, true), rig.ssbOffset);
            const chunk = payload.subarray(3);
            assert.ok(chunk.length >= 8 && chunk.length <= 64 && chunk.length % 8 === 0);
            rig.ssbBytes.set(chunk, rig.ssbOffset);
            rig.ssbOffset += chunk.length;
            return { status: 0, data: new Uint8Array() };
          }
          assert.equal(op, 2);
          assert.equal(payload.length, 1);
          assert.equal(rig.ssbOffset, rig.ssbBytes.length);
          rig.ssbStored = true;
          return { status: 0, data: new Uint8Array() };
        }
        if (type === 0x61) {
          assert.equal(op, 1);
          const address = view.getUint32(1, true), length = view.getUint32(5, true);
          assert.ok(address >= 0x90000 && address + length <= 0xa0000);
          const result = new Uint8Array(4);
          let crc = referenceCrc32(rig.spi.subarray(address, address + length));
          if ((!rig.stamped && rig.options.badPartCrc) ||
              (rig.stamped && rig.options.badFinalCrc)) crc ^= 1;
          new DataView(result.buffer).setUint32(0, crc, true);
          return { status: 0, data: result };
        }
        assert.equal(type, 0x62);
        if (op === 3) return { status: 0, data: new Uint8Array() };
        if (op === 2) {
          assert.deepEqual([...payload], [2, 3, 0]);
          if (rig.options.stampStatus)
            return { status: rig.options.stampStatus, data: new Uint8Array() };
          rig.stamped = true;
          rig.layout = rig.options.postStampLayout ?? 3;
          if (rig.layout === 3) rig.spi.fill(0, 0xe000, 0xe010);
          return { status: 0, data: new Uint8Array() };
        }
        const address = view.getUint32(1, true);
        assert.ok(address >= 0x90000 && address < 0xa0000,
          "part writes must not touch stock calibration, header, marker, fonts or update area");
        rig.layout = 255;
        const marker = new Uint8Array(16).fill(255), mark = new DataView(marker.buffer);
        mark.setUint32(0, 0x564d5246, true);
        mark.setUint16(4, 3, true);
        mark.setUint16(6, 3, true);
        mark.setUint32(12, referenceCrc32(marker.subarray(0, 12)), true);
        rig.spi.set(marker, 0xe000);
        if (op === 0) {
          assert.equal(address % 4096, 0);
          rig.spi.fill(255, address, address + 4096);
        } else {
          assert.equal(op, 1);
          const data = payload.subarray(5);
          assert.ok(data.length > 0 && data.length <= 64);
          assert.equal(Math.floor(address / 256), Math.floor((address + data.length - 1) / 256));
          for (let i = 0; i < data.length; i++) rig.spi[address + i] &= data[i];
        }
        return { status: 0, data: new Uint8Array() };
      },
    };
  }

  flasher() {
    return new FirmwareFlasher({
      linkFactory: async (port) => {
        assert.equal(port, this);
        return this.link();
      },
      now: () => this.time,
      sleep: async (ms) => { this.time += ms; },
      bootTimeoutMs: 500,
      startTimeoutMs: 1000,
    });
  }
}

// These are invented record bytes, not an actual Si473x patch. Only their
// digest is substituted while preparing the private handle. All source-file,
// archive and firmware hashes still use the real implementation.
export function syntheticSsbSource() {
  const image = new Uint8Array(0x3000).fill(255);
  image.set(packageParts().image);
  const patch = new Uint8Array(4096).fill(0x33);
  for (let offset = 0; offset < patch.length; offset += 8)
    patch[offset] = offset === 0 ? 0x15 : 0x16;
  image.set(patch, 0x1000);
  const btf = new Uint8Array(image.length + 1024);
  btf.set(image.subarray(0, 1024));
  btf.set(image.subarray(1024), 2048);
  return { btf, patch };
}
export async function syntheticSsb(t) {
  const source = syntheticSsbSource();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const mocked = t.mock.method(crypto.subtle, "digest", async (algorithm, input) => {
    const bytes = new Uint8Array(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength);
    if (bytes.length === source.patch.length && bytes.every((value, index) => value === source.patch[index]))
      return Uint8Array.from(Buffer.from(STOCK_SSB_SHA256, "hex")).buffer;
    return digest(algorithm, input);
  });
  try { return { ...source, handle: await prepareStockSsb(source.btf) }; }
  finally { mocked.mock.restore(); }
}

export async function stockReady({
  rig = new StockRig(), captured = undefined, savedBackupBytes,
  allowUnsigned = true, sameRadioConfirmed = true, readerClient, stockSsb = null,
} = {}) {
  captured ??= await fixtureCapture();
  const image = await parseFirmware(firmware());
  const args = {
    transport: rig, firmware: image, capturedBackup: captured,
    savedBackupBytes: savedBackupBytes ?? captured.bytes.slice(),
    readerClient: readerClient ?? rig.readerClient, allowUnsigned, sameRadioConfirmed, stockSsb,
  };
  const prepared = await prepareStockInstall(args);
  return {
    ...prepared, rig, transport: rig, firmware: image, confirmInstall: true,
  };
}
export { packageParts, UID_BYTES };
