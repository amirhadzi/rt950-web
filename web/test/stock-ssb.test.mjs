import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { STOCK_SSB_SHA256, prepareStockSsb, stockSsbInfo, installStockSsb } from "../js/stock-ssb.mjs";

const known = Uint8Array.from(Buffer.from(STOCK_SSB_SHA256, "hex"));
const hash = (data) => createHash("sha256").update(data).digest("hex");
function records(count) {
  const patch = new Uint8Array(count * 8).fill(0x33);
  for (let at = 0; at < patch.length; at += 8) patch[at] = at % 64 ? 0x16 : 0x15;
  return patch;
}
// Entirely synthetic stock-shaped BTF: zero XOR key, model tags and vectors.
// No proprietary or radio-captured bytes are used in any fixture.
function fixture({ count = 1979, phase = 0, extra = null } = {}) {
  const patch = records(count), at = 0x2000 + phase;
  const image = new Uint8Array(Math.ceil((at + patch.length + 1024) / 1024) * 1024).fill(255);
  const d = new DataView(image.buffer);
  d.setUint32(0, 0x20018000, true); d.setUint32(4, 0x08003801, true);
  const tag = new TextEncoder().encode("RT-950      ");
  image.set(tag, 0x3e0); image.set(tag, 0x7e0);
  image.set(patch, at);
  if (extra) image.set(extra, 0x1000);
  const btf = new Uint8Array(image.length + 1024).fill(255);
  btf.set(image.subarray(0, 1024)); btf.fill(0, 1024, 1040);
  btf.set(image.subarray(1024), 2048);
  return { btf, patch };
}
// Only protocol-success tests replace Web Crypto's digest for the synthetic
// candidate. BTF provenance hashes remain real. Separate tests below prove
// the same invented patch is rejected without this test-scoped crypto mock.
function mockKnown(t, patch) {
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "digest", async (algorithm, data) => {
    const b = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
    return b.length === patch.length && b.every((v, i) => v === patch[i])
      ? known.slice().buffer : digest(algorithm, data);
  });
}
async function prepared(t) {
  const f = fixture(); mockKnown(t, f.patch);
  return { ...f, handle: await prepareStockSsb(f.btf) };
}
function radio(patch, options = {}) {
  const calls = [], accepted = [], busy = new Set();
  let stored = options.stored ?? null, begun = false, finished = false, offset = 0, clock = 0;
  const link = { async request(type, payload, requestOptions) {
    assert.equal(type, 0x64); assert.equal(requestOptions.timeoutMs, 2500);
    const p = payload.slice(), op = p[0]; calls.push(p);
    if (options.throwAt === op) throw new Error("Cable reply lost");
    if (options.alwaysBusy || options.busyAfterBegin && begun || options.busyOnce && !busy.has(op)) {
      busy.add(op); return { status: 7, data: new Uint8Array() };
    }
    if (options.refuseAt === op) return { status: 9, data: new TextEncoder().encode("refused") };
    let data = new Uint8Array();
    if (op === 3) {
      assert.equal(p.length, 1);
      data = options.checkData ?? (stored ? Uint8Array.of(1, ...stored) : Uint8Array.of(0));
      if (finished && options.finalMissing) data = Uint8Array.of(0);
      if (finished && options.finalWrong) data = Uint8Array.of(1, ...new Uint8Array(32));
    } else if (op === 0) {
      assert.equal(p.length, 37);
      assert.equal(new DataView(p.buffer).getUint32(1, true), patch.length);
      assert.deepEqual(p.slice(5), known);
      begun = true;
      if (options.beginExisting) { stored = known; data = Uint8Array.of(1); }
      else data = options.beginData ?? Uint8Array.of(0);
    } else if (op === 1) {
      assert.equal(begun, true); assert.equal(finished, false);
      const at = new DataView(p.buffer).getUint16(1, true);
      assert.equal(at, offset);
      assert.equal((p.length - 3) % 8, 0); assert.ok(p.length >= 11 && p.length <= 67);
      assert.deepEqual(p.slice(3), patch.slice(at, at + 64));
      accepted.push(p.slice(3)); offset += p.length - 3;
      data = options.programData ?? data;
    } else if (op === 2) {
      assert.equal(p.length, 1); assert.equal(offset, patch.length);
      finished = true; stored = known;
      data = options.finishData ?? data;
    } else assert.fail("Unexpected opcode");
    return { status: 0, data };
  } };
  return { link, calls, accepted, now: () => clock, sleep: async (ms) => { clock += ms; } };
}

