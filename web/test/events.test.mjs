import test from "node:test";
import assert from "node:assert/strict";
import { EventCapture } from "../js/events.mjs";
const record = (seq, src = "Pager") => ({
  seq,
  src,
  ago_s: 30,
  name: "Synthetic",
  text: "Test event",
});
const page = (...records) => ({ records, total: 10 });
test("decoded history deduplicates, bounds and filters without inventing receipt timestamps", () => {
  const c = new EventCapture(2);
  c.reset("serial");
  c.accept(page(record(1), record(2, "DTMF")), { now: "observation" });
  c.accept(page(record(2, "DTMF"), record(3)));
  assert.deepEqual(
    c.visible().map((r) => r.seq),
    [3, 2],
  );
  assert.equal(c.evicted, 1);
  const output = JSON.parse(c.json("DTMF"));
  assert.equal(output.records.length, 1);
  assert.equal(output.records[0].ago_s, 30);
  assert.equal(output.records[0].synthetic, false);
  assert.equal(output.records[0].receivedAt, undefined);
});
test("log gaps and radio restart are visible; older-page reads are not restarts", () => {
  const c = new EventCapture();
  c.reset("ble");
  c.accept(page(record(10)));
  c.accept(page(record(20)));
  assert.equal(c.gaps, 1);
  c.accept(page(record(4)), { latest: false });
  assert.equal(c.restarts, 0);
  c.accept(page(), { latest: false });
  assert.equal(c.oldest, 0);
  c.accept(page(record(1)));
  assert.equal(c.restarts, 1);
  assert.deepEqual(
    c.visible().map((r) => r.seq),
    [1],
  );
});
test("a connection boundary removes demo and previous-radio history", () => {
  const c = new EventCapture();
  c.reset("demo");
  c.accept(page(record(1)));
  assert.equal(JSON.parse(c.json()).records[0].synthetic, true);
  c.reset("serial");
  assert.equal(c.records.size, 0);
  assert.equal(c.oldest, 0xffffffff);
  assert.throws(() => c.accept(page({ ...record(1), seq: -1 })), /Invalid/);
});
