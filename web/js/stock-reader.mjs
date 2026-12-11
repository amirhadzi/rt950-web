// Stock backup reader protocol from Ferrite v0.9.9, revision 6dfee849.
// The reader is installed in MCU application flash. Its capture commands do not
// write SPI or MCU flash. A separate stock .BTF is needed to return to stock.
// Required Notice: Copyright 2026 Alex Harvey (https://ferritefw.dev)
// Protocol sources: reader/src/main.rs, crates/ferrite-core/src/reader.rs,
// tools/flash.py; Console v0.9.12 src/lib/install.svelte.ts and bootflash.ts.
import { bytes, crc32, sha256 } from "./zip.mjs";
import { unpackBtf, parseBackup, ICONS_LEN } from "./firmware.mjs";
import { unpackStockBtf } from "./stock-image.mjs";
import { bootFrame, bootReply, uidText } from "./flasher.mjs";

export const STOCK_READER = Object.freeze({
  path: "./reader/ferrite-reader-0.9.9.btf",
  bytes: 38912,
  sha256: "3374ffb873b7d2cf22ec1c77f3a7bb0ab444b0267120120a5245ad83ec41114b",
  sourceRevision: "6dfee849f9b43fed4978e9ded2ab74854a9b57b1",
  sourceUrl: "https://github.com/FerriteFW/ferrite/releases/download/v0.9.9/ferrite-reader.btf",
});
const readers = new WeakMap();
const enc = new TextEncoder();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BUFFER_LIMIT = 65536;
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u32 = (b, at = 0) => view(b).getUint32(at, true);
function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function joined(a, b) {
  insist(a.length + b.length <= BUFFER_LIMIT, "Reader receive buffer exceeds limit");
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
function aborted(signal) {
  if (signal?.aborted) {
    const error = new Error("Read cancelled; the backup reader remains installed on the radio");
    error.name = "AbortError";
    throw error;
  }
}
function serial(transport) {
  insist(transport?.kind === "serial", "The stock reader requires the USB programming cable");
  insist(typeof transport.read === "function" && typeof transport.write === "function", "Invalid cable transport");
  insist(transport.baudRate === 115200, "The stock reader requires an open cable at 115200 baud");
}
function progress(callback, value) {
  try { callback?.(value); } catch { /* A display callback cannot interrupt a transfer. */ }
}
async function bounded(operation, ms, message) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
function contains(haystack, text) {
  const needle = enc.encode(text);
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let i = 0; i < needle.length; i++) if (haystack[at + i] !== needle[i]) continue outer;
    return true;
  }
  return false;
}

/** Only this exact, pinned upstream reader may be installed through the reader API. */
export async function validateReaderImage(input) {
  const snapshot = bytes(input).slice();
  insist(snapshot.length === STOCK_READER.bytes, "Backup reader size differs from the pinned release");
  insist(await sha256(snapshot) === STOCK_READER.sha256, "Backup reader SHA-256 differs from the pinned release");
  const image = unpackBtf(snapshot);
  // Preserve the stock SSB window as well as the higher menu icons and marker.
  insist(image.length < 0x21000 && image.length < 0x3d000, "Backup reader overlaps stock recovery data");
  insist(contains(image, "Ferrite reader ") && contains(image, "fdump <addr> <len>") && !contains(image, "Ferrite terminal"), "Not the pinned backup reader");
  const handle = Object.freeze({ ...STOCK_READER, imageBytes: image.length });
  readers.set(handle, snapshot);
  return handle;
}

/** Structure and known-image classification only: this cannot establish that a
 * vendor file is authentic or matches the owner's original stock version. */
export async function validateStockRecoveryImage(input) {
  const snapshot = bytes(input).slice();
  const image = unpackStockBtf(snapshot);
  for (const banner of ["Ferrite terminal", "Ferrite reader ", "fdump <addr> <len>", "Ferrite restorer: BACK13"])
    insist(!contains(image, banner), "The recovery file is a known community, reader or restorer image, not stock firmware");
  return Object.freeze({ sha256: await sha256(snapshot), byteLength: snapshot.length });
}