for (let phase = 0; phase < 8; phase++) test(`extracts the longest candidate at byte phase ${phase} without trusting its unknown hash`, async () => {
  const { btf, patch } = fixture({ phase });
  const info = await prepareStockSsb(btf);
  assert.deepEqual(info, { stockFirmwareSha256: hash(btf), patchSha256: hash(patch), byteLength: patch.length, available: false, status: "unknown" });
  assert.equal(stockSsbInfo(info), info); assert.equal(Object.isFrozen(info), true);
});
test("missing, short and oversized candidates cannot be installed", async () => {
  for (const [count, status] of [[0, "missing"], [499, "missing"], [2041, "unsupported-length"]]) {
    const info = await prepareStockSsb(fixture({ count }).btf);
    assert.equal(info.status, status); assert.equal(info.available, false);
    await assert.rejects(installStockSsb({ request() { assert.fail("No requests allowed"); } }, info), /No verified/);
  }
});
test("chooses the longer run and requires a starting 0x15 record", async () => {
  const shorter = records(500); shorter[0] = 0x16;
  const { btf, patch } = fixture({ count: 501, phase: 3, extra: shorter });
  const info = await prepareStockSsb(btf);
  assert.equal(info.patchSha256, hash(patch)); assert.equal(info.byteLength, 4008);
});
test("rejects malformed BTF, model and vectors before making a handle", async () => {
  await assert.rejects(prepareStockSsb(new Uint8Array(10)), /BTF/);
  for (const at of [0, 4, 0x3e0, 0xbe0]) {
    const { btf } = fixture(); btf.fill(0, at, at + 4);
    await assert.rejects(prepareStockSsb(btf), /vector|model/);
  }
});
test("a fake known candidate is rejected by real SHA-256", async () => {
  const { btf } = fixture(), handle = await prepareStockSsb(btf);
  assert.notEqual(handle.patchSha256, STOCK_SSB_SHA256);
  await assert.rejects(installStockSsb({ request() { assert.fail("No writes allowed"); } }, handle), /No verified/);
});
test("metadata copies and forged handles cannot authorize installation", async (t) => {
  const { handle } = await prepared(t);
  assert.throws(() => stockSsbInfo({ ...handle }), /not prepared/);
  await assert.rejects(installStockSsb({ request() { assert.fail("No writes allowed"); } }, { ...handle }), /No verified/);
  assert.throws(() => { handle.available = false; }, TypeError);
});
test("snapshot protects BTF provenance and patch bytes against caller mutation", async (t) => {
  const { btf, patch } = fixture(); mockKnown(t, patch);
  const expected = hash(btf), pending = prepareStockSsb(btf);
  btf.fill(0); const handle = await pending;
  assert.equal(handle.stockFirmwareSha256, expected);
  const r = radio(patch), updates = [];
  const result = await installStockSsb(r.link, handle, { ...r, onProgress: (p) => updates.push(p) });
  assert.equal(result.wrote, true); assert.equal(result.stored, true);
  assert.equal(result.patchSha256, STOCK_SSB_SHA256); assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(r.calls.map((p) => p[0]).filter((n) => n !== 1), [3, 0, 2, 3]);
  assert.equal(r.accepted.length, Math.ceil(patch.length / 64));
  assert.equal(updates.at(-1).stage, "ssb-verified"); assert.equal(updates.at(-1).completed, patch.length);
});
test("busy replies retry the exact unaccepted operation and eventually verify", async (t) => {
  const { patch, handle } = await prepared(t), r = radio(patch, { busyOnce: true });
  const result = await installStockSsb(r.link, handle, r);
  assert.equal(result.stored, true); assert.equal(r.accepted.length, 248);
  assert.equal(r.calls.filter((p) => p[0] === 0).length, 2);
  assert.equal(r.calls.filter((p) => p[0] === 2).length, 2);
});
test("already verified patch performs CHECK only and reports no writes", async (t) => {
  const { patch, handle } = await prepared(t), r = radio(patch, { stored: known });
  assert.equal((await installStockSsb(r.link, handle, r)).wrote, false);
  assert.deepEqual(r.calls.map((p) => [...p]), [[3]]);
});
test("BEGIN existing-patch response requires another CHECK and reports no writes", async (t) => {
  const { patch, handle } = await prepared(t), r = radio(patch, { beginExisting: true });
  assert.equal((await installStockSsb(r.link, handle, r)).wrote, false);
  assert.deepEqual(r.calls.map((p) => p[0]), [3, 0, 3]);
});
test("CHECK response shapes are strict and never trigger writes when malformed", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const checkData of [new Uint8Array(), Uint8Array.of(2), Uint8Array.of(0, 0), Uint8Array.of(1), new Uint8Array(34).fill(1)]) {
    const r = radio(patch, { checkData });
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /Malformed/.test(e.message) && e.wrote === false);
    assert.equal(r.calls.length, 1);
  }
});
test("explicit refusal is not retried and preserves truthful write state", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const refuseAt of [0, 1, 2]) {
    const r = radio(patch, { refuseAt });
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /refused/.test(e.message) && e.wrote === (refuseAt !== 0));
    assert.equal(r.calls.filter((p) => p[0] === refuseAt).length, 1);
  }
});
test("lost write reply stops with unknown write outcome and is never retried", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const throwAt of [0, 1, 2, 3]) {
    const r = radio(patch, { throwAt });
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /reply lost/.test(e.message) && e.wrote === (throwAt !== 3));
    assert.equal(r.calls.filter((p) => p[0] === throwAt).length, 1);
  }
});
test("malformed successful write replies leave installation incomplete", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const options of [{ beginData: new Uint8Array() }, { beginData: Uint8Array.of(2) }, { programData: Uint8Array.of(0) }, { finishData: Uint8Array.of(0) }]) {
    const r = radio(patch, options);
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /Malformed/.test(e.message) && e.wrote);
  }
});
test("FINISH acceptance alone is insufficient: missing or wrong final hash fails", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const options of [{ finalMissing: true }, { finalWrong: true }]) {
    const r = radio(patch, options);
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /did not verify/.test(e.message) && e.wrote && e.stage === "ssb-verify");
  }
});
test("busy waits are bounded before and after the first accepted write", async (t) => {
  const { patch, handle } = await prepared(t);
  for (const options of [{ alwaysBusy: true }, { busyAfterBegin: true }]) {
    const r = radio(patch, options);
    await assert.rejects(installStockSsb(r.link, handle, r), (e) => /remained busy/.test(e.message) && e.wrote === !!options.busyAfterBegin);
    assert.ok(r.calls.length <= 402);
  }
  const r = radio(patch, { alwaysBusy: true });
  await assert.rejects(installStockSsb(r.link, handle, { now: () => 0, sleep: async () => {} }), /remained busy/);
  assert.equal(r.calls.length, 400);
});
test("display callback errors cannot interrupt transfer", async (t) => {
  const { patch, handle } = await prepared(t), r = radio(patch);
  assert.equal((await installStockSsb(r.link, handle, { ...r, onProgress() { throw new Error("UI failed"); } })).stored, true);
});
test("parallel install on the same link is rejected and a completed link is reusable", async (t) => {
  const { patch, handle } = await prepared(t), r = radio(patch);
  const first = installStockSsb(r.link, handle, r);
  await assert.rejects(installStockSsb(r.link, handle, r), /already using/);
  await first;
  assert.equal((await installStockSsb(r.link, handle, r)).wrote, false);
});
