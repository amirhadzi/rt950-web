import test from "node:test";
import assert from "node:assert/strict";
import {
  Radio,
  parseUi,
  parseUiLine,
  parseStatus,
  parseSurvey,
  parseLog,
  frequency10,
} from "../js/radio.mjs";
import {
  TYPES as T,
  ProtocolError,
  join,
  le16,
  le32,
} from "../js/protocol.mjs";

const enc = new TextEncoder(),
  string = (s) => join(Uint8Array.of(s.length), enc.encode(s));
function survey(channels = 2) {
  return [
    {
      schema: "rt950.survey.v1",
      run: 1,
      running: 1,
      elapsed_ms: 4000,
      timebase: "uptime_ms",
      channels,
      dwell_ms: 1000,
      settle_ms: 150,
      threshold_dbm: -100,
      mode: 1,
      clock_gaps: 0,
    },
    ...Array.from({ length: channels }, (_, channel) => ({
      channel,
      freq_hz: 153000000 + 25000 * channel,
      observed_ms: channel ? 0 : 800,
      busy_ms: channel ? 0 : 200,
      samples: channel ? 0 : 17,
      peak_dbm: channel ? null : -98,
      last_ms: 2000,
      gaps: 0,
      gap_ms: 0,
      visits: 1,
    })),
  ];
}
const jsonl = (objects) =>
  objects.map((v) => JSON.stringify(v)).join("\n") + "\n";
function mockRadio() {
  const radio = new Radio({ slow: false });
  const requests = [],
    commands = [];
  radio.link.ok = async (type, payload) => {
    requests.push({ type, payload });
    return new Uint8Array();
  };
  radio.link._ok = radio.link.ok;
  radio.link.wait = async () => {};
  radio.command = async (text) => {
    commands.push(text);
    return jsonl(survey());
  };
  return { radio, requests, commands };
}

test("UI parses quoted values, escaped strings, row selection and diagnostic counters", () => {
  const ui = parseUi(
    'screen RxQuality "RX quality"\nrow 1 "Last peak" "1234" sel\nrow "ADC route" "Paused / off" grey\ncard A state="off" freq=15332500\nflexstage primary=3 fallback=2 phases=5\nhints "3" "Next" "BACK" "Exit"\ntoast "A\\"B" "C\\\\D"\n',
  );
  assert.equal(ui.screen.name, "RX quality");
  assert.equal(ui.sel.name, "Last peak");
  assert.equal(ui.rows[1].grey, true);
  assert.equal(ui.cards[0].state, "off");
  assert.equal(ui.flexstage.phases, 5);
  assert.deepEqual(ui.hints, [
    ["3", "Next"],
    ["BACK", "Exit"],
  ]);
  assert.equal(ui.toast.head, 'A"B');
  assert.equal(ui.toast.body, "C\\D");
  assert.equal(parseUi('row "Name=label" "v=1"').rows[0].name, "Name=label");
  assert.throws(() => parseUiLine('row "unfinished'), ProtocolError);
  parseUi("__proto__ malicious=1");
  assert.equal({}.malicious, undefined);
});

test("compact status preserves off versus Off and reports keyed state separately", () => {
  const state = parseStatus(
    "st scr=Home act=C keyed=- remote=0 mode=off A=off/0 B=Off/0 C=RX_muted/31 xb=1,2,4\n",
  );
  assert.equal(state.slots.A.state, "off");
  assert.equal(state.slots.B.state, "Off");
  assert.equal(state.slots.C.state, "RX muted");
  assert.equal(state.keyed, null);
  assert.deepEqual(state.xb, { state: 2, passes: 4 });
  assert.throws(() => parseStatus("oops"), ProtocolError);
  assert.throws(() => parseStatus("st A=RX/no"), ProtocolError);
});

test("survey uses own observed duration, preserves run resets and rejects incomplete/malformed snapshots", () => {
  const parsed = parseSurvey(jsonl(survey()));
  assert.equal(parsed.channels[0].occupancy, 0.25);
  assert.equal(parsed.channels[1].occupancy, null);
  assert.equal(parsed.atomic, false);
  const reset = survey();
  reset[0].run = 0;
  reset[0].elapsed_ms = 0;
  assert.equal(parseSurvey(jsonl(reset)).header.run, 0);
  for (const mutate of [
    (rows) => rows.pop(),
    (rows) => rows.push(rows[1]),
    (rows) => {
      rows[2].channel = 0;
    },
    (rows) => {
      rows[1].busy_ms = 801;
    },
    (rows) => {
      rows[1].samples = -1;
    },
    (rows) => {
      rows[1].peak_dbm = undefined;
    },
    (rows) => {
      rows[0].running = true;
    },
    (rows) => {
      rows[0].schema = "unknown";
    },
  ]) {
    const rows = survey();
    mutate(rows);
    assert.throws(() => parseSurvey(jsonl(rows)), ProtocolError);
  }
  assert.throws(() => parseSurvey(jsonl(survey()).slice(0, -8)), /Malformed/);
});

