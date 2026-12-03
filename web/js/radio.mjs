import {
  Link,
  TYPES,
  Reader,
  ProtocolError,
  ascii,
  uint,
  join,
  le32,
} from "./protocol.mjs";
export { Link } from "./protocol.mjs";

// Only ordinary keypad actions. Side keys and remote PTT are deliberately absent.
export const KEYS = Object.freeze({
  MENU: 6,
  OK: 6,
  BACK: 9,
  EXIT: 9,
  UP: 7,
  DOWN: 8,
  LEFT: 4,
  RIGHT: 5,
  SLOT: 3,
  ABC: 3,
  VM: 2,
  "V/M": 2,
  0: 17,
  1: 10,
  2: 11,
  3: 12,
  4: 14,
  5: 15,
  6: 16,
  7: 18,
  8: 19,
  9: 20,
  STAR: 13,
  "*": 13,
  HASH: 21,
  "#": 21,
});

function scalar(text) {
  return /^-?\d+$/.test(text) && Number.isSafeInteger(Number(text))
    ? Number(text)
    : text;
}
export function parseUiLine(line) {
  const tokens = [];
  let token = "",
    quoted = false,
    started = false,
    eqAt = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted && c === "\\" && ['"', "\\"].includes(line[i + 1])) {
      token += line[++i];
      started = true;
    } else if (c === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(c) && !quoted) {
      if (started) tokens.push({ token, eqAt });
      token = "";
      started = false;
      eqAt = -1;
    } else {
      if (c === "=" && !quoted && eqAt < 0) eqAt = token.length;
      token += c;
      started = true;
    }
  }
  if (quoted) throw new ProtocolError("Unterminated UI string");
  if (started) tokens.push({ token, eqAt });
  const kind = tokens.shift()?.token ?? "",
    pos = [],
    kv = Object.create(null);
  for (const { token, eqAt } of tokens) {
    if (eqAt > 0) kv[token.slice(0, eqAt)] = scalar(token.slice(eqAt + 1));
    else pos.push(token);
  }
  return { kind, pos, kv };
}
export function parseUi(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const result = {
    text,
    lines,
    cards: [],
    rows: [],
    qmenu: [],
    hints: [],
    pvrows: [],
    toast: null,
    popup: null,
    sel: null,
  };
  for (const line of lines) {
    const { kind, pos, kv } = parseUiLine(line);
    if (kind === "screen") result.screen = { id: pos[0], name: pos[1], ...kv };
    else if (kind === "card") result.cards.push({ slot: pos[0], ...kv });
    else if (kind === "row") {
      const num = /^\d+$/.test(pos[0] ?? "") ? Number(pos.shift()) : null;
      const [name = "", value = "", ...flags] = pos;
      const row = {
        ...kv,
        num,
        name,
        value,
        sel: flags.includes("sel"),
        dot: flags.includes("dot"),
        grey: flags.includes("grey"),
      };
      result.rows.push(row);
      if (row.sel) result.sel = row;
    } else if (kind === "toast" || kind === "popup")
      result[kind] = { head: pos[0], body: pos[1], ...kv };
    else if (kind === "qmenu") result.qmenu.push(pos);
    else if (kind === "sel") result.sel = { args: pos, ...kv };
    else if (kind === "bcast") {
      (result.bcast ??= {})[pos[0]] = { rds: pos[1], ...kv };
    } else if (kind === "pvrow")
      result.pvrows.push({ name: pos[0], place: pos[1], freq: pos[2], ...kv });
    else if (kind === "hints") {
      for (let i = 0; i < pos.length; i += 2)
        result.hints.push([pos[i], pos[i + 1]]);
    } else if (
      kind &&
      !["__proto__", "prototype", "constructor"].includes(kind)
    )
      result[kind] = pos.length ? { args: pos, ...kv } : { ...kv };
  }
  return result;
}
export function parseStatus(text) {
  const line = text.trim();
  if (!line.startsWith("st ") || /[\r\n]/.test(line))
    throw new ProtocolError("Invalid compact status");
  const { kv } = parseUiLine(line),
    slots = {};
  for (const name of ["A", "B", "C"]) {
    if (kv[name] === undefined) continue;
    const raw = String(kv[name]),
      slash = raw.lastIndexOf("/"),
      meter = Number(raw.slice(slash + 1));
    if (slash < 0 || !Number.isInteger(meter))
      throw new ProtocolError("Invalid slot status");
    const state = raw.slice(0, slash);
    slots[name] = {
      state: state === "-" ? "idle" : state.replaceAll("_", " "),
      meter,
    };
  }
  const result = {
    text,
    screen: kv.scr,
    active: kv.act,
    keyed: kv.keyed === "-" ? null : kv.keyed,
    remote: kv.remote === 1,
    mode: kv.mode,
    slots,
    xb: null,
    raw: kv,
  };
  if (kv.xb !== undefined) {
    const [on, state, passes] = String(kv.xb).split(",").map(Number);
    if (on === 1) result.xb = { state, passes };
  }
  return result;
}
function boundedNumber(object, key, low, high) {
  const n = object[key];
  if (!Number.isInteger(n) || n < low || n > high)
    throw new ProtocolError(`Invalid survey ${key}`);
  return n;
}
export function parseSurvey(text) {
  let objects;
  try {
    objects = text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    throw new ProtocolError("Malformed or truncated survey JSONL");
  }
  const [header, ...rows] = objects;
  if (
    !header ||
    header.schema !== "rt950.survey.v1" ||
    header.timebase !== "uptime_ms"
  )
    throw new ProtocolError("Unsupported survey schema");
  for (const key of ["run", "elapsed_ms", "clock_gaps"])
    boundedNumber(header, key, 0, 0xffffffff);
  boundedNumber(header, "running", 0, 1);
  boundedNumber(header, "channels", 0, 16);
  boundedNumber(header, "dwell_ms", 0, 86400000);
  boundedNumber(header, "settle_ms", 0, 86400000);
  boundedNumber(header, "threshold_dbm", -32768, 32767);
  boundedNumber(header, "mode", 0, 255);
  if (rows.length !== header.channels)
    throw new ProtocolError("Missing or excess survey rows");
  const seen = new Set();
  const channels = rows
    .map((row) => {
      if (!row || typeof row !== "object")
        throw new ProtocolError("Invalid survey row");
      const channel = boundedNumber(row, "channel", 0, header.channels - 1);
      if (seen.has(channel)) throw new ProtocolError("Duplicate survey row");
      seen.add(channel);
      boundedNumber(row, "freq_hz", 1, 0xffffffff * 10);
      if (row.freq_hz % 10)
        throw new ProtocolError("Survey frequency is not in 10 Hz units");
      for (const key of [
        "observed_ms",
        "busy_ms",
        "samples",
        "last_ms",
        "gaps",
        "gap_ms",
        "visits",
      ])
        boundedNumber(row, key, 0, 0xffffffff);
      if (row.busy_ms > row.observed_ms)
        throw new ProtocolError("Busy time exceeds observed time");
      if (row.peak_dbm !== null) boundedNumber(row, "peak_dbm", -32768, 32767);
      return {
        ...row,
        occupancy: row.observed_ms ? row.busy_ms / row.observed_ms : null,
      };
    })
    .sort((a, b) => a.channel - b.channel);
  // Rows are a bounded readback, not one atomic acquisition timestamp. No host
  // wall-clock or unseen dwell time is inserted into the occupancy denominator.
  return { header, channels, rows: channels, atomic: false, text };
}
export function frequency10(hz) {
  if (!Number.isSafeInteger(hz) || hz <= 0 || hz % 10 || hz / 10 > 0xffffffff)
    throw new RangeError("Frequency must be positive whole 10 Hz units");
  return hz / 10;
}
function pathText(path) {
  const text = Array.isArray(path) ? path.join(" ") : String(path);
  if (!/^\d(?:\s+\d){0,7}$/.test(text))
    throw new RangeError(
      "Setting path must be menu digits separated by spaces",
    );
  return text;
}
function settingValue(value) {
  const text = String(value);
  ascii(text, 200);
  // The terminal tokenizer supports quoted strings with escaped quote/backslash.
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
const LOG_SOURCES = [
  "APRS",
  "Pager",
  "SAME",
  "DSC",
  "AIS",
  "DTMF",
  "Selcall",
  "GPS",
];
export function parseLog(data) {
  const r = new Reader(data),
    next = r.u32(),
    total = r.u16(),
    count = r.u8(),
    records = [];
  for (let i = 0; i < count; i++) {
    const seq = r.u32(),
      ago_s = r.u32(),
      source = r.u8(),
      slot = r.u8(),
      flags = r.u8();
    const freq = r.u32(),
      id = r.u32(),
      x = r.u16(),
      y = r.u16();
    const pos = flags & 2 ? [r.i32() / 1e7, r.i32() / 1e7] : null;
    records.push({
      seq,
      ago_s,
      src: LOG_SOURCES[source] ?? source,
      source,
      slot,
      unread: !!(flags & 1),
      freq,
      frequencyHz: freq * 10,
      id,
      x,
      y,
      pos,
      name: r.text(),
      text: r.text(),
    });
  }
  if (r.left) throw new ProtocolError("Trailing event log bytes");
  return { next, total, records };
}
export class Radio {
  constructor(transport, options) {
    this.transport = transport;
    this.link = new Link(transport, options);
    this.info = null;
    this.hello = null;
  }
  async connect(options) {
    this.hello = await this.link.hello(options);
    this.info = await this.link.readInfo();
    return this.info;
  }
  async status() {
    return parseStatus(await this.link.uiText(2));
  }
  async ui() {
    return parseUi(await this.link.uiText());
  }
  command(text, options) {
    return this.link.command(text, options);
  }
  cmd(text, options) {
    return this.command(text, options);
  }
  async press(key, { long = false } = {}) {
    if (typeof key !== "string" || !Object.hasOwn(KEYS, key.toUpperCase()))
      throw new RangeError("Unsupported keypad key");
    return this.link._queue(async () => {
      await this.link._ok(
        TYPES.KEY,
        Uint8Array.of(KEYS[key.toUpperCase()], long ? 3 : 2),
      );
      if (long) await this.link.wait(800);
    });
  }
  knob(steps) {
    if (!Number.isInteger(steps) || Math.abs(steps) > 100)
      return Promise.reject(
        new RangeError("Knob steps must be an integer between -100 and 100"),
      );
    return this.link._queue(async () => {
      while (steps) {
        const n = Math.max(-20, Math.min(20, steps));
        await this.link._ok(TYPES.KEY, Uint8Array.of(0x81, n & 255));
        steps -= n;
      }
    });
  }
  tune({ slot = "A", frequencyHz, mode, active = false }) {
    const s = ["A", "B", "C"].indexOf(String(slot).toUpperCase());
    if (s < 0) throw new RangeError("Slot must be A, B or C");
    let mask = active ? 64 : 0,
      values = new Uint8Array();
    if (frequencyHz !== undefined) {
      mask |= 33;
      values = le32(frequency10(frequencyHz));
    }
    if (mode !== undefined) {
      const m = ["FM", "NFM", "AM"].indexOf(String(mode).toUpperCase());
      if (m < 0) throw new RangeError("SLOT protocol supports FM, NFM or AM");
      mask |= 2;
      values = join(values, Uint8Array.of(m));
    }
    if (!mask) throw new RangeError("No tuning change supplied");
    return this.link.ok(TYPES.SLOT, join(Uint8Array.of(s, mask), values));
  }
  get(path) {
    return this.command(path === undefined ? "get" : `get ${pathText(path)}`);
  }
  set(path, value) {
    return this.command(`set ${pathText(path)} ${settingValue(value)}`);
  }
  async survey() {
    return parseSurvey(await this.command("survey"));
  }
  async startSurvey({ frequenciesHz, dwellMs = 1000, thresholdDbm = -100 }) {
    if (
      !Array.isArray(frequenciesHz) ||
      frequenciesHz.length < 1 ||
      frequenciesHz.length > 16
    )
      throw new RangeError("Survey requires 1–16 frequencies");
    if (!Number.isInteger(dwellMs) || dwellMs < 250 || dwellMs > 60000)
      throw new RangeError("Dwell must be 250–60000 ms");
    if (
      !Number.isInteger(thresholdDbm) ||
      thresholdDbm < -160 ||
      thresholdDbm > 0
    )
      throw new RangeError("Threshold must be -160–0 dBm");
    const frequencies = frequenciesHz.map((hz) =>
      (frequency10(hz) / 100000).toFixed(5),
    );
    if (new Set(frequencies).size !== frequencies.length)
      throw new RangeError("Survey frequencies must be distinct");
    return parseSurvey(
      await this.command(
        `survey start ${dwellMs} ${thresholdDbm} ${frequencies.join(" ")}`,
      ),
    );
  }
  async stopSurvey() {
    return parseSurvey(await this.command("survey stop"));
  }
  log({ limit = 20, before = 0xffffffff } = {}) {
    uint(limit, 100, "log limit");
    uint(before, 0xffffffff, "log cursor");
    if (!limit) throw new RangeError("Log limit must be positive");
    return this.link._queue(async () => {
      const records = [];
      let total = 0;
      for (let page = 0; page < limit; page++) {
        const result = parseLog(
          await this.link._ok(
            TYPES.LOG_READ,
            join(le32(before), Uint8Array.of(limit - records.length)),
          ),
        );
        total = result.total;
        if (result.records.length > limit - records.length)
          throw new ProtocolError("Excess log records");
        for (const record of result.records) {
          if (record.seq >= before)
            throw new ProtocolError("Event log cursor did not advance");
          before = record.seq;
          records.push(record);
        }
        if (!result.records.length || records.length >= limit || !before)
          return { records, total, next: before };
      }
      throw new ProtocolError("Too many event log pages");
    });
  }
  async close() {
    this.info = null;
    this.hello = null;
    await this.link.close();
  }
}
