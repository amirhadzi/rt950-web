import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  parseFirmware,
  parseBackup,
  firmwareRecord,
  unpackBtf,
  blake2b512,
  verifyMinisign,
  ICONS_LEN,
} from "../js/firmware.mjs";
import {
  packageParts,
  firmware,
  spiBackup,
  backupArchive,
  zip,
  hash,
  UID,
} from "./firmware-fixtures.mjs";
test("valid package is immutable, copied, unsigned, and fully described", async () => {
  const input = firmware(),
    f = await parseFirmware(input);
  input.fill(0);
  assert.equal(f.manifest.build, "0123456789abcdef");
  assert.equal(f.signed, false);
  assert.equal(f.mcuBytes, 3072);
  assert.equal(f.parts.length, 1);
  assert.throws(() => (f.manifest.layout = 9), TypeError);
  assert.throws(() => firmwareRecord({ ...f }), /validate/);
  const a = firmwareRecord(f);
  a.btf.fill(0);
  assert.notEqual(firmwareRecord(f).btf[1], 0);
});
test("the explicit tx-144 package kind is accepted without allowing arbitrary clock suffixes", async () => {
  const p = packageParts();
  p.manifest.kind = "tx-144";
  const parsed = await parseFirmware(firmware(p));
  assert.equal(parsed.manifest.kind, "tx-144");
  assert.equal(parsed.manifest.build, p.manifest.build);
  assert.equal(parsed.mcuBytes, p.image.length);
  assert.equal(parsed.parts.length, 1);
  assert.equal(parsed.signed, false);
  for (const kind of ["tx-120", "tx-145", "tx-144-personal", "txbench-144", "rx-144"]) {
    p.manifest.kind = kind;
    await assert.rejects(parseFirmware(firmware(p)), /Unknown firmware build kind/);
  }
  p.manifest.kind = "tx-144";
  p.manifest.files[1].addr = 0xf000;
  await assert.rejects(parseFirmware(firmware(p)), /SPI|protected/);
});
test("reject hash, model, layout, vector and build identity mismatches", async () => {
  const alterations = [
    (p) => (p.part[40] ^= 1),
    (p) => (p.manifest.model = "OTHER"),
    (p) => (p.manifest.layout = 2),
    (p) => {
      p.btf.writeUInt32LE(0x20020000, 0);
      p.manifest.files[0].sha256 = hash(p.btf);
    },
    (p) => (p.manifest.build = "different"),
  ];
  for (const kind of ["rx", "tx-144"]) {
    for (const alter of alterations) {
      const p = packageParts();
      p.manifest.kind = kind;
      alter(p);
      await assert.rejects(parseFirmware(firmware(p)));
    }
  }
  const p = packageParts();
  p.btf[0xbe0] = 0;
  p.manifest.files[0].sha256 = hash(p.btf);
  await assert.rejects(parseFirmware(firmware(p)), /model tag/);
});
test("reject protected, overlapping, oversized, unlisted or duplicate targets", async () => {
  for (const addr of [0, 0xe000, 0xf000, 0x300000, 0x100000, 0x90001]) {
    const p = packageParts();
    p.manifest.files[1].addr = addr;
    await assert.rejects(parseFirmware(firmware(p)));
  }
  const p = packageParts();
  p.manifest.files[1].max = 0x20000;
  await assert.rejects(parseFirmware(firmware(p)), /outside/);
  const q = packageParts();
  q.manifest.files.push({ ...q.manifest.files[1] });
  await assert.rejects(parseFirmware(firmware(q)), /Duplicate/);
  const r = packageParts();
  r.manifest.files.push({ ...r.manifest.files[1], file: "spi/other.bin" });
  await assert.rejects(
    parseFirmware(firmware(r, [{ name: "spi/other.bin", data: r.part }])),
    /Overlapping/,
  );
  await assert.rejects(
    parseFirmware(firmware(packageParts(), [{ name: "hidden", data: "x" }])),
    /unlisted/,
  );
});
test("BTF nonzero-key transform keeps last block plain", () => {
  const p = packageParts(),
    b = Buffer.from(p.btf),
    key = Uint8Array.from({ length: 16 }, (_, i) => 17 + i * 7);
  b.set(key, 1024);
  for (let i = 2048; i < b.length - 1024; i++) {
    const r = (i % 128) >>> 4,
      j = i % 16,
      v = key[j],
      k = r
        ? j < 8
          ? ((v << r) | (v >>> (8 - r))) & 255
          : ((v >>> r) | (v << (8 - r))) & 255
        : v;
    if (![0, 255, k, k ^ 255].includes(b[i])) b[i] ^= k;
  }
  assert.deepEqual(unpackBtf(b), p.image);
});
test("raw and deflated fbin backups validate calibration, identity and hashes", async () => {
  const raw = await parseBackup(spiBackup(), "original.bin");
  assert.equal(raw.spiBytes, 2 * 1024 * 1024);
  assert.equal(raw.uid, null);
  assert.ok(raw.warnings.length);
  const f = await parseBackup(backupArchive(), "original.fbin");
  assert.equal(f.uid, UID);
  assert.equal(f.markerPresent, true);
  const grouped = await parseBackup(
    backupArchive({ uid: UID.match(/.{5}/g).join(" ") }),
  );
  assert.equal(grouped.uid, UID);
  await assert.rejects(
    parseBackup(
      backupArchive({ mutate: (m) => (m.spi.sha256 = "0".repeat(64)) }),
    ),
    /SHA/,
  );
  const blank = spiBackup();
  blank.fill(255, 0xf000, 0x10000);
  await assert.rejects(parseBackup(blank), /calibration/);
  const pending = spiBackup(4 * 1024 * 1024);
  pending.set([0x5a, 0xa5], 0x300000);
  await assert.rejects(parseBackup(pending), /pending/);
  await assert.rejects(parseBackup(new Uint8Array(4096)), /whole/);
  await assert.rejects(
    parseBackup(spiBackup(), "x", { marker: new Uint8Array(15) }),
    /16 bytes/,
  );
  await assert.rejects(
    parseBackup(spiBackup(), "x", {
      icons: new Uint8Array(ICONS_LEN).fill(255),
    }),
    /icons/,
  );
});
test("BLAKE2b and minisign verify independently generated vectors, tampering fails", async () => {
  for (const n of [0, 1, 127, 128, 129, 1024]) {
    const b = Buffer.alloc(n, 65);
    assert.equal(
      Buffer.from(blake2b512(b)).toString("hex"),
      createHash("blake2b512").update(b).digest("hex"),
    );
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"),
    pk = publicKey.export({ type: "spki", format: "der" }).subarray(-32),
    kid = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    data = Buffer.from("verified manifest");
  const sig = sign(null, blake2b512(data), privateKey),
    comment = "fixture",
    global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey);
  const key = Buffer.concat([Buffer.from("Ed"), kid, pk]).toString("base64");
  const text = Buffer.from(
    `untrusted comment: test\n${Buffer.concat([Buffer.from("ED"), kid, sig]).toString("base64")}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`,
  );
  await verifyMinisign(data, text, key);
  await assert.rejects(
    verifyMinisign(Buffer.from("changed"), text, key),
    /verification failed/,
  );
  await assert.rejects(
    verifyMinisign(
      data,
      Buffer.from(
        text
          .toString()
          .replace("trusted comment: fixture", "trusted comment: altered"),
      ),
      key,
    ),
    /comment verification/,
  );
  await assert.rejects(verifyMinisign(data, text), /pinned release key/);
});