class Wire {
  constructor(transport, now) {
    this.transport = transport;
    this.now = now;
    this.buffer = new Uint8Array();
  }
  async clear() {
    this.buffer = new Uint8Array();
    if (this.transport.discardInput) await this.transport.discardInput();
    else if (this.transport.clear) await this.transport.clear();
  }
  async send(data) {
    await bounded(this.transport.write(typeof data === "string" ? enc.encode(data) : data), 5000, "Reader cable write timed out");
  }
  async fill(until, signal) {
    aborted(signal);
    const left = until - this.now();
    if (left <= 0) throw new Error("Reader response timed out");
    const wait = Math.max(1, Math.min(left, 250));
    const chunk = await bounded(this.transport.read({ timeoutMs: wait }), wait + 1000, "Reader cable read timed out");
    aborted(signal);
    this.buffer = joined(this.buffer, bytes(chunk));
  }
  async exact(n, timeoutMs, signal) {
    const until = this.now() + timeoutMs;
    while (this.buffer.length < n) await this.fill(until, signal);
    const out = this.buffer.slice(0, n);
    this.buffer = this.buffer.slice(n);
    return out;
  }
  async line(until, signal) {
    for (;;) {
      // Prompts have no newline. Leave bytes after a prompt for the next stage.
      if (this.buffer.length >= 2 && this.buffer[0] === 62 && this.buffer[1] === 32) {
        this.buffer = this.buffer.slice(2);
        return "> ";
      }
      let end = this.buffer.findIndex((v) => v === 10 || v === 13);
      const length = end < 0 ? this.buffer.length : end;
      insist(length <= 512, "Reader ASCII line exceeds limit");
      for (let i = 0; i < length; i++)
        insist(this.buffer[i] >= 32 && this.buffer[i] <= 126, "Reader returned non-ASCII text");
      if (end >= 0) {
        const line = String.fromCharCode(...this.buffer.subarray(0, end));
        this.buffer = this.buffer.slice(end + 1);
        if (line) return line;
      } else await this.fill(until, signal);
    }
  }
  async command(command, timeoutMs, signal, onLine = () => {}) {
    await this.clear();
    await this.send(command + "\r");
    const until = this.now() + timeoutMs;
    let count = 0;
    for (;;) {
      const line = await this.line(until, signal);
      if (line === "> ") return;
      insist(++count <= 6000, "Reader command returned too many lines");
      insist(!line.startsWith("?") && !line.startsWith("mdump:"), "Reader rejected the command");
      onLine(line);
    }
  }
  async drain(signal) {
    this.buffer = new Uint8Array();
    const end = this.now() + 2000;
    while (this.now() < end) {
      aborted(signal);
      const chunk = await bounded(this.transport.read({ timeoutMs: 30 }), 1030, "Reader drain timed out");
      if (!bytes(chunk).length) return;
    }
    throw new Error("Reader cable did not become quiet");
  }
}

/** Caller owns the cable and has already verified the chosen community package.
 * This low-level writer validates BTF structure, snapshots bytes, and exposes
 * the COUNT boundary. It does not grant a first-install or migration approval. */
