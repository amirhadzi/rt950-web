// Read-only layout-3 SSTV gallery. ABI: ferrite-core/{sstv,layout,link}.rs.
// This module never uploads a picture, selects a receiver, or sends on air.
import { TYPES, ProtocolError, TimeoutError } from "./protocol.mjs";

export const SSTV = Object.freeze({
  layout: 3,
  base: 0x15d000,
  slotCount: 4,
  slotSize: 41 * 4096,
  headerSize: 64,
  pixelOffset: 4096,
  width: 320,
  maxLines: 256,
  chunkSize: 232,
});
const MODES = new Map([
  [0, "Unknown"],
  [8, "Robot 36"],
  [44, "Martin M1"],
  [60, "Scottie S1"],
  [95, "PD120"],
  [99, "PD90"],
]);
const transfers = new WeakSet();
const decoder = new TextDecoder("utf-8");
const MAX_PIXELS = SSTV.width * SSTV.maxLines * 2;
const BUSY_MS = 4000;
const BUSY_PAUSE_MS = 50;

export class PictureChangedError extends Error {
  constructor() {
    super(
      "This SSTV slot changed during transfer. Refresh the slots and try again.",
    );
    this.name = "PictureChangedError";
  }
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError("Expected picture bytes");
}
function slotNumber(slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SSTV.slotCount)
    throw new RangeError("SSTV slot must be an integer from 0 to 3");
  return slot;
}
function abortError() {
  const error = new Error("Picture transfer cancelled");
  error.name = "AbortError";
  return error;
}
function checkSignal(signal) {
  if (signal?.aborted) throw abortError();
}
function abortable(promise, signal) {
  if (!signal) return promise;
  // Still observe an already-submitted LINK request after cancellation. It must
  // consume its own reply/timeout before Link releases its single-flight queue.
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
function wait(ms, signal) {
  checkSignal(signal);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Parse one exact 64-byte stored header. No magic means an empty/non-picture slot.
 * lines=null means reception has not finalized the row count; it is not a live preview.
 * complete=false with a finite positive row count is a finished partial reception.
 * utc is the radio's recorded UTC field (0 means unavailable), never host receive time.
 */
export function parseSstvHeader(input) {
  const bytes = asBytes(input);
  if (bytes.length !== SSTV.headerSize)
    throw new ProtocolError("SSTV header must contain exactly 64 bytes");
  if (bytes[0] !== 83 || bytes[1] !== 83 || bytes[2] !== 84 || bytes[3] !== 86)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = bytes[5],
    vis = bytes[6],
    width = view.getUint16(8, true),
    lines = view.getUint16(10, true);
  if (
    bytes[4] !== 1 ||
    ![1, 2].includes(kind) ||
    width !== SSTV.width ||
    (lines !== 0xffff && lines > SSTV.maxLines)
  )
    throw new ProtocolError("Unsupported SSTV picture header");
  const name = bytes.subarray(20, 36),
    end = name.findIndex((byte) => byte === 0 || byte === 255);
  const freq10 = view.getUint32(16, true);
  return {
    kind: kind === 1 ? "received" : "to send",
    mode: MODES.get(vis) ?? `VIS ${vis}`,
    vis,
    complete: !(bytes[7] & 1),
    lines: lines === 0xffff ? null : lines,
    width,
    freq: freq10 ? freq10 / 100000 : null,
    frequencyHz: freq10 ? freq10 * 10 : null,
    freq10,
    name: decoder.decode(end < 0 ? name : name.subarray(0, end)),
    seq: view.getUint32(36, true),
    utc: view.getUint32(12, true),
  };
}

/** RGB565 is stored little-endian. Expand 5/6-bit components by bit replication. */
export function rgb565ToRgba(input) {
  const bytes = asBytes(input);
  if (bytes.length % 2) throw new RangeError("An RGB565 pixel needs two bytes");
  if (bytes.length > MAX_PIXELS)
    throw new RangeError("Picture exceeds 320 × 256 pixels");
  const rgba = new Uint8ClampedArray(bytes.length * 2);
  for (let at = 0; at < bytes.length; at += 2) {
    const pixel = bytes[at] | (bytes[at + 1] << 8);
    const red = pixel >>> 11,
      green = (pixel >>> 5) & 63,
      blue = pixel & 31;
    rgba[at * 2] = (red << 3) | (red >>> 2);
    rgba[at * 2 + 1] = (green << 2) | (green >>> 4);
    rgba[at * 2 + 2] = (blue << 3) | (blue >>> 2);
    rgba[at * 2 + 3] = 255;
  }
  return rgba;
}

function context(radio, signal, picture) {
  checkSignal(signal);
  if (!radio?.link || typeof radio.link.ok !== "function" || !radio.info)
    throw new Error("Connect to the radio before reading stored pictures");
  // Offsets are published only for layout 3. Do not guess during migration or
  // when a future firmware has changed the storage layout.
  if (
    radio.info.layout !== SSTV.layout ||
    radio.info.storedLayout !== SSTV.layout
  )
    throw new Error(
      "Stored picture reads require firmware and storage layout 3",
    );
  if (transfers.has(radio))
    throw new Error("A picture operation is already in progress");
  const slow = !!(
    radio.transport?.slow ||
    radio.link.transport?.slow ||
    radio.transport?.kind === "ble"
  );
  return {
    radio,
    info: radio.info,
    link: radio.link,
    signal,
    deadline:
      performance.now() + (picture ? (slow ? 20 * 60000 : 3 * 60000) : 60000),
    requestTimeout: slow ? 12000 : 4000,
  };
}
function check(context) {
  checkSignal(context.signal);
  if (
    context.radio.info !== context.info ||
    context.radio.link !== context.link ||
    context.link.closed
  )
    throw new Error("Radio connection changed during picture transfer");
  if (performance.now() >= context.deadline)
    throw new TimeoutError("Stored picture read deadline exceeded");
}
function sameBytes(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

async function readBlock(context, slot, offset, length) {
  check(context);
  const pixelsEnd = SSTV.pixelOffset + MAX_PIXELS;
  // Restrict even internal callers to one exact header or the known pixel area.
  // Never read calibration, another slot, padding, boot fonts, or update data.
  if (
    !Number.isInteger(length) ||
    length < 1 ||
    length > SSTV.chunkSize ||
    !Number.isInteger(offset) ||
    !(
      (offset === 0 && length === SSTV.headerSize) ||
      (offset >= SSTV.pixelOffset && offset + length <= pixelsEnd)
    )
  )
    throw new RangeError(
      "Picture read is outside a known SSTV header or pixel region",
    );
  const address = SSTV.base + slotNumber(slot) * SSTV.slotSize + offset;
  const payload = new Uint8Array(6);
  payload[0] = 0; // DATA_READ/READ; a read, never ERASE/PROGRAM or CRC work.
  new DataView(payload.buffer).setUint32(1, address, true);
  payload[5] = length;
  const busyDeadline = performance.now() + BUSY_MS;
  for (let attempt = 0; attempt <= BUSY_MS / BUSY_PAUSE_MS; attempt++) {
    check(context);
    try {
      const result = await abortable(
        context.link.ok(TYPES.DATA_READ, payload, {
          timeoutMs: Math.max(
            1,
            Math.min(
              context.requestTimeout,
              context.deadline - performance.now(),
            ),
          ),
        }),
        context.signal,
      );
      check(context);
      const bytes = asBytes(result);
      if (bytes.length !== length)
        throw new ProtocolError("The radio returned an incomplete SSTV block");
      return bytes.slice();
    } catch (error) {
      check(context);
      // Explicit BUSY means no bytes were read. Timeouts/disconnects are surfaced
      // without automatic replay; no write-like operation exists in this module.
      if (error.status !== 7 || performance.now() >= busyDeadline) throw error;
      await wait(
        Math.min(BUSY_PAUSE_MS, Math.max(1, busyDeadline - performance.now())),
        context.signal,
      );
    }
  }
  throw new Error("Picture storage remained busy");
}

/** Read all four slots, including the read-only preview of slot 0's send picture.
 * No switch to the handset's SSTV screen or receiver mode occurs. Listings may
 * become stale immediately; fetchPicture always re-reads the chosen header.
 */
export async function listPictures(radio, { signal } = {}) {
  const ctx = context(radio, signal, false);
  transfers.add(radio);
  try {
    const result = [];
    for (let slot = 0; slot < SSTV.slotCount; slot++) {
      const info = parseSstvHeader(
        await readBlock(ctx, slot, 0, SSTV.headerSize),
      );
      result.push({ slot, info, empty: info === null });
    }
    return result;
  } finally {
    transfers.delete(radio);
  }
}

/** Retrieve only finalized stored rows. The final header comparison must pass
 * before pixels are returned. "verified" means that header matched, not an
 * atomic flash snapshot or an image checksum. BLE is
 * supported without a UART speed change and may take several minutes.
 * Cancellation rejects promptly; one queued/in-flight LINK read can still drain.
 */
export async function fetchPicture(radio, slot, { signal, onProgress } = {}) {
  slotNumber(slot);
  const ctx = context(radio, signal, true);
  transfers.add(radio);
  try {
    const start = await readBlock(ctx, slot, 0, SSTV.headerSize),
      info = parseSstvHeader(start);
    if (!info) throw new Error("This SSTV slot is empty");
    if (info.lines === null)
      throw new Error(
        "This SSTV picture is still being received; refresh after reception ends",
      );
    if (info.lines === 0)
      throw new Error("This SSTV slot has no stored picture lines");
    const pixels = new Uint8Array(info.width * info.lines * 2);
    const progress = (stage, completed) => {
      try {
        onProgress?.({ slot, stage, completed, total: pixels.length });
      } catch {
        /* Display observers do not control reads. */
      }
    };
    progress("pixels", 0);
    for (let offset = 0; offset < pixels.length; offset += SSTV.chunkSize) {
      const block = await readBlock(
        ctx,
        slot,
        SSTV.pixelOffset + offset,
        Math.min(SSTV.chunkSize, pixels.length - offset),
      );
      pixels.set(block, offset);
      progress("pixels", offset + block.length);
    }
    const end = await readBlock(ctx, slot, 0, SSTV.headerSize);
    if (!sameBytes(start, end)) throw new PictureChangedError();
    progress("verified", pixels.length);
    check(ctx);
    return { slot, info, width: info.width, height: info.lines, pixels };
  } finally {
    transfers.delete(radio);
  }
}

/** Original synthetic colour geometry for an explicit demo. No RF data or art. */
export function demoPicture(slot = 1) {
  slotNumber(slot);
  const pixels = new Uint8Array(MAX_PIXELS);
  const view = new DataView(pixels.buffer);
  for (let y = 0; y < SSTV.maxLines; y++)
    for (let x = 0; x < SSTV.width; x++) {
      const red = Math.floor((x * 31) / (SSTV.width - 1));
      const green = Math.floor((y * 63) / (SSTV.maxLines - 1));
      const blue = ((x >> 5) + (y >> 5) + slot) % 2 ? 31 : 4;
      const grid = x % 40 === 0 || y % 32 === 0;
      view.setUint16(
        (y * SSTV.width + x) * 2,
        grid ? 0xffff : (red << 11) | (green << 5) | blue,
        true,
      );
    }
  const info = {
    kind: slot === 0 ? "to send" : "received",
    mode: "Synthetic demo",
    vis: 0,
    complete: true,
    lines: SSTV.maxLines,
    width: SSTV.width,
    freq: null,
    frequencyHz: null,
    freq10: 0,
    name: "Synthetic demo",
    seq: slot + 1,
    utc: 0,
  };
  return {
    slot,
    info,
    width: SSTV.width,
    height: SSTV.maxLines,
    pixels,
    synthetic: true,
  };
}
