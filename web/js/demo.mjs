import { KEYS, parseUi } from "./radio.mjs";

const pause = () => new Promise((r) => setTimeout(r, 60));
// Original synthetic fixtures only; routes independently mirror the pinned menu.
const routes = {
  "039": "Signals",
  "027": "Repeaters",
  "062": "Gps",
  "0316": "Scope",
  "032": "Counter",
  "035": "ToneSearch",
  "038": "Acars",
  "037": "Sstv",
  "0421": "Log",
  "041": "Log",
};
const sources = [
  "APRS",
  "Pager",
  "SAME",
  "DSC",
  "AIS",
  "DTMF",
  "Selcall",
  "GPS",
];
const mod = (n, length) => ((n % length) + length) % length;
export class DemoRadio {
  constructor({ wait = pause, now = () => Date.now() } = {}) {
    this.wait = wait;
    this.now = now;
    this.created = now();
    this.transport = { kind: "demo", slow: false };
    this.info = {
      version: "Demo · synthetic",
      build: "receive",
      bench: false,
      uid: null,
    };
    this.screen = "Home";
    this.route = null;
    this.signalsPage = "levels";
    this.reverse = false;
    this.cleared = false;
    this.gpsSatellites = false;
    this.repeater = 0;
    this.counterHeld = false;
    this.scopeMarker = 0;
    this.acarsDetail = false;
    this.pagerOnly = false;
    this.active = "A";
    this.frequencyHz = 145500000;
    this.run = 0;
    this.running = false;
    this.started = 0;
    this.elapsed = 0;
    this.frequencies = [145500000, 145512500, 145525000, 145537500];
    this.link = {
      command: (text) => this.command(text),
      uiText: (selector) => this.uiText(selector),
    };
  }
  async connect() {
    return this.info;
  }
  async close() {
    if (this.running) this.elapsed = Math.max(0, this.now() - this.started);
    this.running = false;
  }
  async status() {
    await this.wait();
    return {
      screen: this.screen,
      active: this.active,
      keyed: null,
      mode: "off",
      slots: {
        A: { state: "RX", meter: 23 },
        B: { state: "off", meter: 0 },
        C: { state: "off", meter: 0 },
      },
    };
  }
  async ui() {
    await this.wait();
    const base = {
      screen: {
        id: this.screen,
        name: this.screen === "Home" ? "Synthetic radio" : this.screen,
      },
      bar: { battery: 82 },
      cards: [
        {
          slot: "A",
          head: "VFO A",
          freq: (this.frequencyHz / 1e6).toFixed(5),
          state: "RX",
          active: 1,
        },
        { slot: "B", head: "VFO B", freq: "433.50000", state: "off" },
        { slot: "C", head: "VFO C", freq: "153.02500", state: "off" },
      ],
      rows:
        this.screen === "Home"
          ? []
          : [
              { name: "Demonstration", value: "No radio connected" },
              { name: "Data", value: "Original synthetic samples" },
            ],
      hints: [
        ["MENU", "Menu"],
        ["BACK", "Home"],
      ],
      lines: [
        `screen ${this.screen} "Synthetic radio"`,
        "adcraw samples=48000 low=0 high=0 min=950 max=3050 mean=2048 fresh=1",
        "flexstage primary_fiw=3 calibrated_frames=2 read=1 idle=1 unreadable=0 bad_words=0 lost_entries=0 rejected=0 scope=attempts",
      ],
    };
    const extra = parseUi(this.toolLines().join("\n"));
    return {
      ...extra,
      ...base,
      lines: [...base.lines, ...extra.lines],
      rows: [...base.rows, ...extra.rows],
    };
  }
  toolLines() {
    const lines = [];
    if (this.screen === "Signals") {
      const n = this.cleared ? 0 : 2;
      if (this.signalsPage === "levels") {
        lines.push(`signals page=levels n=${n} floor=-120 now=-82 every=1000`);
        if (n)
          lines.push("burst ago=1 ms=80 dbm=-82", "burst ago=3 ms=120 dbm=-91");
      } else if (this.signalsPage === "pulses") {
        lines.push(
          "signals page=pulses ready=1 sample_us=1000 min_us=4000",
          `pulses n=${this.cleared ? 0 : 12} other=2 on_us=5000,10000 gap_us=15000,20000`,
          "pattern=short / long (synthetic)",
        );
      } else if (this.signalsPage === "morse") {
        lines.push(`signals page=morse n=${n} hz=700 key=0`);
        if (n)
          lines.push(
            'over ago=1 wpm=18 hz=700 "SYNTHETIC DEMO"',
            'over ago=4 wpm=18 hz=700 "TEST ONLY"',
          );
      } else {
        lines.push(
          `signals page=digital mode=${this.signalsPage.toUpperCase()} reverse=${Number(this.reverse)} enabled=1`,
        );
        if (!this.cleared)
          lines.push(
            'text "SYNTHETIC DEMO TEXT"',
            'text "No received radio content"',
          );
      }
    } else if (this.screen === "Repeaters") {
      lines.push(
        `repeater "DEMO A" rx10=14560000 tx10=14500000 tone=885 m=1500 sel=${Number(this.repeater === 0)} kind=repeater`,
        `repeater "DEMO B" rx10=43350000 tx10=43350000 tone=1000 m=3200 sel=${Number(this.repeater === 1)} kind=repeater`,
      );
    } else if (this.screen === "Gps") {
      lines.push(
        'gps "Synthetic 3D fix" age="2 s"',
        'pos "0.000 N" "0.000 E"',
        'row "Page" "' + (this.gpsSatellites ? "Satellites" : "Position") + '"',
      );
      if (this.gpsSatellites)
        lines.push(
          "sat GPS prn=1 el=30 az=90 snr=40 used=1",
          "sat BDS prn=2 el=45 az=180 snr=35 used=1",
        );
      else
        lines.push(
          'row "Altitude" "25 m"',
          'row "Speed" "0 km/h"',
          'near "DEMO waypoint" "1.5 km"',
        );
    } else if (this.screen === "Scope") {
      lines.push(
        `scope centre=${(this.frequencyHz / 1e6).toFixed(5)} step=12500 bars=64 swept=64 blank=2 sweeps=3 marker=${((this.frequencyHz + this.scopeMarker * 12500) / 1e6).toFixed(5)} listen=0`,
      );
    } else if (this.screen === "Counter") {
      lines.push(
        `counter freq=433.50000 s="S9" meter=15 live=1 hold=${Number(this.counterHeld)}`,
      );
    } else if (this.screen === "ToneSearch") {
      lines.push(
        `tsearch slot=${this.active} found="88.5" open=1 s="S7" ask=0 hits="88.5,100.0"`,
      );
    } else if (this.screen === "Acars") {
      lines.push(
        `acars page="${this.acarsDetail ? "message" : "list"}" n=2 sel=0 freq="131.550" slot=${this.active} radio=1 flight="DEMO01" reg="SYNTH" label="DE" up=0 crc=1 blocks=1 data=0`,
        'row "Synthetic ACARS" "Original demo record; not received RF"',
      );
    } else if (this.screen === "Sstv") {
      lines.push(
        'sstv view=1 slot="rx" page="main" mode="Robot 36" lines=240 complete=1 held=0',
        'row "Picture" "Original synthetic test pattern"',
      );
    } else if (this.screen === "Log") {
      lines.push(
        `row "Source" "${this.pagerOnly ? "Pager" : "All"}"`,
        'row "Synthetic event" "Use decoded history for paged demo records"',
      );
    }
    return lines;
  }
  async uiText(selector) {
    await this.wait();
    if (selector === 0) return (await this.ui()).lines.join("\n");
    if (selector === 1) return "Synthetic demo ordinary keypad controls";
    if (selector === 2)
      return `st screen=${this.screen} active=${this.active} keyed=- mode=off A=RX/23 B=off/0 C=off/0`;
    if (selector === 3)
      return [
        `screen ${this.screen} "Synthetic schematic"`,
        "t 0,0,240,320,0841",
        't 8,8,224,28,0,FFFF,-,"SYNTHETIC DEMO"',
        `t 8,48,224,28,0,FFFF,-,"${this.screen}"`,
        `t 8,88,224,28,0,07FF,-,"${(this.frequencyHz / 1e6).toFixed(5)} MHz"`,
        `t 8,128,224,28,0,FFFF,-,"${this.screen === "Signals" ? this.signalsPage : "No radio connected"}"`,
        "t 8,176,224,8,07FF",
        't 8,280,224,28,0,FFFF,-,"Approximate layout only"',
      ].join("\n");
    if (selector === 4)
      return "cal state=ok fault=none\nDemo: no hardware measurements";
    throw new RangeError("Unknown demo UI selector");
  }
  async press(key, { long = false } = {}) {
    if (typeof key !== "string" || !Object.hasOwn(KEYS, key.toUpperCase()))
      throw new RangeError("Only ordinary keypad keys are available");
    key = key.toUpperCase();
    key =
      { OK: "MENU", EXIT: "BACK", "*": "STAR", "#": "HASH", ABC: "SLOT" }[
        key
      ] ?? key;
    await this.wait();
    if (key === "BACK") {
      this.screen = "Home";
      this.route = null;
      return;
    }
    if (long) return;
    if (this.screen === "Home" && key === "MENU") {
      this.screen = "Menu";
      this.route = "";
      return;
    }
    if (this.route !== null) {
      if (!/^\d$/.test(key)) return;
      this.route += key;
      if (routes[this.route]) {
        this.screen = routes[this.route];
        this.pagerOnly = this.route === "0421";
        this.route = null;
        this.signalsPage = "levels";
        this.cleared = false;
      }
      return;
    }
    if (this.screen === "Signals") {
      if (key === "MENU" && ["levels", "pulses"].includes(this.signalsPage))
        this.signalsPage = this.signalsPage === "levels" ? "pulses" : "levels";
      else if (key === "STAR" && ["levels", "morse"].includes(this.signalsPage))
        this.signalsPage = this.signalsPage === "levels" ? "morse" : "levels";
      else if (key === "STAR" && this.signalsPage === "rtty")
        this.reverse = !this.reverse;
      else if (
        key === "5" &&
        ["levels", "rtty", "psk31"].includes(this.signalsPage)
      )
        this.signalsPage = { levels: "rtty", rtty: "psk31", psk31: "levels" }[
          this.signalsPage
        ];
      else if (key === "HASH") this.cleared = true;
    } else if (
      this.screen === "Gps" &&
      ["LEFT", "RIGHT", "MENU"].includes(key)
    ) {
      this.gpsSatellites = !this.gpsSatellites;
    } else if (this.screen === "Repeaters") {
      if (key === "UP" || key === "DOWN")
        this.repeater = mod(this.repeater + (key === "UP" ? -1 : 1), 2);
      if (key === "HASH") this.repeater = 0;
      if (key === "MENU") {
        this.frequencyHz = [145600000, 433500000][this.repeater];
        this.screen = "Home";
      }
    } else if (this.screen === "Counter") {
      if (key === "HASH") this.counterHeld = !this.counterHeld;
      if (key === "MENU") {
        this.frequencyHz = 433500000;
        this.screen = "Home";
      }
    } else if (this.screen === "Scope" && ["LEFT", "RIGHT"].includes(key)) {
      this.scopeMarker = Math.max(
        -32,
        Math.min(31, this.scopeMarker + (key === "LEFT" ? -1 : 1)),
      );
    } else if (this.screen === "Acars" && key === "MENU")
      this.acarsDetail = !this.acarsDetail;
    else if (this.screen === "Home" && key === "SLOT")
      this.active = ["A", "B", "C"][
        (["A", "B", "C"].indexOf(this.active) + 1) % 3
      ];
  }
  async knob(steps) {
    if (!Number.isInteger(steps) || Math.abs(steps) > 127)
      throw new RangeError("Invalid knob steps");
    if (this.screen === "Repeaters")
      this.repeater = mod(this.repeater + steps, 2);
    else if (this.screen === "Scope")
      this.scopeMarker = Math.max(-32, Math.min(31, this.scopeMarker + steps));
    else if (this.screen === "Home") this.frequencyHz += steps * 12500;
  }
  async tune({ slot, frequencyHz }) {
    this.active = slot;
    this.frequencyHz = frequencyHz;
  }
  async command(text) {
    await this.wait();
    if (text === "survey") return this.surveyText();
    if (text === "survey stop") {
      if (this.running) this.elapsed = Math.max(0, this.now() - this.started);
      this.running = false;
      return this.surveyText();
    }
    if (text.startsWith("survey start ")) {
      const p = text.split(/\s+/);
      this.frequencies = p.slice(4).map((v) => Math.round(Number(v) * 1e6));
      this.dwell = Number(p[2]);
      this.threshold = Number(p[3]);
      this.run++;
      this.running = true;
      this.elapsed = 0;
      this.started = this.now();
      return this.surveyText();
    }
    if (text.startsWith("slot ")) {
      this.active = text.split(" ")[1];
      return "ok";
    }
    if (text === "ui radio")
      return "cal state=ok fault=none\nDemo: no hardware measurements";
    return "Demo control acknowledged";
  }
  surveyText() {
    const elapsed = this.running
      ? Math.max(0, this.now() - this.started)
      : this.elapsed;
    const h = {
      schema: "rt950.survey.v1",
      run: this.run,
      running: Number(this.running),
      elapsed_ms: elapsed,
      timebase: "uptime_ms",
      channels: this.frequencies.length,
      dwell_ms: this.dwell || 1000,
      settle_ms: 150,
      threshold_dbm: this.threshold ?? -100,
      mode: 1,
      clock_gaps: 0,
    };
    return [
      h,
      ...this.frequencies.map((freq_hz, channel) => {
        const visits = Math.floor(
          elapsed / (this.frequencies.length * (this.dwell || 1000)),
        );
        const observed_ms = visits * Math.max(0, (this.dwell || 1000) - 150);
        return {
          channel,
          freq_hz,
          observed_ms,
          busy_ms: Math.round(observed_ms * (channel % 3 ? 0.12 : 0.7)),
          samples: Math.floor(observed_ms / 50),
          peak_dbm: visits ? -65 - channel * 3 : null,
          last_ms: Math.max(0, elapsed - channel * 50),
          gaps: 0,
          gap_ms: 0,
          visits,
        };
      }),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n");
  }
  async log({ limit = 20, before = 0xffffffff } = {}) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(before) ||
      before < 0 ||
      before > 0xffffffff
    )
      throw new RangeError("Invalid synthetic event page");
    await this.wait();
    const records = [],
      age = Math.floor(Math.max(0, this.now() - this.created) / 1000);
    for (
      let seq = Math.min(31, before - 1);
      seq >= 0 && records.length < limit;
      seq--
    ) {
      const source = seq % sources.length,
        frequencyHz = 145500000 + source * 12500;
      records.push({
        seq,
        ago_s: age + (31 - seq) * 3,
        src: sources[source],
        source,
        slot: 0,
        unread: seq > 27,
        freq: frequencyHz / 10,
        frequencyHz,
        id: 0,
        x: 0,
        y: 0,
        pos: null,
        name: `Synthetic ${sources[source]}`,
        text: `Original demo record ${String(seq).padStart(2, "0")} — not received RF`,
        synthetic: true,
      });
    }
    return { records, total: 32, next: records.at(-1)?.seq ?? before };
  }
}
