import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { crc32 } from "../js/zip.mjs";
const enc = new TextEncoder();
export const hash = (b) => createHash("sha256").update(b).digest("hex");
export function zip(files) {
  const locals = [],
    central = [];
  let offset = 0;
  for (const entry of files) {
    const { name, data, method = 0 } = entry,
      n = enc.encode(name),
      b = typeof data === "string" ? enc.encode(data) : data;
    const packed = method === 8 ? deflateRawSync(b) : b,
      crc = crc32(b);
    const l = new Uint8Array(30 + n.length + packed.length),
      d = new DataView(l.buffer);
    d.setUint32(0, 0x04034b50, true);
    d.setUint16(4, 20, true);
    d.setUint16(8, method, true);
    d.setUint32(14, crc, true);
    d.setUint32(18, packed.length, true);
    d.setUint32(22, b.length, true);
    d.setUint16(26, n.length, true);
    l.set(n, 30);
    l.set(packed, 30 + n.length);
    locals.push(l);
    const c = new Uint8Array(46 + n.length),
      v = new DataView(c.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 20, true);
    v.setUint16(10, method, true);
    v.setUint32(16, crc, true);
    v.setUint32(20, packed.length, true);
    v.setUint32(24, b.length, true);
    v.setUint16(28, n.length, true);
    v.setUint32(42, offset, true);
    c.set(n, 46);
    central.push(c);
    offset += l.length;
  }
  const total = central.reduce((n, b) => n + b.length, 0),
    end = new Uint8Array(22),
    d = new DataView(end.buffer);
  d.setUint32(0, 0x06054b50, true);
  d.setUint16(8, files.length, true);
  d.setUint16(10, files.length, true);
  d.setUint32(12, total, true);
  d.setUint32(16, offset, true);
  return Buffer.concat([...locals, ...central, end]);
}
export function packageParts() {
  const build = "0123456789abcdef",
    image = new Uint8Array(3072).fill(255),
    iv = new DataView(image.buffer);
  iv.setUint32(0, 0x20018000, true);
  iv.setUint32(4, 0x08003801, true);
  for (const offset of [0x3e0, 0x7e0])
    image.set(enc.encode("RT-950      "), offset);
  image.set(enc.encode(build), 0x880);
  const btf = Buffer.concat([
    image.subarray(0, 1024),
    new Uint8Array(1024),
    image.subarray(1024),
  ]);
  const part = new Uint8Array(32 + 93),
    p = new DataView(part.buffer);
  part.set(enc.encode("FTXT"));
  p.setUint16(4, 1, true);
  part.set(enc.encode(build), 8);
  p.setUint32(24, 93, true);
  for (let i = 32; i < part.length; i++) part[i] = (i * 19) & 255;
  p.setUint32(28, crc32(part.subarray(32)), true);
  const files = [
    {
      file: "firmware.btf",
      target: "mcu",
      size: btf.length,
      max: 0xfd400,
      sha256: hash(btf),
    },
    {
      file: "spi/text-en.bin",
      target: "spi",
      addr: 0x90000,
      size: part.length,
      max: 4096,
      sha256: hash(part),
    },
  ];
  return {
    manifest: {
      format: "ferrite-update-1",
      model: "RT-950",
      layout: 3,
      kind: "rx",
      version: "0.9.9",
      build,
      files,
    },
    btf,
    part,
    image,
  };
}
export function firmware(p = packageParts(), extra = []) {
  return zip([
    { name: "manifest.json", data: JSON.stringify(p.manifest) },
    { name: "firmware.btf", data: p.btf },
    { name: "spi/text-en.bin", data: p.part },
    ...extra,
  ]);
}
export function spiBackup(size = 2 * 1024 * 1024) {
  const b = new Uint8Array(size).fill(255);
  b[0xf000] = 90;
  return b;
}
export const UID = "041061050R3GG28A1C60",
  UID_BYTES = Uint8Array.from({ length: 12 }, (_, i) => i + 1);
export function backupArchive({
  uid = UID,
  spi = spiBackup(),
  method = 8,
  mutate = () => {},
} = {}) {
  const manifest = {
    format: "ferrite-backup",
    version: 1,
    radio_id: uid,
    spi: {
      file: "spi.bin",
      bytes: spi.length,
      sha256: hash(spi),
      crc32: crc32(spi).toString(16).padStart(8, "0"),
    },
    marker: "55563835ffffffffffffffffffffffff",
  };
  mutate(manifest);
  return zip([
    { name: "manifest.json", data: JSON.stringify(manifest) },
    { name: "spi.bin", data: spi, method },
  ]);
}
