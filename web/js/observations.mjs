const COUNTERS = [
  "observed_ms",
  "busy_ms",
  "samples",
  "gaps",
  "gap_ms",
  "visits",
];
const u32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const HEADER = [
  "schema",
  "run",
  "running",
  "elapsed_ms",
  "timebase",
  "channels",
  "dwell_ms",
  "settle_ms",
  "threshold_dbm",
  "mode",
  "clock_gaps",
];
const ROW = [
  "channel",
  "freq_hz",
  "observed_ms",
  "busy_ms",
  "samples",
  "peak_dbm",
  "last_ms",
  "gaps",
  "gap_ms",
  "visits",
];
const exactKeys = (obj, keys) =>
  obj &&
  typeof obj === "object" &&
  Object.keys(obj).length === keys.length &&
  keys.every((k) => Object.hasOwn(obj, k));

export function parseSurvey(text) {
  if (typeof text !== "string" || text.length > 65536)
    throw new Error("Invalid survey reply size.");
  const lines = text.split(/\r?\n/).filter((x) => x.trim());
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    throw new Error("The radio did not return a survey record.");
  }
  if (
    !exactKeys(header, HEADER) ||
    header.schema !== "rt950.survey.v1" ||
    header.timebase !== "uptime_ms" ||
    !["run", "elapsed_ms", "dwell_ms", "settle_ms", "clock_gaps"].every((k) =>
      u32(header[k]),
    ) ||
    ![0, 1].includes(header.running) ||
    !Number.isInteger(header.channels) ||
    header.channels < 0 ||
    header.channels > 16 ||
    !Number.isInteger(header.threshold_dbm) ||
    header.threshold_dbm < -160 ||
    header.threshold_dbm > 20 ||
    ![0, 1, 2, 7].includes(header.mode)
  )
    throw new Error("Unsupported survey header.");
  const rows = new Map(),
    issues = [];
  for (const line of lines.slice(1)) {
    try {
      const r = JSON.parse(line);
      if (r && Object.hasOwn(r, "schema"))
        throw new Error("Multiple survey headers.");
      if (
        !exactKeys(r, ROW) ||
        !Number.isInteger(r.channel) ||
        r.channel < 0 ||
        r.channel >= header.channels ||
        !u32(r.freq_hz) ||
        r.freq_hz < 10 ||
        r.freq_hz % 10 ||
        ![...COUNTERS, "last_ms"].every((k) => u32(r[k])) ||
        r.busy_ms > r.observed_ms ||
        rows.has(r.channel) ||
        (r.samples === 0
          ? r.peak_dbm !== null || r.observed_ms !== 0
          : !Number.isInteger(r.peak_dbm) ||
            r.peak_dbm < -160 ||
            r.peak_dbm > 20)
      ) {
        throw new Error("Invalid or duplicate channel record.");
      }
      rows.set(r.channel, r);
    } catch (error) {
      if (error.message === "Multiple survey headers.") throw error;
      issues.push(error.message);
    }
  }
  for (let i = 0; i < header.channels; i++)
    if (!rows.has(i)) issues.push(`Missing channel ${i + 1}.`);
  return {
    header,
    rows: [...rows.values()].sort((a, b) => a.channel - b.channel),
    issues,
  };
}

export function parseFrequencies(text) {
  const tokens = text
    .trim()
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (!tokens.length || tokens.length > 16)
    throw new Error("Enter between 1 and 16 frequencies.");
  const values = tokens.map((token) => {
    if (!/^\d{1,4}(\.\d{1,5})?$/.test(token))
      throw new Error("Use MHz with up to five decimal places.");
    const units = Math.round(Number(token) * 100000);
    if (units < 1 || units > 429496729)
      throw new Error("Frequency is outside the supported numeric range.");
    return units * 10;
  });
  if (new Set(values).size !== values.length)
    throw new Error("Each survey frequency must be different.");
  return values;
}

