// LINK protocol 1, matching ferrite-core/link.rs and tools/ferrite_link.py.
// No compression negotiation and no background reader: an exclusive bootloader
// operation can own the byte transport without another consumer stealing bytes.
export const TYPES = Object.freeze({
  HELLO: 0x01,
  INFO: 0x02,
  AUTH: 0x04,
  READ: 0x10,
  WRITE: 0x11,
  DELETE: 0x12,
  BEGIN: 0x13,
  END: 0x14,
  USED: 0x15,
  SLOT: 0x16,
  READ_MANY: 0x17,
  WRITE_MANY: 0x18,
  STREAM: 0x19,
  STREAM_MORE: 0x1a,
  BAUD: 0x20,
  REBOOT: 0x21,
  KEY: 0x30,
  CMD: 0x31,
  MORE: 0x32,
  UI: 0x33,
  STATE: 0x34,
  TUNE: 0x35,
  LOG_READ: 0x40,
  SUBSCRIBE: 0x50,
  EVENT: 0x51,
  AUDIO: 0x56,
  AUDIO_DATA: 0x57,
  AUDIO_RAW: 0x58,
  DATA_READ: 0x61,
  DATA_WRITE: 0x62,
  CLOCK: 0x63,
  Z: 0x7d,
});
export const WHAT = Object.freeze({
  SETTINGS: 1,
  CHANNEL: 2,
  ZONE: 3,
  PRESET: 4,
  APRS: 5,
  CONTACT: 6,
  POSITION: 7,
  QUICK: 8,
  WAYPOINT: 9,
  DTMF: 10,
  PRESET_SKIPS: 11,
});
const WHOLE = new Set([2, 3, 4, 6, 7, 8, 9, 10, 11]);
const READ_ONLY = new Set([
  TYPES.HELLO,
  TYPES.INFO,
  TYPES.READ,
  TYPES.READ_MANY,
  TYPES.USED,
  TYPES.UI,
  TYPES.STATE,
  TYPES.LOG_READ,
  TYPES.DATA_READ,
]);
const STATUS = [
  "bad frame",
  "unknown type",
  "bad argument",
  "refused",
  "not authorised",
  "pending",
  "busy",
  "not found",
  "invalid",
  "cancelled",
];
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
}
export class DisconnectedError extends Error {
  constructor(message = "Radio disconnected") {
    super(message);
    this.name = "DisconnectedError";
  }
}
export class TimeoutError extends Error {
  constructor(
    message = "Radio reply timed out",
    { executionUnknown = false } = {},
  ) {
    super(message);
    this.name = "TimeoutError";
    this.executionUnknown = executionUnknown;
  }
}
export class RadioError extends Error {
  constructor(status, data = new Uint8Array()) {
    const detail = status === 9 ? new TextDecoder().decode(data) : "";
    super(
      `Radio: ${STATUS[status - 1] ?? `status ${status}`}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "RadioError";
    this.status = status;
    this.data = data;
  }
}
export function bytes(value) {
  if (!(value instanceof Uint8Array))
    throw new TypeError("Expected Uint8Array");
  return value;
}
export function uint(value, max, name = "value") {
  if (!Number.isInteger(value) || value < 0 || value > max)
    throw new RangeError(`Invalid ${name}`);
  return value;
}
export function ascii(value, max = 240) {
  if (
    typeof value !== "string" ||
    /[^\x20-\x7e]/.test(value) ||
    value.length > max
  )
    throw new RangeError(`Expected printable ASCII, at most ${max} bytes`);
  return encoder.encode(value);
}
export function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of parts) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}
export function le16(n) {
  uint(n, 65535);
  return Uint8Array.of(n & 255, n >>> 8);
}
export function le32(n) {
  uint(n, 0xffffffff);
  return Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);
}
export function crc16(data) {
  let crc = 0xffff;
  for (const b of bytes(data)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++)
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 65535;
  }
  return crc;
}
export function cobsEncode(data) {
  bytes(data);
  const out = new Uint8Array(data.length + Math.floor(data.length / 254) + 2);
  let at = 1,
    codeAt = 0,
    code = 1;
  for (const b of data) {
    if (b === 0) {
      out[codeAt] = code;
      codeAt = at++;
      code = 1;
    } else {
      out[at++] = b;
      if (++code === 255) {
        out[codeAt] = code;
        codeAt = at++;
        code = 1;
      }
    }
  }
  out[codeAt] = code;
  return out.slice(0, at);
}
export function cobsDecode(data) {
  bytes(data);
  if (!data.length) throw new ProtocolError("Empty COBS frame");
  const out = new Uint8Array(data.length);
  let at = 0,
    n = 0;
  while (at < data.length) {
    const code = data[at++];
    if (!code || at + code - 1 > data.length)
      throw new ProtocolError("Invalid COBS length");
    for (let i = 1; i < code; i++) {
      if (data[at] === 0) throw new ProtocolError("Zero inside COBS frame");
      out[n++] = data[at++];
    }
    if (code !== 255 && at < data.length) out[n++] = 0;
  }
  return out.slice(0, n);
}
export function encodeFrame(type, seq, payload = new Uint8Array()) {
  uint(type, 255, "type");
  uint(seq, 255, "sequence");
  bytes(payload);
  if (payload.length > 240)
    throw new RangeError("LINK payload exceeds 240 bytes");
  const body = join(Uint8Array.of(type, seq), payload);
  return join(cobsEncode(join(body, le16(crc16(body)))), Uint8Array.of(0));
}
export class FrameDecoder {
  constructor() {
    this.buffer = new Uint8Array(246);
    this.reset();
    this.rejected = 0;
  }
  reset() {
    this.length = 0;
    this.overflow = false;
  }
  push(data) {
    const frames = [];
    for (const b of bytes(data)) {
      if (b !== 0) {
        if (this.length < this.buffer.length) this.buffer[this.length++] = b;
        else this.overflow = true;
        continue;
      }
      if (!this.length && !this.overflow) continue;
      try {
        if (this.overflow) throw new ProtocolError("Oversize frame");
        const raw = cobsDecode(this.buffer.subarray(0, this.length));
        if (raw.length < 4 || raw.length > 244)
          throw new ProtocolError("Invalid frame length");
        const body = raw.subarray(0, raw.length - 2);
        if (crc16(body) !== (raw.at(-2) | (raw.at(-1) << 8)))
          throw new ProtocolError("Bad frame CRC");
        frames.push({ type: raw[0], seq: raw[1], payload: raw.slice(2, -2) });
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        this.rejected++;
      } finally {
        this.reset();
      }
    }
    return frames;
  }
}
export class Reader {
  constructor(data) {
    this.data = bytes(data);
    this.at = 0;
  }
  take(n) {
    if (this.at + n > this.data.length)
      throw new ProtocolError("Truncated radio record");
    const value = this.data.slice(this.at, this.at + n);
    this.at += n;
    return value;
  }
  u8() {
    return this.take(1)[0];
  }
  u16() {
    const b = this.take(2);
    return b[0] | (b[1] << 8);
  }
  u32() {
    const b = this.take(4);
    return new DataView(b.buffer).getUint32(0, true);
  }
  i32() {
    const b = this.take(4);
    return new DataView(b.buffer).getInt32(0, true);
  }
  text() {
    return decoder.decode(this.take(this.u8()));
  }
  get left() {
    return this.data.length - this.at;
  }
}
function buildFields(build) {
  return {
    build,
    flavour: ["receive", "tx", "tx-dry", "tx+dry"][build & 63] ?? "unknown",
    bench: !!(build & 128),
    official: !(build & 64),
    dry: !!(build & 2),
  };
}
export function parseHello(data) {
  const r = new Reader(data),
    protocol = r.u8(),
    access = r.u8(),
    authorised = r.u8();
  if (protocol !== 1 || authorised > 1)
    throw new ProtocolError("Unsupported HELLO");
  const version = r.text(),
    build = r.left ? r.u8() : 0,
    caps = r.left ? r.u8() : 0;
  if (caps & 1) throw new ProtocolError("Unexpected compressed session");
  const result = {
    protocol,
    access,
    authorised: !!authorised,
    version,
    caps,
    ...buildFields(build),
    raw: data,
  };
  if (r.left >= 2) {
    result.layout = r.u8();
    result.storedLayout = r.u8();
  }
  if (r.left >= 4) result.listsGeneration = r.u32();
  return result;
}
export function parseInfo(data) {
  const r = new Reader(data),
    version = r.text();
  const result = {
    version,
    channels: r.u16(),
    zones: r.u16(),
    presets: r.u8(),
    settingsLength: r.u16(),
    region: r.u8(),
    callsign: r.text(),
    raw: data,
  };
  result.settings = result.settingsLength;
  Object.assign(result, buildFields(r.left ? r.u8() : 0));
  if (r.left) {
    const uidBytes = r.take(12);
    let number = 0n;
    for (const b of uidBytes) number = (number << 8n) | BigInt(b);
    number <<= 4n;
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let uid = "";
    for (let i = 0; i < 20; i++) {
      uid = alphabet[Number(number & 31n)] + uid;
      number >>= 5n;
    }
    result.uidBytes = uidBytes;
    result.uid = uid.match(/.{5}/g).join("-");
  }
  if (r.left >= 2) {
    result.layout = r.u8();
    result.storedLayout = r.u8();
  }
  return result;
}
export class Link {
  constructor(
    transport,
    {
      timeoutMs,
      handshakeTimeoutMs,
      wakeDelayMs = 300,
      sleep: wait = sleep,
      now = () => performance.now(),
      onEvent = null,
    } = {},
  ) {
    this.transport = transport;
    this.timeoutMs = timeoutMs ?? (transport.slow ? 12000 : 4000);
    this.handshakeTimeoutMs = handshakeTimeoutMs ?? this.timeoutMs;
    this.wakeDelayMs = wakeDelayMs;
    this.wait = wait;
    this.now = now;
    this.onEvent = onEvent;
    this.seq = 0;
    this.decoder = new FrameDecoder();
    this.sentAt = -Infinity;
    this._tail = Promise.resolve();
    this.session = null;
    this.closed = false;
  }
  _queue(action) {
    const result = this._tail.then(() => {
      if (this.closed) throw new DisconnectedError();
      return action();
    });
    this._tail = result.catch(() => {});
    return result;
  }
  async _request(
    type,
    payload = new Uint8Array(),
    { timeoutMs = this.timeoutMs } = {},
  ) {
    uint(type, 127, "request type");
    bytes(payload);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new RangeError("Invalid timeout");
    this.seq = (this.seq + 1) & 255;
    const seq = this.seq,
      frame = encodeFrame(type, seq, payload);
    if (this.now() - this.sentAt > 5000)
      await this.transport.write(Uint8Array.of(0));
    await this.transport.write(frame);
    this.sentAt = this.now();
    const end = this.now() + timeoutMs;
    while (this.now() < end) {
      const incoming = await this.transport.read({
        timeoutMs: Math.max(1, end - this.now()),
      });
      if (!incoming.length) break;
      let result;
      for (const answer of this.decoder.push(incoming)) {
        if (answer.type === TYPES.Z)
          throw new ProtocolError("Unexpected compressed frame");
        if (answer.type === (type | 128) && answer.seq === seq) {
          if (!answer.payload.length)
            throw new ProtocolError("Reply has no status");
          result = { status: answer.payload[0], data: answer.payload.slice(1) };
        }
        this._event(answer);
      }
      // Deliver audio after the reply too when a serial read contains both.
      if (result) return result;
    }
    this.decoder.reset();
    this.sentAt = -Infinity;
    throw new TimeoutError(
      `No answer to 0x${type.toString(16)}; ${READ_ONLY.has(type) ? "read failed" : "execution outcome unknown; not retried"}`,
      { executionUnknown: !READ_ONLY.has(type) },
    );
  }
  async _ok(type, payload, options) {
    const result = await this._request(type, payload, options);
    if (result.status !== 0) throw new RadioError(result.status, result.data);
    return result.data;
  }
  request(type, payload = new Uint8Array(), options = {}) {
    payload = bytes(payload).slice();
    return this._queue(() => this._request(type, payload, options));
  }
  ok(type, payload = new Uint8Array(), options = {}) {
    payload = bytes(payload).slice();
    return this._queue(() => this._ok(type, payload, options));
  }
  async _probe(type, payload = new Uint8Array()) {
    // Only HELLO/INFO use this read-only resync. In particular AUTH and CMD never do.
    try {
      return await this._request(type, payload, {
        timeoutMs: this.handshakeTimeoutMs,
      });
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      this.decoder.reset();
      await this.transport.write(Uint8Array.of(0));
      return this._request(type, payload, {
        timeoutMs: this.handshakeTimeoutMs,
      });
    }
  }
  async _hello({ name = "rt950-web", pin } = {}) {
    const nameBytes = ascii(name, 64);
    if (pin !== undefined && !/^\d{4,6}$/.test(pin))
      return Promise.reject(new RangeError("PIN must contain 4–6 digits"));
    this.session = null;
    this.decoder.reset();
    await this.transport.write(Uint8Array.of(3));
    await this.wait(this.wakeDelayMs);
    await this.transport.discardInput?.();
    await this.transport.write(Uint8Array.of(0));
    this.sentAt = this.now();
    const reply = await this._probe(
      TYPES.HELLO,
      join(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0), nameBytes),
    );
    if (reply.status) throw new RadioError(reply.status, reply.data);
    const hello = parseHello(reply.data);
    // A previous compressed session releases Zip on a later UI poll. Its first
    // request may be lost even when this HELLO disables compression. Probe INFO
    // to completion before sending AUTH or a mutating command.
    const barrier = await this._probe(TYPES.INFO);
    if (barrier.status && !(barrier.status === 5 && !hello.authorised))
      throw new RadioError(barrier.status, barrier.data);
    if (!hello.authorised) {
      if (!pin) throw new RadioError(5);
      await this._ok(TYPES.AUTH, ascii(pin));
      hello.authorised = true;
    }
    this.session = hello;
    return hello;
  }
  hello(options) {
    return this._queue(() => this._hello(options));
  }
  readInfo() {
    return this._queue(async () => parseInfo(await this._ok(TYPES.INFO)));
  }
  async _text(
    type,
    payload,
    {
      maxBytes = 32768,
      maxChunks = 512,
      timeoutMs = this.transport.slow ? 120000 : 60000,
    } = {},
  ) {
    const end = this.now() + timeoutMs,
      parts = [];
    let size = 0;
    for (let i = 0; i < maxChunks; i++) {
      const remaining = end - this.now();
      if (remaining <= 0)
        throw new TimeoutError("Text operation deadline exceeded", {
          executionUnknown: type !== TYPES.UI,
        });
      const part = await this._ok(type, payload, {
        timeoutMs: Math.min(this.timeoutMs, remaining),
      });
      if (!part.length || part[0] > 1)
        throw new ProtocolError("Invalid text continuation");
      size += part.length - 1;
      if (size > maxBytes)
        throw new ProtocolError("Text reply exceeds size limit");
      parts.push(part.slice(1));
      if (part[0] === 0) return decoder.decode(join(...parts));
      if (part.length === 1) await this.wait(50);
      type = TYPES.MORE;
      payload = new Uint8Array();
    }
    throw new ProtocolError("Too many text reply chunks");
  }
  command(text, options) {
    const payload = ascii(text);
    return this._queue(() => this._text(TYPES.CMD, payload, options));
  }
  uiText(what = 0, options) {
    uint(what, 4, "UI selector");
    return this._queue(() =>
      this._text(TYPES.UI, Uint8Array.of(what), options),
    );
  }
  read(what, index = 0) {
    uint(what, 11, "record kind");
    uint(index, 65535, "index");
    if (!what) throw new RangeError("Invalid record kind");
    return this._queue(async () => {
      if (WHOLE.has(what)) {
        const r = new Reader(
          await this._ok(
            TYPES.READ_MANY,
            join(Uint8Array.of(what), le16(index), le16(1)),
          ),
        );
        r.u16();
        if (!r.left) throw new RadioError(8);
        const found = r.u16(),
          record = r.take(r.u8());
        if (found !== index || r.left)
          throw new ProtocolError("Unexpected whole-record reply");
        return record;
      }
      let total = null,
        at = 0;
      const parts = [];
      do {
        const r = new Reader(
          await this._ok(
            TYPES.READ,
            join(
              Uint8Array.of(what),
              le16(index),
              le16(at),
              Uint8Array.of(200),
            ),
          ),
        );
        const foundTotal = r.u16();
        if (total !== null && foundTotal !== total)
          throw new ProtocolError("Record changed size during read");
        total = foundTotal;
        const part = r.take(r.left);
        if ((!part.length && at < total) || at + part.length > total)
          throw new ProtocolError("Invalid record progress");
        parts.push(part);
        at += part.length;
      } while (at < total);
      return join(...parts);
    });
  }
  write(what, index, record) {
    uint(what, 11, "record kind");
    uint(index, 65535, "index");
    bytes(record);
    uint(record.length, 65535, "record size");
    if (!what) throw new RangeError("Invalid record kind");
    record = record.slice();
    return this._queue(async () => {
      if (WHOLE.has(what)) {
        if (record.length > 236)
          throw new RangeError("Whole record exceeds LINK payload");
        const result = await this._ok(
          TYPES.WRITE_MANY,
          join(
            Uint8Array.of(what),
            le16(index),
            Uint8Array.of(record.length),
            record,
          ),
        );
        if (result.length !== 1 || result[0] !== 1)
          throw new ProtocolError("Record write count mismatch");
        return;
      }
      for (let at = 0; at < record.length || at === 0; at += 200) {
        try {
          await this._ok(
            TYPES.WRITE,
            join(
              Uint8Array.of(what),
              le16(index),
              le16(at),
              le16(record.length),
              record.slice(at, at + 200),
            ),
          );
        } catch (error) {
          error.confirmedBytes = at;
          throw error;
        }
      }
    });
  }
  _event(frame) {
    if ([TYPES.EVENT, TYPES.AUDIO_DATA, TYPES.AUDIO_RAW].includes(frame.type)) {
      try { this.onEvent?.(frame); } catch { /* Views cannot disrupt the wire. */ }
    }
  }
  // A framed stream owns the same queue as ordinary commands and flashing.
  // The scoped methods bypass that outer queue but forbid concurrent readers.
  streamSession(action, { onEvent } = {}) {
    return this._queue(async () => {
      const previous = this.onEvent;
      let active = true, busy = false;
      const run = async (operation) => {
        if (!active) throw new DisconnectedError("Stream session has ended");
        if (busy) throw new ProtocolError("Stream session already has a reader");
        busy = true;
        try { return await operation(); } finally { busy = false; }
      };
      this.onEvent = (frame) => {
        try { previous?.(frame); } finally { onEvent?.(frame); }
      };
      try {
        return await action(Object.freeze({
          ok: (type, payload, options) => run(() => this._ok(type, payload, options)),
          hello: (options) => run(() => this._hello(options)),
          poll: ({ timeoutMs = 100 } = {}) => run(async () => {
            const data = await this.transport.read({ timeoutMs });
            for (const frame of this.decoder.push(data)) {
              if (frame.type === TYPES.Z) throw new ProtocolError("Unexpected compressed frame");
              this._event(frame);
            }
          }),
        }));
      } finally {
        active = false;
        this.onEvent = previous;
        this.decoder.reset();
      }
    });
  }
  exclusive(action) {
    return this._queue(async () => {
      try {
        return await action(this.transport);
      } finally {
        this.decoder.reset();
        this.session = null;
        this.sentAt = -Infinity;
      }
    });
  }
  async close() {
    this.closed = true;
    this.session = null;
    await this.transport.close();
  }
}
