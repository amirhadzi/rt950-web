import test from "node:test";
import assert from "node:assert/strict";
import { readZip, crc32 } from "../js/zip.mjs";
import { zip } from "./firmware-fixtures.mjs";
test("stored and deflated entries round-trip; standard CRC vector", async () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const b = zip([
    { name: "manifest.json", data: "{}" },
    { name: "spi.bin", data: new Uint8Array(10000).fill(17), method: 8 },
  ]);
  const z = await readZip(b);
  assert.deepEqual(z.order, ["manifest.json", "spi.bin"]);
  assert.equal(z.entries.get("spi.bin").length, 10000);
  assert.equal(z.entries.get("spi.bin")[9999], 17);
});
test("reject duplicate/traversal names, excessive expansion and corrupt CRC", async () => {
  for (const files of [
    [
      { name: "a", data: "x" },
      { name: "a", data: "y" },
    ],
    [{ name: "../a", data: "x" }],
    [{ name: "/a", data: "x" }],
  ])
    await assert.rejects(readZip(zip(files)), /duplicate|unsafe/);
  await assert.rejects(
    readZip(zip([{ name: "a", data: new Uint8Array(10000), method: 8 }]), {
      maxEntryBytes: 9999,
    }),
    /expansion/,
  );
  const b = zip([{ name: "a", data: "abc" }]);
  b[31] ^= 1;
  await assert.rejects(readZip(b), /CRC/);
});
test("reject overlapping locals, header mismatch, encryption and trailing junk", async () => {
  const original = zip([
    { name: "a", data: "x" },
    { name: "b", data: "y" },
  ]);
  const start = original.readUInt32LE(original.length - 6);
  for (const alter of [
    (b) => b.writeUInt32LE(0, start + 47 + 42),
    (b) => b.writeUInt16LE(8, 8),
    (b) => b.writeUInt16LE(1, start + 8),
  ]) {
    const b = Buffer.from(original);
    alter(b);
    await assert.rejects(readZip(b));
  }
  await assert.rejects(
    readZip(Buffer.concat([original, Buffer.from([0])])),
    /directory/,
  );
});