export async function writeBootloaderImage({
  transport, btf, confirmWrite = false, signal, onProgress,
  now = () => performance.now(), sleep = delay, bootTimeoutMs = 60000,
} = {}) {
  serial(transport);
  insist(confirmWrite === true, "Explicit confirmation is required before writing MCU firmware");
  const image = bytes(btf).slice();
  unpackBtf(image);
  const wire = new Wire(transport, now);
  let wrote = false, stage = "bootloader";
  const report = (message, completed = 0, total = 0) =>
    progress(onProgress, { stage, message, completed, total, wrote, canCancel: !wrote });
  const cancel = () => {
    if (!wrote && signal?.aborted) {
      const e = new Error("Reader installation cancelled before firmware writes");
      e.name = "AbortError";
      throw e;
    }
  };
  const reply = async (expected, timeoutMs) => {
    const until = now() + timeoutMs;
    for (;;) {
      while (wire.buffer.length >= 9) {
        const at = wire.buffer.indexOf(0xaa);
        if (at < 0) { wire.buffer = new Uint8Array(); break; }
        if (at) wire.buffer = wire.buffer.slice(at);
        if (wire.buffer.length < 9) break;
        const result = bootReply(wire.buffer.subarray(0, 9));
        wire.buffer = wire.buffer.slice(result ? 9 : 1);
        if (result?.command === expected) return result.result;
      }
      if (now() >= until) return null;
      try { await wire.fill(until); }
      catch (error) {
        if (now() >= until && error.message === "Reader response timed out") return null;
        throw error;
      }
    }
  };
  const command = async (cmd, seq = 0, data = new Uint8Array(), timeoutMs = 2000) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await wire.clear();
      await wire.send(bootFrame(cmd, seq, data));
      const r = await reply(cmd, timeoutMs);
      if (r !== null && r !== 0xe1) return r;
    }
    return null;
  };
  try {
    cancel();
    report("Waiting for bootloader; power-cycle only while waiting, never during writing");
    await wire.clear();
    // Reader reboot is harmless to stock; stock's acknowledged programming
    // handshake is the documented route into its bootloader.
    await wire.send("\r\nreboot\r\n");
    await sleep(100);
    await wire.clear();
    await wire.send("PROGRAMBT9000U");
    const handshakeEnd = now() + 300;
    let stockAck = false;
    while (now() < handshakeEnd && !stockAck) {
      try { await wire.fill(handshakeEnd); }
      catch (e) { if (now() < handshakeEnd) throw e; else break; }
      stockAck = wire.buffer.includes(6);
    }
    if (stockAck) await wire.send("UPDATE");
    await wire.clear();
    const until = now() + bootTimeoutMs;
    let ready = false;
    while (now() < until) {
      cancel();
      await wire.send(bootFrame(0x42));
      const r = await reply(0x42, 50);
      if (r === 6 || r === 0xe5) { ready = true; break; }
    }
    insist(ready, "Bootloader did not answer; no firmware was written");
    await sleep(100);
    cancel();
    insist(await command(0x0a) === 6, "Bootloader rejected hello");
    insist(await command(0x02, 0, image.subarray(0x3e0, 0x400)) === 6, "Bootloader rejected the radio model");
    const blocks = image.length / 1024;
    cancel();
    // COUNT can begin an erase. Even a lost ACK leaves the outcome uncertain.
    wrote = true;
    stage = "mcu";
    report("Writing MCU firmware; keep cable and power connected", 0, blocks);
    insist(await command(0x04, 0, Uint8Array.of((blocks - 1) >>> 8, (blocks - 1) & 255)) === 6,
      "Bootloader block count was not acknowledged; flash state is uncertain");
    for (let i = 0; i < blocks; i++) {
      insist(await command(0x03, i, image.subarray(i * 1024, (i + 1) * 1024), 3000) === 6,
        "MCU block " + i + " was not acknowledged; transfer incomplete");
      report("Writing MCU firmware", i + 1, blocks);
    }
    // END restarts the radio and its final ACK may be lost. The caller must
    // verify the newly running reader/application before claiming completion.
    const ended = await command(0x45);
    insist(ended === null || ended === 6, "Bootloader explicitly rejected END; transfer is incomplete");
    stage = "restart";
    report("Image sent; waiting for the running firmware", blocks, blocks);
    return Object.freeze({ wrote, blocks });
  } catch (error) {
    error.wrote = wrote;
    error.stage = stage;
    throw error;
  }
}

