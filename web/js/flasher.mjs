// Cable-only layout-3 updates and a separate stock-install proof. Ordinary
// update preflight still refuses stock; stock install requires a saved capture,
// fresh reader identity/data checks and verified first-boot storage.
import { bytes, crc32 } from "./zip.mjs";
import {
  firmwareRecord,
  backupRecord,
  MARKER_OFF,
  spiTarget,
} from "./firmware.mjs";
import { verifySavedStockBackup, validateStockSpi, capturedStockFirmwareHash } from "./stock-backup.mjs";
import { stockSsbInfo, installStockSsb } from "./stock-ssb.mjs";
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const proofs = new WeakMap();
const stockLeases = new WeakSet();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function bounded(operation, ms, label) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function join(...arrays) {
  const b = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    b.set(a, at);
    at += a.length;
  }
  return b;
}
function le(op, ...values) {
  const b = new Uint8Array(1 + 4 * values.length),
    d = new DataView(b.buffer);
  b[0] = op;
  values.forEach((v, i) => d.setUint32(1 + 4 * i, v, true));
  return b;
}
function u32(b) {
  insist(b.length === 4, "Invalid CRC readback length");
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);
}
export function bootCrc16(b, initial = 0) {
  let c = initial;
  for (const x of b) {
    c ^= x << 8;
    for (let k = 0; k < 8; k++)
      c = ((c << 1) ^ (c & 0x8000 ? 0x1021 : 0)) & 65535;
  }
  return c;
}
export function bootFrame(command, sequence = 0, payload = new Uint8Array()) {
  const b = new Uint8Array(9 + payload.length),
    d = new DataView(b.buffer);
  b[0] = 0xaa;
  b[1] = command;
  d.setUint16(2, sequence);
  d.setUint16(4, payload.length);
  b.set(payload, 6);
  d.setUint16(6 + payload.length, bootCrc16(b.subarray(1, 6 + payload.length)));
  b[b.length - 1] = 0x55;
  return b;
}
export function bootReply(frame) {
  const b = bytes(frame);
  if (
    b.length !== 9 ||
    b[0] !== 0xaa ||
    b[8] !== 0x55 ||
    b[2] !== 0 ||
    b[4] !== 0 ||
    b[5] !== 0 ||
    bootCrc16(b.subarray(1, 6)) !== ((b[6] << 8) | b[7])
  )
    return null;
  return { command: b[1], result: b[3] };
}
function rebootFrame() {
  const body = Uint8Array.of(0x21, 1),
    c = bootCrc16(body, 0xffff),
    raw = Uint8Array.of(...body, c & 255, c >>> 8);
  const out = [0, 0];
  let codeAt = 1,
    code = 1;
  for (const b of raw) {
    if (!b) {
      out[codeAt] = code;
      codeAt = out.length;
      out.push(0);
      code = 1;
    } else {
      out.push(b);
      code++;
    }
  }
  out[codeAt] = code;
  out.push(0);
  return Uint8Array.from(out);
}
export function uidText(raw) {
  if (raw.length !== 12 || raw.every((v) => v === 0)) return null;
  const digits = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  for (let i = 0; i < 20; i++) {
    let n = 0;
    for (let k = 0; k < 5; k++) {
      const bit = i * 5 + k;
      n = (n << 1) | (bit < 96 ? (raw[bit >>> 3] >>> (7 - (bit & 7))) & 1 : 0);
    }
    out += digits[n];
  }
  return out;
}
function identity(info) {
  insist(info.length >= 1, "Missing radio INFO");
  let at = 1 + info[0];
  insist(at + 9 <= info.length, "Truncated radio INFO");
  const version = decoder.decode(info.subarray(1, at));
  at += 8;
  const callLength = info[at++];
  at += callLength;
  insist(at + 15 <= info.length, "Radio INFO lacks UID/layout fields");
  const build = info[at++],
    uid = uidText(info.subarray(at, at + 12));
  at += 12;
  insist(
    uid,
    "Radio has not supplied its factory UID; wait and preflight again",
  );
  return {
    uid,
    version,
    build,
    firmwareLayout: info[at],
    dataLayout: info[at + 1],
  };
}
function helloInfo(reply) {
  const b = reply?.raw || reply;
  insist(
    b instanceof Uint8Array && b.length >= 8 && b[0] === 1,
    "Unsupported or missing LINK protocol; an original stock radio uses the separate First install route",
  );
  const at = 4 + b[3];
  insist(b.length >= at + 4, "Radio HELLO lacks layout information");
  return {
    authorised: reply?.authorised ?? !!b[2],
    caps: b[at + 1],
    firmwareLayout: b[at + 2],
    dataLayout: b[at + 3],
  };
}
async function markFrom(link) {
  for (let at = 0xe000; at < 0xf000; at += 224) {
    const n = Math.min(224, 0xf000 - at),
      p = join(le(0, at), Uint8Array.of(n));
    const b = await link.ok(0x61, p, { timeoutMs: 2500 });
    insist(b.length === n, "Truncated migration marker read");
    for (let off = 0; off + 16 <= b.length; off += 16) {
      const r = b.subarray(off, off + 16);
      if (r.every((v) => v === 255)) return null;
      const d = new DataView(r.buffer, r.byteOffset, r.byteLength);
      if (
        d.getUint32(0, true) === 0x564d5246 &&
        d.getUint32(12, true) === crc32(r.subarray(0, 12))
      )
        return d.getUint16(4, true);
    }
  }
  return null;
}
async function inspect(link, pin) {
  const hello = helloInfo(await link.hello({ name: "RT950 web updater", pin }));
  const id = identity(
    await link.ok(0x02, new Uint8Array(), { timeoutMs: 2500 }),
  );
  insist(hello.authorised, "Radio did not authorise the cable session");
  insist(
    hello.firmwareLayout === id.firmwareLayout &&
      hello.dataLayout === id.dataLayout,
    "Radio layout changed during preflight",
  );
  const recovered =
    id.dataLayout === 255 &&
    id.firmwareLayout === 3 &&
    (await markFrom(link)) === 3;
  insist(
    id.firmwareLayout === 3 && (id.dataLayout === 3 || recovered),
    "This updater requires installed layout 3; original stock radios use First install, while unsupported existing layouts need native migration/recovery guidance",
  );
  return { ...id, caps: hello.caps, recoveredParts: recovered };
}
async function idleForUpdate(link, id) {
  const status = async () => {
    insist(
      typeof link.uiText === "function",
      "A live transmit-status check is required before updating",
    );
    const text = await link.uiText(2, {
      maxBytes: 1024,
      maxChunks: 8,
      timeoutMs: 5000,
    });
    const line = text.trim();
    insist(
      /^st\s/.test(line) &&
        /(?:^|\s)keyed=-($|\s)/.test(line) &&
        /(?:^|\s)remote=0($|\s)/.test(line),
      "Release PTT and stop transmitting before updating firmware",
    );
    insist(
      !/(?:^|\s)mode=xb($|\s)/.test(line) &&
        !/(?:^|\s)xb=1(?:,|$|\s)/.test(line),
      "Stop the crossband repeater before updating firmware",
    );
  };
  await status();
  let surveyChecked = false;
  if (id.caps & 4) {
    insist(
      typeof link.command === "function",
      "Survey status could not be checked",
    );
    const text = await link.command("survey", {
      maxBytes: 16384,
      maxChunks: 128,
      timeoutMs: 10000,
    });
    const first = text.trim().split(/\r?\n/)[0];
    if (!/(?:^|\s)survey: no such command; help lists them\s*$/.test(first)) {
      let header;
      try {
        header = JSON.parse(first);
      } catch {
        throw new Error(
          "Survey status is unreadable; stop it and reconnect before updating",
        );
      }
      insist(
        header?.schema === "rt950.survey.v1" && [0, 1].includes(header.running),
        "Survey status is unsupported; stop it before updating",
      );
      insist(
        header.running === 0,
        "Stop the active survey before updating firmware",
      );
      surveyChecked = true;
    }
    // A terminal read may span several UI ticks; check TX once more before reboot.
    await status();
  }
  return { surveyChecked };
}
function checkInputs(
  transport,
  firmware,
  backup,
  { allowUnsigned = false, sameRadioConfirmed = false } = {},
) {
  insist(
    transport?.kind === "serial",
    "Firmware flashing requires the programming cable; Bluetooth is not supported",
  );
  const f = firmwareRecord(firmware),
    b = backupRecord(backup);
  insist(
    firmware.signed || allowUnsigned === true,
    "Explicit acknowledgement is required for this unsigned firmware",
  );
  insist(
    sameRadioConfirmed === true,
    "Confirm that this backup belongs to this handset",
  );
  if (f.image.length > MARKER_OFF)
    insist(
      b.marker,
      "This image overwrites the MCU marker; supply the original marker in the backup or companion file",
    );
  if (f.image.length > 0x7d000)
    insist(
      b.icons,
      "This image overwrites the stock menu icons; supply the original icons in the backup or companion file",
    );
  for (const p of f.parts)
    insist(
      p.address + p.maximum <= b.spi.length,
      "Firmware assets exceed the flash capacity recorded by this backup",
    );
  return { f, b };
}
function matchIdentity(id, backup, expected) {
  if (backup.uid)
    insist(
      id.uid === backup.uid,
      "Backup UID does not match the connected radio",
    );
  if (expected)
    insist(
      id.uid === expected.uid,
      "The connected radio changed after preflight",
    );
}
async function withStockCable(transport, fn) {
  insist(!stockLeases.has(transport), "The first-install cable is already in use");
  stockLeases.add(transport);
  try {
    return await fn(transport);
  } finally {
    stockLeases.delete(transport);
  }
}
async function verifyStockReader(reader, transport, backup, { signal, onProgress } = {}) {
  if (signal?.aborted) throw new Error("Stock installation check cancelled before writing");
  insist(reader?.transport === transport, "The backup reader must own this exact cable");
  const b = backupRecord(backup);
  validateStockSpi(b.spi);
  insist(b.spi.length >= 0x300000, "This firmware needs at least 4 MiB of radio storage");
  insist(backup.uid && b.marker && b.icons, "The original backup must include identity, marker and menu icons");
  const id = await reader.inspect({ signal, onProgress });
  insist(id.uid === backup.uid, "The connected radio does not match the saved backup");
  insist(id.capacity === b.spi.length, "The radio storage capacity changed after backup");
  for (const key of ["marker", "icons"])
    insist(id[key]?.length === b[key].length && id[key].every((value, i) => value === b[key][i]),
      `The radio's original ${key} changed after backup`);
  onProgress?.({ stage: "preflight", message: "Checking the original whole-flash CRC; this can take several minutes", canCancel: true });
  const current = await reader.flashCrc({ signal });
  if (signal?.aborted) throw new Error("Stock installation check cancelled before writing");
  insist(current.capacity === b.spi.length && current.crc32 === crc32(b.spi),
    "Radio storage changed after backup; capture and save a new original backup");
  return { uid: id.uid, capacity: id.capacity };
}
// A separate proof for initial installation. Existing update preflight continues
// to require a running layout-3 installation; stock never enters that path.
export async function prepareStockInstall({
  transport, firmware, capturedBackup, savedBackupBytes, readerClient,
  allowUnsigned = false, sameRadioConfirmed = false, signal, onProgress,
  stockSsb = null,
} = {}) {
  const backup = await verifySavedStockBackup(savedBackupBytes, capturedBackup);
  checkInputs(transport, firmware, backup, { allowUnsigned, sameRadioConfirmed });
  if (stockSsb) {
    const patch = stockSsbInfo(stockSsb);
    insist(patch.available, "The selected stock SSB patch is not supported");
    insist(patch.stockFirmwareSha256 === capturedStockFirmwareHash(capturedBackup),
      "The SSB patch does not come from the stock firmware recorded with this backup");
  }
  const id = await withStockCable(transport, () => verifyStockReader(readerClient, transport, backup, { signal, onProgress }));
  const summary = Object.freeze({
    identity: Object.freeze(id),
    layout: 3,
    initialStock: true,
    ssbIncluded: !!stockSsb,
    firmwareSha256: firmware.sha256,
    backupSha256: backup.sha256,
    warnings: Object.freeze([
      "The first boot initializes community storage. Original channels and recordings are preserved in your saved backup, not imported automatically.",
      "This browser first-install sequence still needs physical stock-radio validation.",
    ]),
  });
  proofs.set(summary, {
    transport, firmware, backup, allowUnsigned, sameRadioConfirmed, id,
    initialStock: true, readerClient, stockSsb,
  });
  return { preflight: summary, backup };
}
async function verifyInitialStorage(link, backup) {
  const header = await link.ok(0x61, join(le(0, 0), Uint8Array.of(20)), { timeoutMs: 5000 });
  insist(header?.length === 20, "New radio storage header could not be read");
  const h = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const checked = header.slice(0, 16);
  checked.fill(255, 6, 10);
  insist(h.getUint32(0, true) === 0x54525246 && h.getUint16(4, true) === 3 &&
    h.getUint32(16, true) === crc32(checked), "New radio storage did not initialise correctly");
  insist(h.getUint32(6, true) === backup.calibrationCrc32,
    "Recorded calibration does not match the original backup; installation stopped");
}
export async function prepareUpdate({
  transport,
  link,
  firmware,
  backup,
  allowUnsigned = false,
  sameRadioConfirmed = false,
  pin,
} = {}) {
  checkInputs(transport, firmware, backup, {
    allowUnsigned,
    sameRadioConfirmed,
  });
  insist(
    link?.hello && link?.ok,
    "Connect to a compatible radio before preflight",
  );
  const id = await inspect(link, pin);
  matchIdentity(id, backup);
  const safety = await idleForUpdate(link, id);
  const warnings = [...backup.warnings];
  if (!backup.uid)
    warnings.push(
      "Live calibration cannot be read by LINK; backup identity remains operator-confirmed.",
    );
  const summary = Object.freeze({
    identity: Object.freeze(id),
    layout: 3,
    safety: Object.freeze(safety),
    firmwareSha256: firmware.sha256,
    backupSha256: backup.sha256,
    warnings: Object.freeze(warnings),
  });
  proofs.set(summary, {
    transport,
    link,
    firmware,
    backup,
    allowUnsigned,
    sameRadioConfirmed,
    pin,
    id,
  });
  return summary;
}
export class FlashError extends Error {
  constructor(message, { stage, wrote = false, cause } = {}) {
    super(message, { cause });
    this.name = "FlashError";
    this.stage = stage;
    this.wrote = wrote;
    this.recovery = wrote
      ? "Update incomplete. Keep the backup and image. Do not treat MCU progress as a complete update; reconnect and retry the full package with the documented updater."
      : "No firmware bytes were written.";
  }
}
export class FirmwareFlasher {
  constructor({
    linkFactory = async (transport) =>
      new (await import("./protocol.mjs")).Link(transport),
    sleep: wait = sleep,
    now = () => performance.now(),
    bootTimeoutMs = 30000,
    startTimeoutMs = 45000,
  } = {}) {
    this.linkFactory = linkFactory;
    this.wait = wait;
    this.now = now;
    this.bootTimeoutMs = bootTimeoutMs;
    this.startTimeoutMs = startTimeoutMs;
    this.running = false;
  }
  static install(options) {
    return new FirmwareFlasher().install(options);
  }
  async install({
    transport,
    link,
    firmware,
    backup,
    preflight,
    confirmInstall = false,
    onProgress = () => {},
    signal,
    pin,
  } = {}) {
    insist(!this.running, "An installation is already running");
    const proof = proofs.get(preflight);
    insist(
      proof &&
        proof.transport === transport &&
        proof.firmware === firmware &&
        proof.backup === backup,
      "Complete preflight for these exact files and this cable first",
    );
    insist(
      confirmInstall === true,
      "Installation requires an explicit Install action after preflight",
    );
    const owner = proof.initialStock
      ? { exclusive: (fn) => withStockCable(transport, fn) }
      : link || proof.link;
    insist(
      typeof owner.exclusive === "function",
      "Flashing requires exclusive ownership of the cable",
    );
    const { f } = checkInputs(transport, firmware, backup, proof);
    let stage = "preflight",
      wrote = false;
    this.running = true;
    const report = (message, completed = 0, total = 0) => {
      try {
        onProgress({ stage, message, completed, total, canCancel: !wrote });
      } catch {
        /* UI observers cannot interrupt a flash write. */
      }
    };
    const cancel = () => {
      if (!wrote && signal?.aborted)
        throw new FlashError("Installation cancelled before firmware writes", {
          stage,
        });
    };
    try {
      return await owner.exclusive(async (port) => {
        insist(port === transport, "Cable ownership changed");
        cancel();
        if (port.setBaudRate)
          await bounded(port.setBaudRate(115200), 5000, "Cable baud change");
        if (proof.initialStock) {
          report("Rechecking the reader, original backup and unchanged radio storage");
          await verifyStockReader(proof.readerClient, port, backup, { signal });
        } else {
          const fresh = await this.linkFactory(port),
            id = await inspect(fresh, pin ?? proof.pin);
          matchIdentity(id, backup, proof.id);
          await idleForUpdate(fresh, id);
        }
        cancel();
        report(
          "Radio identity, layout and activity checks passed; preparing bootloader",
        );
        const clear = async () => {
          if (port.discardInput) await port.discardInput();
          else if (port.clear) await port.clear();
        };
        const send = (b) => bounded(port.write(b), 5000, "Cable write");
        let buffered = new Uint8Array();
        const readReply = async (expected, timeout) => {
          const until = this.now() + timeout;
          while (true) {
            while (buffered.length >= 9) {
              const at = buffered.indexOf(0xaa);
              if (at < 0) {
                buffered = new Uint8Array();
                break;
              }
              if (at) buffered = buffered.slice(at);
              if (buffered.length < 9) break;
              const result = bootReply(buffered.subarray(0, 9));
              buffered = buffered.slice(result ? 9 : 1);
              if (result?.command === expected) return result.result;
            }
            if (this.now() >= until) return null;
            const chunk = await port.read({
              timeoutMs: Math.max(1, until - this.now()),
            });
            if (chunk.length) buffered = join(buffered, chunk).slice(-8192);
          }
        };
        const command = async (
          cmd,
          seq = 0,
          data = new Uint8Array(),
          timeout = 2000,
        ) => {
          for (let attempt = 0; attempt < 3; attempt++) {
            await clear();
            buffered = new Uint8Array();
            await send(bootFrame(cmd, seq, data));
            const result = await readReply(cmd, timeout);
            if (result !== null && result !== 0xe1) return result;
          }
          return null;
        };
        stage = "bootloader";
        report(
          "Waiting for bootloader. If needed, power-cycle only while waiting; do not interrupt a transfer.",
        );
        await clear();
        await send(rebootFrame());
        await this.wait(100);
        await send(encoder.encode("\r\nreboot\r\n"));
        const start = this.now();
        let ready = false;
        while (this.now() - start < this.bootTimeoutMs) {
          cancel();
          await send(bootFrame(0x42));
          const r = await readReply(0x42, 50);
          if (r === 6 || r === 0xe5) {
            ready = true;
            break;
          }
        }
        insist(ready, "Bootloader did not answer; no firmware was written");
        await this.wait(100);
        cancel();
        for (const [cmd, payload] of [
          [0x0a, new Uint8Array()],
          [0x02, f.btf.slice(0x3e0, 0x400)],
        ])
          insist(
            (await command(cmd, 0, payload)) === 6,
            `Bootloader rejected command 0x${cmd.toString(16)}`,
          );
        const blocks = f.btf.length / 1024,
          count = Uint8Array.of((blocks - 1) >>> 8, (blocks - 1) & 255);
        cancel();
        // COUNT prepares the flash transaction. From this boundary cancellation is
        // disabled; finishing the verified package is safer than stopping mid-image.
        wrote = true;
        stage = "mcu";
        report(
          "Writing MCU firmware; keep the cable and power connected",
          0,
          blocks,
        );
        insist(
          (await command(0x04, 0, count)) === 6,
          "Bootloader rejected the block count",
        );
        for (let seq = 0; seq < blocks; seq++) {
          insist(
            (await command(
              0x03,
              seq,
              f.btf.subarray(seq * 1024, (seq + 1) * 1024),
              3000,
            )) === 6,
            `MCU block ${seq} was not acknowledged; transfer incomplete`,
          );
          report("Writing MCU firmware", seq + 1, blocks);
        }
        const end = await command(0x45);
        insist(end === 6 || end === null, "Bootloader rejected completion");
        stage = "starting";
        report(
          "MCU transfer complete; waiting for firmware before writing SPI assets",
        );
        await this.wait(800);
        const connect = async () => {
          const deadline = this.now() + this.startTimeoutMs;
          let last;
          while (this.now() < deadline) {
            try {
              await clear();
              const candidate = await this.linkFactory(port),
                radio = await inspect(candidate, pin ?? proof.pin);
              matchIdentity(radio, backup, proof.id);
              return { candidate, radio };
            } catch (error) {
              last = error;
              if (
                error.name === "DisconnectedError" ||
                /UID|identity|changed|protocol|migration|layout/.test(
                  error.message,
                )
              )
                throw error;
              await this.wait(500);
            }
          }
          throw new Error(
            `Firmware did not reconnect: ${last?.message || "timeout"}`,
          );
        };
        let { candidate: active, radio } = await connect();
        const checkRunning = async (radio) => {
          insist(
            radio.version === f.manifest.version,
            "Running firmware version does not match the package",
          );
          const receive =
            f.manifest.kind === "rx" || f.manifest.kind === "bringup";
          insist(
            receive
              ? (radio.build & 0x3f) === 0
              : [1, 3].includes(radio.build & 0x3f),
            "Running transmit capability does not match the package",
          );
          insist(
            !!(radio.build & 0x80) ===
              ["bringup", "txbench"].includes(f.manifest.kind),
            "Running bench capability does not match the package",
          );
          // Version and flavour are shared by many revisions. Never write build-
          // bound SPI assets until the running MCU reports this exact package ID.
          const text = await active.uiText(4, {
            maxBytes: 16384,
            maxChunks: 128,
            timeoutMs: 15000,
          });
          const lines = text
            .split(/\r?\n/)
            .filter((line) => line.startsWith("firmware version="));
          const build =
            lines.length === 1
              ? lines[0].match(/(?:^|\s)build=([^\s]+)(?:\s|$)/)?.[1]
              : null;
          insist(
            build === f.manifest.build,
            "Running MCU build ID does not match the package; SPI assets were not approved",
          );
        };
        await checkRunning(radio);
        if (proof.initialStock) await verifyInitialStorage(active, backup);
        const go = async (type, payload) => {
          const deadline = this.now() + 15000;
          while (true) {
            const r = await active.request(type, payload, { timeoutMs: 2500 });
            if (r.status === 0) return r.data;
            insist(
              r.status === 7 && this.now() < deadline,
              `Firmware refused SPI operation (status ${r.status}); update incomplete`,
            );
            await this.wait(20);
          }
        };
        const verifyParts = async () => {
          for (const p of f.parts)
            insist(
              u32(await go(0x61, le(1, p.address, p.data.length))) === p.crc32,
              `${p.name}: SPI CRC readback mismatch`,
            );
        };
        stage = "spi";
        for (let i = 0; i < f.parts.length; i++) {
          const p = f.parts[i];
          spiTarget(p.address, p.data.length, p.maximum);
          report(`Writing ${p.name}`, i, f.parts.length);
          await go(0x62, Uint8Array.of(3, i + 1, f.parts.length));
          for (
            let address = p.address;
            address < p.address + p.data.length;
            address += 4096
          )
            await go(0x62, le(0, address));
          for (let off = 0; off < p.data.length; off += 64) {
            const chunk = p.data.subarray(off, off + 64);
            if (!chunk.every((x) => x === 255))
              await go(0x62, join(le(1, p.address + off), chunk));
          }
          insist(
            u32(await go(0x61, le(1, p.address, p.data.length))) === p.crc32,
            `${p.name}: SPI CRC readback mismatch`,
          );
          report(`Verified ${p.name}`, i + 1, f.parts.length);
        }
        if (f.parts.length) {
          stage = "stamp";
          report(
            "All assets verified; stamping layout and waiting for restart",
          );
          await go(0x62, Uint8Array.of(2, 3, 0));
          await this.wait(1200);
          ({ candidate: active, radio } = await connect());
          await checkRunning(radio);
          if (proof.initialStock) await verifyInitialStorage(active, backup);
          insist(radio.dataLayout === 3, "Layout stamp did not complete");
          await verifyParts();
        }
        let ssbVerified = false;
        if (proof.initialStock && proof.stockSsb) {
          stage = "ssb";
          report("Preserving USB/LSB/CW receive support from your own stock firmware");
          await installStockSsb(active, proof.stockSsb, {
            now: this.now, sleep: this.wait,
            onProgress: (p) => report(p.message || "Writing stock SSB patch", p.completed, p.total),
          });
          ssbVerified = true;
        }
        stage = "complete";
        report(
          f.parts.length
            ? "MCU acknowledged, every SPI asset read back, layout stamped and radio responding"
            : "MCU acknowledged and radio responding; package contains no SPI assets",
          f.parts.length,
          f.parts.length,
        );
        return {
          complete: true,
          firmwareSha256: firmware.sha256,
          build: f.manifest.build,
          identity: radio,
          partsVerified: f.parts.length,
          layoutStamped: f.parts.length > 0,
          ssbVerified,
        };
      });
    } catch (error) {
      if (error instanceof FlashError) throw error;
      throw new FlashError(error.message, { stage, wrote, cause: error });
    } finally {
      this.running = false;
    }
  }
}
