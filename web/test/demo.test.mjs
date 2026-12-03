import test from "node:test";
import assert from "node:assert/strict";
import { DemoRadio } from "../js/demo.mjs";
import { parseSurvey } from "../js/radio.mjs";
import {
  openTool,
  selectSignalsPage,
  toolDetails,
  readFirmwareDrawing,
} from "../js/tools.mjs";

function demo() {
  let time = 10000;
  const radio = new DemoRadio({ wait: async () => {}, now: () => time });
  return {
    radio,
    advance: (ms) => {
      time += ms;
    },
  };
}

test("demo independently implements every verified menu destination", async () => {
  const { radio } = demo();
  const expected = {
    home: "Home",
    signals: "Signals",
    morse: "Signals",
    repeaters: "Repeaters",
    gps: "Gps",
    scope: "Scope",
    counter: "Counter",
    tone: "ToneSearch",
    acars: "Acars",
    sstv: "Sstv",
    pager: "Log",
    log: "Log",
  };
  for (const [tool, screen] of Object.entries(expected)) {
    const ui = await openTool(radio, tool);
    assert.equal(ui.screen.id, screen, tool);
    assert.equal((await radio.status()).screen, screen);
    assert.equal((await radio.status()).keyed, null);
    const details = toolDetails(ui);
    assert(details.groups.length + details.tables.length > 0, tool);
    if (tool === "morse") assert.equal(details.page, "morse");
    if (tool === "pager")
      assert(ui.rows.some((r) => r.name === "Source" && r.value === "Pager"));
    if (tool === "log")
      assert(ui.rows.some((r) => r.name === "Source" && r.value === "All"));
  }
  assert.equal(radio.transport.kind, "demo");
  assert.equal(radio.info.uid, null);
});

test("all Signals page pairs use actual ordinary-key transitions", async () => {
  const { radio } = demo();
  for (const from of ["levels", "pulses", "morse", "rtty", "psk31"]) {
    for (const to of ["levels", "pulses", "morse", "rtty", "psk31"]) {
      await selectSignalsPage(radio, from);
      const details = toolDetails(await selectSignalsPage(radio, to));
      assert.equal(details.page, to);
      assert(details.groups.length > 0);
    }
  }
  await selectSignalsPage(radio, "rtty");
  await radio.press("STAR");
  assert.equal((await radio.ui()).signals.reverse, 1);
  await radio.press("HASH");
  assert(
    !toolDetails(await radio.ui()).tables.some(
      (t) => t.title === "Decoded text",
    ),
  );
});

test("GPS, repeaters, counter and scope expose their synthetic local controls", async () => {
  const { radio } = demo();
  await openTool(radio, "gps");
  await radio.press("RIGHT");
  assert.equal(
    toolDetails(await radio.ui()).tables.find((t) => t.title === "Satellites")
      .rows.length,
    2,
  );
  await radio.press("LEFT");
  assert(
    !toolDetails(await radio.ui()).tables.some((t) => t.title === "Satellites"),
  );
  await openTool(radio, "repeaters");
  await radio.knob(-1);
  assert.equal(
    toolDetails(await radio.ui()).tables.find(
      (t) => t.title === "Nearby repeaters",
    ).rows[1].selected,
    true,
  );
  await radio.press("MENU");
  assert.equal(radio.screen, "Home");
  assert.equal(radio.frequencyHz, 433500000);
  await openTool(radio, "counter");
  await radio.press("HASH");
  assert.equal((await radio.ui()).counter.hold, 1);
  await openTool(radio, "scope");
  await radio.knob(127);
  assert.equal((await radio.ui()).scope.marker, "433.88750");
});

test("selector 3 supplies bounded original schematic commands on every tool", async () => {
  const { radio } = demo();
  for (const tool of [
    "home",
    "signals",
    "morse",
    "repeaters",
    "gps",
    "scope",
    "counter",
    "tone",
    "acars",
    "sstv",
    "pager",
  ]) {
    await openTool(radio, tool);
    const items = await readFirmwareDrawing(radio);
    assert.equal(items.length, 7);
    assert(items.some((i) => i.text === "SYNTHETIC DEMO"));
    assert(items.some((i) => i.text === "Approximate layout only"));
    assert(
      items.every(
        (i) =>
          i.x >= 0 && i.y >= 0 && i.x + i.width <= 240 && i.y + i.height <= 320,
      ),
    );
  }
  await assert.rejects(() => radio.link.uiText(99), /selector/);
});