export async function installStockReader(options = {}) {
  const image = readers.get(options.reader);
  insist(image, "A validated pinned backup reader is required");
  insist(options.confirmReaderWrite === true, "Confirm that installing the reader replaces MCU application firmware");
  const result = await writeBootloaderImage({ ...options, btf: image, confirmWrite: true });
  try {
    const client = new StockReaderClient(options);
    await client.probe({ signal: undefined });
  } catch (error) {
    error.wrote = true;
    error.stage = "reader-start";
    throw error;
  }
  return result;
}

export class StockReaderClient {
  constructor({ transport, now = () => performance.now(), sleep = delay } = {}) {
    serial(transport);
    this.transport = transport;
    this.now = now;
    this.sleep = sleep;
    this.wire = new Wire(transport, now);
    this.busy = false;
  }
  async run(operation) {
    insist(!this.busy, "The stock reader already has an active operation");
    serial(this.transport);
    this.busy = true;
    try { return await operation(); }
    finally { this.busy = false; }
  }
  async probe({ signal } = {}) {
    return this.run(() => this.prompt(signal));
  }
  async prompt(signal) {
    await this.wire.clear();
    const end = this.now() + 20000;
    while (this.now() < end) {
      aborted(signal);
      await this.wire.send("\r");
      const until = Math.min(end, this.now() + 300);
      try {
        for (;;) {
          const line = await this.wire.line(until, signal);
          if (line === "> ") return;
        }
      } catch (error) {
        if (error.message !== "Reader response timed out") throw error;
      }
    }
    throw new Error("Backup reader did not start; keep the stock recovery file and retry through the bootloader");
  }
  async identity(signal) {
    let uid = null, chip = null;
    await this.wire.command("sys", 4000, signal, (line) => {
      const match = /(?:^| )uid ([0-9A-F]{24})(?: |$)/.exec(line);
      if (!match) return;
      insist(!uid, "Reader returned more than one UID");
      const raw = new Uint8Array(12);
      for (let i = 0; i < 3; i++)
        view(raw).setUint32(i * 4, Number.parseInt(match[1].slice(i * 8, i * 8 + 8), 16), true);
      uid = uidText(raw);
    });
    insist(uid, "Reader did not return a valid radio UID");
    await this.wire.command("flash", 5000, signal, (line) => {
      const match = /^flash id ([0-9A-F]{6}) \(([^,()]+), (\d+) KB\)(?: |$)/.exec(line);
      if (!match) return;
      insist(!chip, "Reader returned more than one flash identity");
      const capacity = Number(match[3]) * 1024;
      insist([2, 4, 8].some((mib) => capacity === mib * 1024 * 1024), "Unsupported SPI backup capacity");
      insist(2 ** Number.parseInt(match[1].slice(4), 16) === capacity, "SPI capacity disagrees with JEDEC identity");
      chip = { capacity, jedec: match[1] };
    });
    insist(chip, "Reader did not return the SPI flash identity");
    return { uid, ...chip };
  }
  async mdump(address, length, signal) {
    const out = new Uint8Array(length);
    let at = 0, ended = false;
    await this.wire.command("mdump 0x" + address.toString(16).toUpperCase() + " " + length,
      length > 32 ? 90000 : 3000, signal, (line) => {
        if (line === "dump: end") {
          insist(!ended && at === length, "MCU dump ended before all bytes arrived");
          ended = true;
          return;
        }
        const match = /^([0-9A-F]{6,8}):([0-9A-F]+)\*([0-9A-F]{2})$/.exec(line);
        if (!match) {
          insist(!/^[0-9A-F]{6,8}:/.test(line), "Malformed MCU dump line");
          return;
        }
        insist(!ended && Number.parseInt(match[1], 16) === address + at, "MCU dump address is missing, repeated or out of order");
        const size = match[2].length / 2;
        insist(Number.isInteger(size) && size === Math.min(32, length - at), "MCU dump line has the wrong length");
        const data = Uint8Array.from(match[2].match(/../g), (s) => Number.parseInt(s, 16));
        insist(data.reduce((sum, b) => (sum + b) & 255, 0) === Number.parseInt(match[3], 16), "MCU dump line checksum mismatch");
        out.set(data, at);
        at += size;
      });
    insist(ended && at === length, "MCU dump is incomplete");
    return out;
  }
  async inspectInner(signal, onProgress) {
    await this.prompt(signal);
    const id = await this.identity(signal);
    progress(onProgress, { stage: "backup", message: "Reading original MCU marker and menu icons", completed: 0, total: ICONS_LEN, canCancel: true });
    const marker = await this.mdump(0x080f0000, 16, signal);
    const icons = await this.mdump(0x08080000, ICONS_LEN, signal);
    let repeated = 0;
    for (let i = 2; i < icons.length; i += 2)
      if ((icons[i] !== 255 || icons[i + 1] !== 255) && icons[i] === icons[i - 2] && icons[i + 1] === icons[i - 1]) repeated++;
    insist(repeated * 20 > icons.length / 2, "Original stock menu icons are not present; stock provenance is not established");
    return { ...id, marker, icons };
  }
  inspect({ signal, onProgress } = {}) {
    return this.run(() => this.inspectInner(signal, onProgress));
  }
  async crcInner(signal) {
    let result = null;
    await this.wire.command("flashcrc", 240000, signal, (line) => {
      const match = /^flash crc32 ([0-9A-F]{8}) over (\d+) KB(?:,|$)/.exec(line);
      if (!match) return;
      insist(!result, "Reader returned more than one whole-flash checksum");
      const capacity = Number(match[2]) * 1024;
      insist([2, 4, 8].some((mib) => capacity === mib * 1024 * 1024), "Invalid whole-flash checksum capacity");
      result = { crc32: Number.parseInt(match[1], 16), capacity };
    });
    insist(result, "Reader did not return its whole-flash checksum");
    return result;
  }
  flashCrc({ signal } = {}) {
    return this.run(() => this.crcInner(signal));
  }
  async dump(capacity, signal, onProgress) {
    const w = this.wire, out = new Uint8Array(capacity);
    let active = false, at = 0, bad = 0;
    try {
      await w.clear();
      active = true; // The command may start a read even if its reply is lost.
      await w.send("fdump 0x0 0x" + capacity.toString(16).toUpperCase() + " 115200\r");
      const readyEnd = this.now() + 5000;
      for (;;) {
        const line = await w.line(readyEnd, signal);
        insist(!line.startsWith("fdump:") && !line.startsWith("?") && line !== "> ", "Reader refused the SPI dump");
        const match = /^fdump ([0-9A-F]{6,8}) ([0-9A-F]+) (\d+) ready(?:,|$)/.exec(line);
        if (match) {
          insist(Number.parseInt(match[1], 16) === 0 && Number.parseInt(match[2], 16) === capacity && Number(match[3]) === 115200,
            "Reader acknowledged a different dump range or baud rate");
          break;
        }
      }
      active = true;
      const syncEnd = this.now() + 2500;
      let synced = false;
      while (this.now() < syncEnd && !synced) {
        aborted(signal);
        await w.send("FDS1");
        const until = Math.min(syncEnd, this.now() + 100);
        try {
          for (;;) {
            const b = w.buffer;
            for (let i = 0; i + 4 <= b.length; i++)
              if (b[i] === 70 && b[i + 1] === 68 && b[i + 2] === 79 && b[i + 3] === 75) {
                w.buffer = b.slice(i + 4);
                synced = true;
                break;
              }
            if (synced) break;
            if (w.buffer.length > 256) throw new Error("Unexpected data during SPI sync");
            await w.fill(until, signal);
          }
        } catch (e) { if (e.message !== "Reader response timed out") throw e; }
      }
      insist(synced, "SPI dump sync timed out");
      const deadline = this.now() + 30 * 60 * 1000;
      for (;;) {
        aborted(signal);
        insist(this.now() < deadline, "SPI dump exceeded its time limit");
        let header, payload;
        try {
          header = await w.exact(10, 1000, signal);
          const n = view(header).getUint16(8, true);
          insist(header[0] === 70 && header[1] === 68 && header[3] === 0 &&
            ((header[2] === 66 && n > 0 && n <= 4096) || (header[2] === 69 && n === 16)),
            "Invalid SPI frame header");
          const body = await w.exact(n + 4, 600 + Math.ceil((n + 14) * 10000 / 115200), signal);
          payload = body.slice(0, n);
          const check = new Uint8Array(header.length + n);
          check.set(header);
          check.set(payload, header.length);
          insist(crc32(check) === u32(body, n), "SPI frame CRC mismatch");
        } catch (e) {
          if (e.name === "AbortError") throw e;
          insist(++bad <= 10, "Too many damaged or missing SPI frames");
          await w.drain(signal);
          await w.send(Uint8Array.of(0x15));
          continue;
        }
        const address = u32(header, 4);
        if (header[2] === 69) {
          insist(address === 0 && u32(payload) === 0 && u32(payload, 4) === capacity && at === capacity, "SPI end frame has the wrong range");
          insist(u32(payload, 8) === crc32(out), "Whole SPI dump CRC mismatch");
          await w.send(Uint8Array.of(6));
          const until = this.now() + 4000;
          let ended = false;
          for (;;) {
            const line = await w.line(until, signal);
            if (line === "> ") break;
            const match = /^fdump end crc32 ([0-9A-F]{8}), (\d+) bytes(?: |$)/.exec(line);
            if (match) {
              insist(!ended && Number.parseInt(match[1], 16) === crc32(out) && Number(match[2]) === capacity, "SPI result line disagrees with the dump");
              ended = true;
            }
            insist(!line.startsWith("fdump stopped"), "Reader reported an interrupted SPI dump");
          }
          insist(ended, "Reader did not confirm the completed SPI dump");
          active = false;
          return out;
        }
        insist(address <= at && address + payload.length <= capacity, "SPI frame address is out of order or outside the chip");
        insist(payload.length === Math.min(4096, capacity - address) && address % 4096 === 0, "SPI frame does not cover one complete block");
        if (address < at) {
          insist(address + payload.length <= at && equal(payload, out.subarray(address, address + payload.length)), "Repeated SPI frame differs from its earlier data");
        } else {
          out.set(payload, at);
          at += payload.length;
          bad = 0;
          progress(onProgress, { stage: "backup", message: "Reading original SPI flash", completed: at, total: capacity, canCancel: true });
        }
        await w.send(Uint8Array.of(6));
      }
    } catch (error) {
      if (active) await w.send(Uint8Array.of(0x18, 0x18, 0x18, 0x18)).catch(() => {});
      throw error;
    }
  }
  capture({ signal, onProgress } = {}) {
    return this.run(async () => {
      const before = await this.inspectInner(signal, onProgress);
      const spi = await this.dump(before.capacity, signal, onProgress);
      progress(onProgress, { stage: "backup", message: "Checking the radio's independent whole-flash CRC", canCancel: true });
      const checked = await this.crcInner(signal);
      insist(checked.capacity === spi.length && checked.crc32 === crc32(spi), "Captured SPI flash differs from the radio's independent checksum");
      const after = await this.identity(signal);
      const marker = await this.mdump(0x080f0000, 16, signal);
      insist(before.uid === after.uid && before.capacity === after.capacity && before.jedec === after.jedec &&
        equal(before.marker, marker), "Radio identity or original marker changed during backup");
      await parseBackup(spi, "captured-stock.bin", { marker, icons: before.icons });
      return { spi, marker, icons: before.icons, uid: before.uid, capacity: before.capacity, crc32: checked.crc32 };
    });
  }
}