export class ObservationCapture {
  constructor({
    id = globalThis.crypto.randomUUID(),
    maxRecords = 2000,
    now = () => new Date().toISOString(),
  } = {}) {
    this.id = id;
    this.epoch = 0;
    this.records = [];
    this.latest = new Map();
    this.previous = null;
    this.maxRecords = Math.max(10, maxRecords);
    this.now = now;
    this.evicted = 0;
    this.gaps = 0;
    this.source = "unconnected";
    this.emit("session", {
      source: "browser",
      non_atomic_snapshots: true,
      radio_schema: "rt950.survey.v1",
    });
  }
  emit(kind, fields = {}, received = this.now()) {
    const record = {
      schema: "rt950.survey.capture.v1",
      kind,
      session_uuid: this.id,
      received_utc: received,
      ...fields,
    };
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(1, 1);
      this.evicted++;
    }
    return record;
  }
  gap(reason, fields = {}, received = this.now()) {
    this.gaps++;
    return this.emit("gap", { reason, epoch: this.epoch, ...fields }, received);
  }
  connection(source) {
    if (!["serial", "ble", "demo"].includes(source))
      throw new Error("Invalid capture source.");
    this.gap("connection_changed", {
      previous_source: this.source,
      source,
      synthetic: source === "demo",
    });
    this.epoch++;
    this.source = source;
    this.previous = null;
    this.latest.clear();
  }
  accept(text) {
    const received = this.now();
    let parsed;
    try {
      parsed = parseSurvey(text);
    } catch (error) {
      this.gap("invalid_reply", { issues: [error.message] }, received);
      throw error;
    }
    const { header, rows, issues } = parsed;
    const old = this.previous;
    let reset;
    if (old) {
      if (header.run !== old.run) reset = "run_changed";
      else if (header.elapsed_ms < old.elapsed_ms)
        reset = "elapsed_counter_reset";
      else if (header.clock_gaps < old.clock_gaps)
        reset = "clock_counter_reset";
      else if (
        ["channels", "dwell_ms", "settle_ms", "threshold_dbm", "mode"].some(
          (k) => header[k] !== old[k],
        )
      )
        reset = "configuration_changed";
      else if (
        rows.some((r) => {
          const prior = this.latest.get(r.channel)?.row;
          return (
            prior &&
            (prior.freq_hz !== r.freq_hz ||
              COUNTERS.some((k) => r[k] < prior[k]))
          );
        })
      )
        reset = "channel_counter_reset";
      if (reset) {
        this.gap(
          reset,
          { previous_run: old.run, radio_run: header.run },
          received,
        );
        this.epoch++;
        this.latest.clear();
      } else if (header.clock_gaps !== old.clock_gaps)
        this.gap(
          "radio_clock_discontinuity",
          { count: header.clock_gaps },
          received,
        );
    }
    if (issues.length) this.gap("incomplete_reply", { issues }, received);
    this.previous = header;
    const record = this.emit(
      "snapshot",
      {
        epoch: this.epoch,
        source: this.source,
        synthetic: this.source === "demo",
        complete: !issues.length,
        header,
        rows,
      },
      received,
    );
    for (const row of rows)
      this.latest.set(row.channel, {
        row,
        header,
        received,
        complete: !issues.length,
      });
    return { ...parsed, record, reset };
  }
  jsonl() {
    const records = this.records.slice();
    if (this.evicted)
      records.splice(1, 0, {
        schema: "rt950.survey.capture.v1",
        kind: "gap",
        session_uuid: this.id,
        received_utc: this.now(),
        reason: "browser_history_evicted",
        count: this.evicted,
      });
    return records.map((x) => JSON.stringify(x)).join("\n") + "\n";
  }
  csv() {
    const fields = [
      "session_uuid",
      "epoch",
      "source",
      "synthetic",
      "radio_run",
      "channel",
      "freq_hz",
      "observed_ms",
      "busy_ms",
      "occupancy_percent",
      "samples",
      "peak_dbm",
      "last_ms",
      "gaps",
      "gap_ms",
      "visits",
      "received_utc",
      "header_elapsed_ms",
      "timebase",
      "snapshot_complete",
    ];
    const safe = (value) => {
      let s = String(value ?? "");
      if (/^[=+@-]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
      return '"' + s.replaceAll('"', '""') + '"';
    };
    const lines = [fields.join(",")];
    for (const { row, header, received, complete } of this.latest.values()) {
      const r = {
        session_uuid: this.id,
        epoch: this.epoch,
        source: this.source,
        synthetic: this.source === "demo",
        radio_run: header.run,
        ...row,
        occupancy_percent: row.observed_ms
          ? ((100 * row.busy_ms) / row.observed_ms).toFixed(3)
          : "",
        received_utc: received,
        header_elapsed_ms: header.elapsed_ms,
        timebase: header.timebase,
        snapshot_complete: complete,
      };
      lines.push(fields.map((k) => safe(r[k])).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }
}
