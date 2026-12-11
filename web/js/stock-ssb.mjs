// Owner-supplied Si473x SSB patch only. Never bundle patch bytes in this client.
// Protocol: pinned Ferrite 6dfee849 core/{ssb,link}.rs and app/link.rs;
// extraction: tools/ssbpatch.py; Console v0.9.12 core/install.rs.
// Required Notice: Copyright 2026 Alex Harvey (https://ferritefw.dev)
import { bytes, sha256 } from "./zip.mjs";
import { unpackStockBtf } from "./stock-image.mjs";

export const STOCK_SSB_SHA256 =
  "343076b9e4726056e8db469834f2610e5683095bf19b41674eb5d5bf0fa3dc9f";
const patches = new WeakMap(), activeLinks = new WeakSet();
const TYPE = 0x64, BEGIN = 0, PROGRAM = 1, FINISH = 2, CHECK = 3;
const MIN_BYTES = 500 * 8, MAX_BYTES = 16384 - 64;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (input) => Array.from(input, (b) => b.toString(16).padStart(2, "0")).join("");
const digestBytes = (hash) => Uint8Array.from(hash.match(/../g), (h) => parseInt(h, 16));
function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function notify(callback, value) {
  try { callback?.(value); } catch { /* Progress display cannot interrupt a write. */ }
}

// Scan all eight alignments. A run starts with 0x15 and continues in whole
// eight-byte 0x15/0x16 records. Preserve upstream's first-longest tie behavior.
function longestRun(image) {
  let bestStart = 0, bestCount = 0;
  for (let phase = 0; phase < 8; phase++) {
    let start = 0, count = 0;
    for (let at = phase; at + 8 <= image.length; at += 8) {
      if ((image[at] === 0x15 || image[at] === 0x16) && (count || image[at] === 0x15)) {
        if (!count) start = at;
        count++;
      } else {
        if (count > bestCount) { bestStart = start; bestCount = count; }
        count = 0;
      }
    }
    if (count > bestCount) { bestStart = start; bestCount = count; }
  }
  return { start: bestStart, count: bestCount };
}

/** Structural BTF validation and known-patch extraction, not vendor authenticity.
 * The caller separately validates recovery-file provenance. Only an immutable
 * metadata handle escapes; the source and patch bytes remain private copies. */
export async function prepareStockSsb(input) {
  const snapshot = bytes(input).slice();
  const image = unpackStockBtf(snapshot);
  const stockFirmwareSha256 = await sha256(snapshot);
  const { start, count } = longestRun(image);
  const patch = count * 8 >= MIN_BYTES ? image.slice(start, start + count * 8) : null;
  const patchSha256 = patch ? await sha256(patch) : null;
  const status = !patch ? "missing" : patch.length > MAX_BYTES ? "unsupported-length" :
    patchSha256 === STOCK_SSB_SHA256 ? "known" : "unknown";
  const info = Object.freeze({
    stockFirmwareSha256, patchSha256, byteLength: patch?.length ?? 0,
    available: status === "known", status,
  });
  patches.set(info, { info, patch: info.available ? patch : null });
  return info;
}

/** Validate the private handle and expose only immutable provenance metadata. */
export function stockSsbInfo(handle) {
  const record = patches.get(handle);
  insist(record, "SSB patch was not prepared from a local stock firmware file");
  return record.info;
}

/** Install through firmware-owned SSB_WRITE, never arbitrary SPI writes.
 * Only explicit busy replies are retried. A timed-out write has unknown outcome
 * and stops. The caller must keep its existing exclusive USB/flasher session. */
export async function installStockSsb(link, handle, {
  onProgress, now = () => Date.now(), sleep = delay,
} = {}) {
  const record = patches.get(handle);
  insist(record?.info.available && record.patch, "No verified supported stock SSB patch is available");
  insist(typeof link?.request === "function", "SSB installation needs an active firmware link");
  insist(!activeLinks.has(link), "An SSB installation is already using this link");
  const { info, patch } = record;
  let wrote = false, stage = "ssb-check", completed = 0;
  const started = now();
  activeLinks.add(link);
  const progress = () => notify(onProgress, { stage, completed, total: patch.length, wrote });
  const request = async (payload, mutates = false) => {
    const deadline = now() + 20000;
    for (let attempts = 0; attempts < 400; attempts++) {
      insist(now() - started < 180000, "SSB installation exceeded its time limit");
      let reply;
      try {
        reply = await link.request(TYPE, payload, { timeoutMs: 2500 });
      } catch (error) {
        if (mutates) wrote = true; // It may have executed before the reply was lost.
        throw error;
      }
      if (reply?.status === 7) {
        insist(now() < deadline, "SSB storage remained busy; installation incomplete");
        await sleep(50);
        continue;
      }
      if (reply?.status === 0 && mutates) wrote = true;
      insist(Number.isInteger(reply?.status) && reply.status === 0,
        `Firmware refused SSB operation (status ${reply?.status ?? "missing"}); installation incomplete`);
      insist(reply.data instanceof Uint8Array, "Malformed SSB reply");
      return reply.data;
    }
    throw new Error("SSB storage remained busy; installation incomplete");
  };
  const check = async () => {
    const reply = await request(Uint8Array.of(CHECK));
    if (reply.length === 1 && reply[0] === 0) return null;
    insist(reply.length === 33 && reply[0] === 1, "Malformed SSB verification reply");
    return hex(reply.subarray(1));
  };
  const result = () => Object.freeze({ wrote, stored: true, patchSha256: info.patchSha256, byteLength: patch.length });
  try {
    progress();
    if (await check() === info.patchSha256) {
      stage = "ssb-verified"; completed = patch.length; progress();
      return result();
    }
    stage = "ssb-begin"; progress();
    const begin = new Uint8Array(37);
    new DataView(begin.buffer).setUint32(1, patch.length, true);
    begin[0] = BEGIN; begin.set(digestBytes(info.patchSha256), 5);
    const answer = await request(begin, true);
    insist(answer.length === 1 && (answer[0] === 0 || answer[0] === 1), "Malformed SSB begin reply");
    if (answer[0] === 1) {
      wrote = false; // Firmware explicitly reports a verified existing patch.
    } else {
      stage = "ssb-program";
      for (let at = 0; at < patch.length; at += 64) {
        const piece = patch.subarray(at, at + 64), payload = new Uint8Array(3 + piece.length);
        payload[0] = PROGRAM; new DataView(payload.buffer).setUint16(1, at, true); payload.set(piece, 3);
        insist((await request(payload, true)).length === 0, "Malformed SSB program reply");
        completed = at + piece.length; progress();
      }
      stage = "ssb-finish"; progress();
      insist((await request(Uint8Array.of(FINISH), true)).length === 0, "Malformed SSB finish reply");
    }
    stage = "ssb-verify"; progress();
    insist(await check() === info.patchSha256, "SSB patch did not verify on the radio; installation incomplete");
    stage = "ssb-verified"; completed = patch.length; progress();
    return result();
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught));
    error.wrote = wrote; error.stage = stage;
    throw error;
  } finally { activeLinks.delete(link); }
}