test("decoded log has stable exclusive pagination and synthetic source metadata", async () => {
  const { radio, advance } = demo();
  const first = await radio.log();
  assert.equal(first.total, 32);
  assert.equal(first.records.length, 20);
  assert.equal(first.next, 12);
  assert.deepEqual(
    first.records.map((r) => r.seq),
    Array.from({ length: 20 }, (_, i) => 31 - i),
  );
  const older = await radio.log({ before: first.next });
  assert.equal(older.records.length, 12);
  assert.equal(older.next, 0);
  assert.equal((await radio.log({ before: 0 })).records.length, 0);
  const records = [...first.records, ...older.records];
  assert.equal(new Set(records.map((r) => r.seq)).size, 32);
  assert(records.some((r) => r.src === "Pager"));
  assert(
    records.every(
      (r) =>
        r.synthetic &&
        r.name.startsWith("Synthetic ") &&
        r.text.includes("not received RF") &&
        r.pos === null &&
        Number.isInteger(r.ago_s),
    ),
  );
  first.records[0].text = "Changed local copy";
  advance(2000);
  const repeated = await radio.log();
  assert.equal(repeated.records[0].seq, 31);
  assert.equal(repeated.records[0].ago_s, 2);
  assert.notEqual(repeated.records[0].text, first.records[0].text);
});

test("demo rejects invalid log bounds and non-keypad controls", async () => {
  const { radio } = demo();
  for (const options of [
    { limit: 0 },
    { limit: 101 },
    { before: -1 },
    { before: 2.5 },
  ])
    await assert.rejects(() => radio.log(options), /event page/);
  for (const key of ["PTT", "SIDE1", 6, "__proto__"])
    await assert.rejects(() => radio.press(key), /ordinary keypad/);
  await assert.rejects(() => radio.knob(128), /knob/);
  assert.equal((await radio.status()).keyed, null);
});

test("survey start immediately returns ownership header and complete bounded rows", async () => {
  const { radio, advance } = demo();
  const initial = parseSurvey(
    await radio.command("survey start 1000 -100 145.50000 145.51250"),
  );
  assert.equal(initial.header.run, 1);
  assert.equal(initial.header.running, 1);
  assert.equal(initial.rows.length, 2);
  assert(initial.rows.every((r) => r.samples === 0 && r.peak_dbm === null));
  advance(2000);
  const sampled = parseSurvey(await radio.command("survey"));
  assert(
    sampled.rows.every(
      (r) => r.visits === 1 && r.observed_ms === 850 && r.samples === 17,
    ),
  );
  const stopped = parseSurvey(await radio.command("survey stop"));
  assert.equal(stopped.header.running, 0);
  advance(9000);
  assert.deepEqual(
    parseSurvey(await radio.command("survey")).rows,
    stopped.rows,
  );
  const restarted = parseSurvey(
    await radio.command("survey start 500 -90 145.50000"),
  );
  assert.equal(restarted.header.run, 2);
  assert.equal(restarted.header.elapsed_ms, 0);
  advance(500);
  await radio.close();
  assert.equal(parseSurvey(radio.surveyText()).header.elapsed_ms, 500);
  assert.equal(radio.running, false);
});

test("home menu, tuning and long BACK retain existing demo flows", async () => {
  const { radio } = demo();
  await radio.press("MENU");
  assert.equal((await radio.ui()).screen.name, "Menu");
  await radio.press("BACK", { long: true });
  await radio.tune({ slot: "A", frequencyHz: 145600000 });
  assert.equal((await radio.ui()).cards[0].freq, "145.60000");
  await radio.knob(1);
  assert.equal(radio.frequencyHz, 145612500);
});
