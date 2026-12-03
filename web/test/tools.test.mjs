import test from "node:test";
import assert from "node:assert/strict";
import { parseUi } from "../js/radio.mjs";
import {
  TOOLS,
  SIGNALS_PAGES,
  openTool,
  selectSignalsPage,
  toolDetails,
  parseFirmwareDrawing,
  readFirmwareDrawing,
  drawFirmwareScreen,
  rgb565Css,
} from "../js/tools.mjs";

// Independent fixture of pinned screens/nav.rs MENU0, not the exported registry.
const destinations = new Map([
  ["039", "Signals"],
  ["027", "Repeaters"],
  ["062", "Gps"],
  ["0316", "Scope"],
  ["032", "Counter"],
  ["035", "ToneSearch"],
  ["038", "Acars"],
  ["037", "Sstv"],
  ["0421", "Log"],
  ["041", "Log"],
]);
class KeyRadio {
  constructor(screen = "Home", page = "levels") {
    this.screen = screen;
    this.page = page;
    this.keys = [];
    this.route = null;
    this.reads = 0;
  }
  async ui() {
    this.reads++;
    const line = ["rtty", "psk31"].includes(this.page)
      ? `signals page=digital mode=${this.page.toUpperCase()} reverse=0 enabled=1`
      : `signals page=${this.page}`;
    return parseUi(
      `screen ${this.screen} "Synthetic tool"\n${this.screen === "Signals" ? line : ""}`,
    );
  }
  async press(key, { long = false } = {}) {
    this.keys.push([key, long]);
    if (key === "BACK" && long) {
      this.screen = "Home";
      this.route = null;
      return;
    }
    if (this.screen === "Home" && key === "MENU") {
      this.route = "";
      this.screen = "Menu";
      return;
    }
    if (this.route !== null) {
      this.route += key;
      const screen = destinations.get(this.route);
      if (screen) {
        this.screen = screen;
        this.page = "levels";
        this.route = null;
      }
      return;
    }
    if (this.screen !== "Signals") throw Error("Unexpected synthetic key");
    if (key === "MENU" && ["levels", "pulses"].includes(this.page))
      this.page = this.page === "levels" ? "pulses" : "levels";
    else if (key === "STAR" && ["levels", "morse"].includes(this.page))
      this.page = this.page === "levels" ? "morse" : "levels";
    else if (key === "5" && ["levels", "rtty", "psk31"].includes(this.page))
      this.page = { levels: "rtty", rtty: "psk31", psk31: "levels" }[this.page];
    else throw Error("Unexpected synthetic Signals transition");
  }
}
test("tool shortcuts match pinned menu ABI and contain only ordinary navigation keys", async () => {
  const expected = {
    home: "",
    signals: "039",
    repeaters: "027",
    gps: "062",
    scope: "0316",
    counter: "032",
    tone: "035",
    acars: "038",
    sstv: "037",
    pager: "0421",
    log: "041",
  };
  for (const [id, digits] of Object.entries(expected)) {
    const radio = new KeyRadio("Gps");
    const ui = await openTool(radio, id);
    assert.deepEqual(radio.keys, [
      ["BACK", true],
      ...(digits ? ["MENU", ...digits].map((k) => [k, false]) : []),
    ]);
    assert.equal(ui.screen.id, digits ? destinations.get(digits) : "Home");
    assert(radio.keys.every(([key]) => /^(BACK|MENU|[0-9])$/.test(key)));
  }
  assert.throws(() => TOOLS[0].keys.push("PTT"), TypeError);
  const morse = new KeyRadio();
  await openTool(morse, "morse");
  assert.equal(morse.page, "morse");
  assert.deepEqual(morse.keys.at(-1), ["STAR", false]);
});
test("unknown tools/pages and missing full UI fail without key writes", async () => {
  const radio = new KeyRadio();
  await assert.rejects(openTool(radio, "transmit"), /Unknown/);
  await assert.rejects(selectSignalsPage(radio, "reverse"), /Unsupported/);
  assert.equal(radio.reads, 0);
  assert.deepEqual(radio.keys, []);
  radio.ui = async () => ({ compact: true });
  await assert.rejects(openTool(radio, "gps"), /identity/);
  assert.deepEqual(radio.keys, []);
});
test("unavailable tools and blocked home navigation do not retry or keep sending keys", async () => {
  const radio = new KeyRadio();
  radio.press = async (key, opts = {}) => {
    radio.keys.push([key, !!opts.long]);
  };
  await assert.rejects(openTool(radio, "signals"), /unavailable/);
  assert.equal(radio.keys.length, 5);
  const locked = new KeyRadio("Ask");
  locked.press = async (key) => locked.keys.push(key);
  await assert.rejects(openTool(locked, "scope"), /Return to the receiver/);
  assert.deepEqual(locked.keys, ["BACK"]);
});
test("all Signals transitions are bounded and RTTY to PSK31 does not cycle through Off", async () => {
  for (const from of SIGNALS_PAGES)
    for (const to of SIGNALS_PAGES) {
      const radio = new KeyRadio("Signals", from);
      await selectSignalsPage(radio, to);
      assert.equal(radio.page, to);
      assert(radio.keys.length <= 4);
      assert(
        radio.keys.every(
          ([key, long]) => ["MENU", "STAR", "5"].includes(key) && !long,
        ),
      );
      if (from === to) assert.equal(radio.keys.length, 0);
    }
  const radio = new KeyRadio("Signals", "rtty");
  await selectSignalsPage(radio, "psk31");
  assert.deepEqual(radio.keys, [["5", false]]);
});
test("Signals validates the page actually reached instead of assuming a sent key worked", async () => {
  const radio = new KeyRadio("Signals", "levels");
  radio.press = async (key) => radio.keys.push(key);
  await assert.rejects(selectSignalsPage(radio, "morse"), /unsupported/);
  assert.deepEqual(radio.keys, ["STAR"]);
});
test("details retain every RF burst and quoted Morse over from ordinary parseUi", () => {
  const levels = toolDetails(
    parseUi(
      'screen Signals "Signals"\nsignals page=levels n=2 floor=-120 now=-90 every=1000\nburst ago=1 ms=80 dbm=-92\nburst ago=3 ms=42 dbm=-95',
    ),
  );
  assert.equal(levels.tables[0].rows.length, 2);
  assert.deepEqual(levels.tables[0].rows[1].cells, ["3 s", "42 ms", "-95 dBm"]);
  const morse = toolDetails(
    parseUi(
      'screen Signals "Morse"\nsignals page=morse n=2 hz=700 key=1\nover ago=1 wpm=18 hz=700 "0012"\nover ago=2 wpm=16 hz=650 "TEST <tag>"',
    ),
  );
  assert.equal(morse.page, "morse");
  assert.deepEqual(
    morse.tables[0].rows.map((r) => r.cells[0]),
    ["0012", "TEST <tag>"],
  );
  assert.deepEqual(morse.groups[0].pairs[1], ["Key", "Down"]);
});
test("pulse and digital details use firmware units and expose receive constraints", () => {
  const pulses = toolDetails(
    'screen Signals "Pulses"\nsignals page=pulses ready=1 sample_us=1000 min_us=4000\npulses n=12 other=2 on_us=5000,10000 gap_us=15000,20000\npattern=short / long',
  );
  assert(
    pulses.groups[0].pairs.some(
      ([k, v]) => k === "Pulse widths" && v === "5.0 / 10.0 ms",
    ),
  );
  assert(
    pulses.groups[0].pairs.some(
      ([k, v]) => k === "Class" && v === "short / long",
    ),
  );
  const digital = toolDetails(
    'screen Signals "Digital"\nsignals page=digital mode=RTTY reverse=1 enabled=0\ntext "TEST 001"\ntext "SYNTHETIC"',
  );
  assert.equal(digital.page, "rtty");
  assert.equal(digital.tables[0].rows.length, 2);
  assert(digital.notes.some((n) => n.includes("30 MHz")));
});
test("repeater rows preserve selection, 10Hz frequencies, signed offset and tone types", () => {
  const d = toolDetails(
    'screen Repeaters "Finder"\nrepeater "SYNTH A" rx10=14560000 tx10=14500000 tone=885 m=1500 sel=1 kind=repeater\nrepeater "SYNTH B" rx10=43350000 tx10=43350000 tone=32787 m=2200 sel=0 kind=gateway',
  );
  const rows = d.tables[0].rows;
  assert.deepEqual(rows[0].cells, [
    "SYNTH A",
    "1.5 km",
    "145.60000",
    "145.00000",
    "-0.600",
    "88.5 Hz",
    "repeater",
  ]);
  assert.equal(rows[0].selected, true);
  assert.equal(rows[1].cells[5], "DCS 023N");
  assert(
    toolDetails(
      'screen Repeaters "Finder"\nRepeater database empty',
    ).notes.includes("Repeater database empty"),
  );
});
test("GPS repeated satellites and receiver diagnostic records produce useful structured groups", () => {
  const gps = toolDetails(
    'screen Gps "GPS"\nbar gps=fix\ngps "3D fix" age="2 s"\npos "1.234 N" "2.345 E"\nsat GPS prn=1 el=30 az=90 snr=40 used=1\nsat BDS prn=2 el=20 az=180 snr=25 used=0',
  );
  assert.equal(gps.tables[0].rows.length, 2);
  assert.equal(gps.tables[0].rows[1].selected, false);
  assert(
    gps.groups[0].pairs.some(([k, v]) => k === "Latitude" && v === "1.234 N"),
  );
  for (const [line, title] of [
    [
      "scope centre=145.50000 step=12500 bars=64 sweeps=3 marker=145.51250 listen=0",
      "Band scope",
    ],
    [
      'counter freq=433.50000 s="S9" meter=15 live=1 hold=0',
      "Frequency counter",
    ],
    [
      'tsearch slot=A found="88.5" open=1 s="S7" ask=0 hits="88.5,100.0"',
      "Tone search",
    ],
    [
      'acars page="message" n=2 freq="131.550" radio=1 flight="000123" crc=1',
      "ACARS",
    ],
    [
      'sstv view=2 slot="rx" page="main" mode="Robot 36" lines=240 complete=1',
      "SSTV",
    ],
  ]) {
    const d = toolDetails(line);
    assert.equal(d.groups[0].title, title);
    if (title === "ACARS")
      assert(
        d.groups[0].pairs.some(([k, v]) => k === "Flight" && v === "000123"),
      );
  }
});
test("generic screen rows and empty readbacks remain usable; unbounded data is refused", () => {
  const rows = toolDetails({
    screen: { id: "Log" },
    rows: [{ name: "Synthetic page", value: "Example", sel: true }],
  });
  assert.deepEqual(rows.tables[0].rows[0], {
    cells: ["Synthetic page", "Example"],
    selected: true,
  });
  assert(toolDetails("").notes.length);
  assert.throws(() => toolDetails("x".repeat(65537)), /limit/);
  assert.throws(() => toolDetails({ lines: Array(513).fill("row") }), /limit/);
});