test("keypad rejects PTT/side/numeric bypass; long press uses LONG and knob chunks keep ordering", async () => {
  const { radio, requests } = mockRadio();
  for (const key of ["PTT", "SIDE1", "PF1", "SIDE2", 0, 128])
    await assert.rejects(radio.press(key), RangeError);
  await radio.press("MENU");
  await radio.press("7", { long: true });
  assert.deepEqual([...requests[0].payload], [6, 2]);
  assert.deepEqual([...requests[1].payload], [18, 3]);
  await radio.knob(-45);
  assert.deepEqual(
    requests.slice(2).map((r) => [...r.payload]),
    [
      [129, 236],
      [129, 236],
      [129, 251],
    ],
  );
  await assert.rejects(radio.knob(1000), RangeError);
});

test("tune uses a single SLOT update in 10 Hz units without selecting active slot", async () => {
  const { radio, requests } = mockRadio();
  await radio.tune({ slot: "B", frequencyHz: 153025000, mode: "NFM" });
  assert.equal(requests[0].type, T.SLOT);
  assert.deepEqual([...requests[0].payload], [1, 35, ...le32(15302500), 1]);
  assert.throws(() => radio.tune({ frequencyHz: 153025001 }), /10 Hz/);
  assert.throws(() => radio.tune({ mode: "NAM" }), /supports/);
  assert.throws(() => radio.tune({ slot: "D", mode: "NFM" }), /Slot/);
  assert.equal(frequency10(433500000), 43350000);
});

test("settings and survey generate bounded terminal commands without injecting extra lines", async () => {
  const { radio, commands } = mockRadio();
  await radio.get([0, 7, 1]);
  await radio.set("0 7 1", "Dark");
  assert.deepEqual(commands, ["get 0 7 1", 'set 0 7 1 "Dark"']);
  assert.throws(() => radio.set("0 7 1\nreboot", "1"), RangeError);
  assert.throws(() => radio.set("0 7 1", "Dark\nreboot"), RangeError);
  await radio.startSurvey({
    frequenciesHz: [153000000, 153025000],
    dwellMs: 1000,
    thresholdDbm: -100,
  });
  assert.equal(commands.at(-1), "survey start 1000 -100 153.00000 153.02500");
  await radio.stopSurvey();
  assert.equal(commands.at(-1), "survey stop");
  await assert.rejects(
    radio.startSurvey({ frequenciesHz: [153000000, 153000000] }),
    /distinct/,
  );
  await assert.rejects(radio.startSurvey({ frequenciesHz: [] }), /1–16/);
});

test("event log parses Pager source and elapsed age without inventing absolute receipt times", () => {
  const record = join(
    le32(4),
    le32(30),
    Uint8Array.of(1, 2, 1),
    le32(15302500),
    le32(123),
    le16(1600),
    le16(0),
    string("synthetic"),
    string("fixture"),
  );
  const parsed = parseLog(join(le32(4), le16(1), Uint8Array.of(1), record));
  assert.equal(parsed.records[0].src, "Pager");
  assert.equal(parsed.records[0].ago_s, 30);
  assert.equal(parsed.records[0].frequencyHz, 153025000);
  assert.equal(parsed.records[0].pos, null);
  assert.equal(parsed.records[0].unread, true);
  assert.throws(
    () =>
      parseLog(join(le32(4), le16(1), Uint8Array.of(1), record.slice(0, -2))),
    ProtocolError,
  );
});

test("log reads stop at requested count and reject a non-advancing cursor", async () => {
  const { radio } = mockRadio();
  let sequence = 10;
  radio.link._ok = async (_type, payload) => {
    assert.equal(payload[4] > 0, true);
    const n = sequence--;
    return join(
      le32(n),
      le16(20),
      Uint8Array.of(1),
      le32(n),
      le32(1),
      Uint8Array.of(1, 2, 0),
      le32(15302500),
      le32(123),
      le16(1600),
      le16(0),
      string("synthetic"),
      string("fixture"),
    );
  };
  const result = await radio.log({ limit: 2 });
  assert.deepEqual(
    result.records.map((r) => r.seq),
    [10, 9],
  );
  assert.equal(result.next, 9);
  sequence = 11;
  await assert.rejects(radio.log({ limit: 1, before: 10 }), /cursor/);
});
