import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSurvey,
  parseFrequencies,
  ObservationCapture,
} from "../js/observations.mjs";
const h = {
  schema: "rt950.survey.v1",
  run: 1,
  running: 1,
  elapsed_ms: 1000,
  timebase: "uptime_ms",
  channels: 1,
  dwell_ms: 1000,
  settle_ms: 150,
  threshold_dbm: -100,
  mode: 1,
  clock_gaps: 0,
};
const r = {
  channel: 0,
  freq_hz: 145500000,
  observed_ms: 800,
  busy_ms: 400,
  samples: 16,
  peak_dbm: -95,
  last_ms: 950,
  gaps: 0,
  gap_ms: 0,
  visits: 1,
};
const reply = (header = h, row = r) =>
  JSON.stringify(header) + "\n" + JSON.stringify(row) + "\n";
test("survey denominators are per-row exposure, cumulative snapshots never sum", () => {
  const c = new ObservationCapture({ id: "synthetic" });
  c.accept(reply());
  c.accept(
    reply(
      { ...h, elapsed_ms: 1500 },
      { ...r, observed_ms: 1200, busy_ms: 600 },
    ),
  );
  assert.equal(c.latest.get(0).row.observed_ms, 1200);
  assert.match(c.csv(), /"50.000"/);
  assert.equal(c.records.filter((x) => x.kind === "snapshot").length, 2);
});
test("missing channels remain gaps, resets start a distinct epoch", () => {
  const c = new ObservationCapture({ id: "synthetic" });
  c.accept(reply());
  const a = c.accept(reply({ ...h, channels: 2 }));
  assert.equal(a.issues.length, 1);
  assert.equal(c.latest.size, 1);
  const epoch = c.epoch;
  c.accept(reply({ ...h, run: 2, elapsed_ms: 100 }));
  assert.equal(c.epoch, epoch + 1);
});
test("multiple headers and impossible counters rejected; unobserved is not zero strength", () => {
  assert.throws(() => parseSurvey(reply() + JSON.stringify(h)), /Multiple/);
  assert.equal(parseSurvey(reply(h, { ...r, busy_ms: 900 })).rows.length, 0);
  const empty = {
    ...r,
    samples: 0,
    observed_ms: 0,
    busy_ms: 0,
    peak_dbm: null,
  };
  assert.equal(parseSurvey(reply(h, empty)).rows[0].peak_dbm, null);
  assert.equal(parseSurvey(reply(h, { ...empty, peak_dbm: 0 })).rows.length, 0);
});
test("counter wrap/decrease and bounded history loss are explicit", () => {
  const c = new ObservationCapture({ id: "synthetic", maxRecords: 10 });
  c.accept(reply());
  c.accept(reply(h, { ...r, samples: 1, observed_ms: 50, busy_ms: 0 }));
  assert.equal(c.epoch, 1);
  for (let i = 0; i < 20; i++) c.accept(reply({ ...h, elapsed_ms: 2000 + i }));
  assert.equal(c.records.length, 10);
  assert.match(c.jsonl(), /browser_history_evicted/);
});
test("frequency parser rejects injection, duplicate channels and excess precision", () => {
  assert.deepEqual(
    parseFrequencies("145.50000, 145.5125"),
    [145500000, 145512500],
  );
  for (const s of [
    "145.5\nreboot",
    "145.5 145.500",
    "145.123456",
    "-1",
    "Infinity",
    "",
  ])
    assert.throws(() => parseFrequencies(s));
});
test("new device and demo-to-radio boundaries never merge monotonically growing counters", () => {
  const c = new ObservationCapture({ id: "synthetic" });
  c.connection("demo");
  c.accept(reply());
  const epoch = c.epoch;
  assert.equal(c.records.at(-1).synthetic, true);
  assert.match(c.csv(), /"demo","true"/);
  c.connection("serial");
  assert.equal(c.epoch, epoch + 1);
  assert.equal(c.latest.size, 0);
  assert.equal(c.previous, null);
  c.accept(
    reply(
      { ...h, elapsed_ms: 9000 },
      { ...r, observed_ms: 8000, samples: 160 },
    ),
  );
  assert.equal(c.records.at(-1).synthetic, false);
  assert.match(c.csv(), /"serial","false"/);
  c.connection("serial");
  assert.equal(c.latest.size, 0);
  assert.equal(c.epoch, epoch + 2);
});