test("drawing parser reads selector3 text/fill/icon records and quoted text", () => {
  const raw =
    'screen Gps "GPS"\nt -4,10,100,16,0,ffff,-,"TEST \\"X\\"" 10,30,40,10,f800 220,300,30,30,07e0,o';
  const items = parseFirmwareDrawing(raw);
  assert.equal(items.length, 3);
  assert.equal(items[0].text, 'TEST "X"');
  assert.equal(items[0].bg, null);
  assert.equal(items[1].color, 0xf800);
  assert.equal(items[2].kind, "icon");
  assert.equal(rgb565Css(0xf800), "rgb(255, 0, 0)");
});
test("drawing parser rejects malformed, overlong, nonfinite and excessive commands", () => {
  for (const raw of [
    "t 0,0,10,10,zzzz",
    "t 0,0,0,10,ffff",
    "t 99999,0,10,10,ffff",
    't 0,0,10,10,20,ffff,-,"text"',
    "t 0,0,10,10,ffff garbage",
    `t 0,0,10,10,0,ffff,-,"${"x".repeat(513)}"`,
  ])
    assert.throws(() => parseFirmwareDrawing(raw));
  assert.throws(
    () =>
      parseFirmwareDrawing(
        Array(33)
          .fill("t " + Array(16).fill("0,0,1,1,ffff").join(" "))
          .join("\n"),
      ),
    /Too many/,
  );
});
test("drawing renderer clips rectangles to 240x320 and identifies icon/font approximation", () => {
  const calls = [],
    context = {};
  for (const method of [
    "fillRect",
    "save",
    "beginPath",
    "rect",
    "clip",
    "fillText",
    "strokeRect",
    "restore",
  ])
    context[method] = (...args) => calls.push([method, ...args]);
  const canvas = {
    getContext: (kind) => {
      assert.equal(kind, "2d");
      return context;
    },
  };
  const result = drawFirmwareScreen(
    canvas,
    parseFirmwareDrawing('t -4,10,100,16,0,ffff,-,"TEST" 220,300,30,30,07e0,o'),
  );
  assert.equal(canvas.width, 240);
  assert.equal(canvas.height, 320);
  assert.equal(result.approximate, true);
  assert.deepEqual(
    calls.filter((c) => c[0] === "rect"),
    [
      ["rect", 0, 10, 96, 16],
      ["rect", 220, 300, 20, 20],
    ],
  );
  assert.equal(calls.filter((c) => c[0] === "strokeRect").length, 1);
  assert.match(result.notice, /not a pixel mirror/);
  assert.throws(
    () =>
      drawFirmwareScreen(canvas, [
        { kind: "fill", x: Infinity, y: 0, width: 1, height: 1, color: 0 },
      ]),
    /bounds/,
  );
});
test("drawing read uses UI selector3 with bounded transfer, never key-help selector1", async () => {
  const calls = [];
  const items = await readFirmwareDrawing({
    link: {
      uiText: async (...args) => {
        calls.push(args);
        return "t 0,0,20,20,f800";
      },
    },
  });
  assert.equal(items.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 3);
  assert.equal(calls[0][1].maxBytes, 65536);
  assert.equal(calls[0][1].maxChunks, 512);
});
