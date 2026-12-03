const pause = () => new Promise((r) => setTimeout(r, 60));
export class DemoRadio {
  constructor() {
    this.transport = { kind: "demo", slow: false };
    this.info = {
      version: "Demo · synthetic",
      build: "receive",
      bench: false,
      uid: null,
    };
    this.screen = "Home";
    this.active = "A";
    this.frequencyHz = 145500000;
    this.run = 0;
    this.running = false;
    this.started = 0;
    this.elapsed = 0;
    this.frequencies = [145500000, 145512500, 145525000, 145537500];
    this.link = { command: (text) => this.command(text) };
  }
  async connect() {
    return this.info;
  }
  async close() {
    this.running = false;
  }
  async status() {
    await pause();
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
    await pause();
    return {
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
  }
  async press(key) {
    await pause();
    if (key === "MENU") this.screen = "Menu";
    if (key === "BACK") this.screen = "Home";
  }
  async knob(steps) {
    this.frequencyHz += steps * 12500;
  }
  async tune({ slot, frequencyHz }) {
    this.active = slot;
    this.frequencyHz = frequencyHz;
  }
  async command(text) {
    await pause();
    if (text === "survey") return this.surveyText();
    if (text === "survey stop") {
      if (this.running) this.elapsed = Date.now() - this.started;
      this.running = false;
      return "Survey stopped";
    }
    if (text.startsWith("survey start ")) {
      const p = text.split(/\s+/);
      this.frequencies = p.slice(4).map((v) => Math.round(Number(v) * 1e6));
      this.dwell = Number(p[2]);
      this.threshold = Number(p[3]);
      this.run++;
      this.running = true;
      this.elapsed = 0;
      this.started = Date.now();
      return "Survey started";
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
    const elapsed = this.running ? Date.now() - this.started : this.elapsed;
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
          peak_dbm: visits ? -65 - channel * 9 : null,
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
  async log() {
    return [];
  }
}
