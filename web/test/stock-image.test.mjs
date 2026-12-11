import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { unpackStockBtf } from "../js/stock-image.mjs";
import { unpackBtf, BTF_MAX, APP_BASE } from "../js/firmware.mjs";
import { validateStockRecoveryImage, writeBootloaderImage } from "../js/stock-reader.mjs";
import { prepareStockSsb } from "../js/stock-ssb.mjs";

const hash = (b) => createHash("sha256").update(b).digest("hex");
// Synthetic encrypted fixture using the pinned Python tools/btf.py rule:
// crypt up to (ceil(file_length / 1024) - 1) * 1024, leaving the final
// possibly incomplete block plain. The expected image is built independently.
function fixture(imageLength = 22001) {
  const image = Uint8Array.from({ length: imageLength }, (_, i) => (i * 13 + 7) & 255);
  const d = new DataView(image.buffer);
  d.setUint32(0, 0x20018000, true); d.setUint32(4, 0x08003801, true);
  for (const at of [0x3e0, 0x7e0]) image.set(new TextEncoder().encode("RT-950      "), at);
  const patch = new Uint8Array(15832).fill(0x33);
  for (let at = 0; at < patch.length; at += 8) patch[at] = at % 64 ? 0x16 : 0x15;
  image.set(patch, 0x1003);
  const key = Uint8Array.from({ length: 16 }, (_, i) => 17 + i * 7);
  const btf = new Uint8Array(image.length + 1024).fill(255);
  btf.set(image.subarray(0, 1024)); btf.set(key, 1024); btf.set(image.subarray(1024), 2048);
  const finalBlock = Math.floor((btf.length - 1) / 1024) * 1024;
  const rotate = (v, amount) => ((v << amount) | (v >>> (8 - amount))) & 255;
  for (let at = 2048; at < finalBlock; at++) {
    const column = at % 16, row = Math.floor((at % 128) / 16);
    const k = rotate(key[column], column < 8 ? row : (8 - row) % 8);
    if (btf[at] !== 0 && btf[at] !== 255 && btf[at] !== k && btf[at] !== (k ^ 255)) btf[at] ^= k;
  }
  return { btf, image, patch, finalBlock };
}

test("encrypted partial final block matches original Python image and remains plain", () => {
  const { btf, image, finalBlock } = fixture();
  const original = btf.slice();
  assert.notEqual(btf.length % 1024, 0);
  assert.notDeepEqual(btf.subarray(2048, 3072), image.subarray(1024, 2048));
  assert.deepEqual(btf.subarray(finalBlock), image.subarray(finalBlock - 1024));
  assert.deepEqual(unpackStockBtf(btf), image);
  assert.deepEqual(btf, original);
  assert.throws(() => unpackBtf(btf), /whole-block/);
});
test("whole-block stock images retain existing decryption behavior", () => {
  const { btf, image } = fixture(22528);
  assert.equal(btf.length % 1024, 0);
  assert.deepEqual(unpackStockBtf(btf), image);
  assert.deepEqual(unpackBtf(btf), image);
});
test("recovery validation hashes original partial file, never synthetic padding", async () => {
  const { btf } = fixture(), expectedHash = hash(btf);
  const padded = new Uint8Array(Math.ceil(btf.length / 1024) * 1024).fill(255); padded.set(btf);
  const pending = validateStockRecoveryImage(btf); btf.fill(0);
  const result = await pending;
  assert.equal(result.sha256, expectedHash); assert.notEqual(result.sha256, hash(padded));
  assert.equal(result.byteLength, 23025);
});
test("SSB extraction decrypts a partial stock image but keeps original file provenance", async () => {
  const { btf, patch } = fixture(), expectedHash = hash(btf);
  const pending = prepareStockSsb(btf); btf.fill(0);
  const result = await pending;
  assert.equal(result.stockFirmwareSha256, expectedHash);
  assert.equal(result.patchSha256, hash(patch)); assert.equal(result.byteLength, patch.length);
  assert.equal(result.available, false); assert.equal(result.status, "unknown");
});
test("stock parser bounds input and preserves model and original reset-vector checks", () => {
  for (const length of [0, 2047, BTF_MAX + 1]) assert.throws(() => unpackStockBtf(new Uint8Array(length)), /size/);
  const max = fixture(BTF_MAX - 1025); // partial final block pads to exactly the limit
  assert.deepEqual(unpackStockBtf(max.btf), max.image);
  for (const at of [0, 4, 0x3e0]) {
    const { btf } = fixture(); btf.fill(0, at, at + 4);
    assert.throws(() => unpackStockBtf(btf), /vector|model/);
  }
  const { btf, image } = fixture();
  new DataView(btf.buffer).setUint32(4, (APP_BASE + image.length + 2) | 1, true);
  assert.throws(() => unpackStockBtf(btf), /original stock image/);
});
test("stock helper does not relax bootloader writer's whole-block requirement", async () => {
  const { btf } = fixture();
  const transport = { kind: "serial", baudRate: 115200, read() { assert.fail("No reads"); }, write() { assert.fail("No writes"); } };
  await assert.rejects(writeBootloaderImage({ transport, btf, confirmWrite: true }), /whole-block/);
});
