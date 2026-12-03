// Bounded ZIP reader. No filesystem extraction, external libraries or network requests.
const MiB = 1024 * 1024;
export function bytes(input) {
  // Normalize Buffer/subclasses too: Uint8Array.slice copies, Buffer.slice aliases.
  if (input instanceof Uint8Array)
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error("Expected a binary file");
}
export function crc32(input) {
  let c = 0xffffffff;
  for (const b of bytes(input)) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
export async function sha256(input) {
  const digest = await crypto.subtle.digest("SHA-256", bytes(input));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function insist(ok, message) {
  if (!ok) throw new Error(`ZIP: ${message}`);
}
async function inflate(input, size) {
  let stream;
  try {
    stream = new DecompressionStream("deflate-raw");
  } catch {
    throw new Error(
      "This browser cannot read deflated ZIP files; use a browser with deflate-raw support",
    );
  }
  const reader = new Blob([input]).stream().pipeThrough(stream).getReader();
  const output = new Uint8Array(size);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      insist(
        used + value.length <= size,
        "inflated entry exceeds its declared size",
      );
      output.set(value, used);
      used += value.length;
    }
    insist(used === size, "inflated entry is truncated");
    return output;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function readZip(
  input,
  {
    maxArchiveBytes = 12 * MiB,
    maxTotalBytes = 12 * MiB,
    maxEntryBytes = 8 * MiB,
    maxEntries = 32,
  } = {},
) {
  const b = bytes(input);
  insist(
    b.length >= 22 && b.length <= maxArchiveBytes,
    "archive size outside limits",
  );
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (at) => d.getUint16(at, true),
    u32 = (at) => d.getUint32(at, true);
  let end = -1;
  for (let at = b.length - 22; at >= Math.max(0, b.length - 65557); at--) {
    if (u32(at) === 0x06054b50 && at + 22 + u16(at + 20) === b.length) {
      end = at;
      break;
    }
  }
  insist(end >= 0, "missing end directory");
  const count = u16(end + 10),
    size = u32(end + 12),
    start = u32(end + 16);
  insist(
    u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count,
    "split archives are unsupported",
  );
  insist(
    count > 0 && count <= maxEntries && start + size === end,
    "invalid directory bounds or ZIP64",
  );
  const entries = new Map(),
    methods = new Map(),
    ranges = [],
    headers = [];
  let at = start,
    total = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < count; i++) {
    insist(at + 46 <= end && u32(at) === 0x02014b50, "invalid central header");
    const flags = u16(at + 8),
      method = u16(at + 10),
      crc = u32(at + 16);
    const compressed = u32(at + 20),
      unpacked = u32(at + 24);
    const nl = u16(at + 28),
      xl = u16(at + 30),
      cl = u16(at + 32),
      local = u32(at + 42);
    insist(
      (flags & ~0x808) === 0 && [0, 8].includes(method),
      "encrypted or unsupported entry",
    );
    insist(
      u16(at + 34) === 0 && at + 46 + nl + xl + cl <= end,
      "invalid entry bounds",
    );
    const name = decoder.decode(b.subarray(at + 46, at + 46 + nl));
    insist(
      /^[A-Za-z0-9_.\/-]+$/.test(name) &&
        !name.split("/").some((p) => !p || p === "." || p === ".."),
      "unsafe entry name",
    );
    insist(!methods.has(name), "duplicate entry name");
    insist(
      unpacked <= maxEntryBytes &&
        compressed <= maxArchiveBytes &&
        (total += unpacked) <= maxTotalBytes,
      "entry expansion exceeds limits",
    );
    insist(
      local + 30 <= start && u32(local) === 0x04034b50,
      "invalid local header",
    );
    insist(
      u16(local + 6) === flags && u16(local + 8) === method,
      "local header disagrees with directory",
    );
    const lnl = u16(local + 26),
      lxl = u16(local + 28),
      data = local + 30 + lnl + lxl;
    insist(
      data + compressed <= start &&
        decoder.decode(b.subarray(local + 30, local + 30 + lnl)) === name,
      "local entry bounds or name mismatch",
    );
    let stop = data + compressed;
    if (flags & 8) {
      insist(stop + 12 <= start, "missing data descriptor");
      if (u32(stop) === 0x08074b50) stop += 4;
      insist(
        stop + 12 <= start &&
          u32(stop) === crc &&
          u32(stop + 4) === compressed &&
          u32(stop + 8) === unpacked,
        "data descriptor mismatch",
      );
      stop += 12;
    } else
      insist(
        u32(local + 14) === crc &&
          u32(local + 18) === compressed &&
          u32(local + 22) === unpacked,
        "local size or CRC mismatch",
      );
    insist(
      !ranges.some(([a, z]) => local < z && stop > a),
      "overlapping ZIP entries",
    );
    ranges.push([local, stop]);
    methods.set(name, method);
    headers.push({ name, method, crc, compressed, unpacked, data });
    at += 46 + nl + xl + cl;
  }
  insist(at === end, "extra directory data");
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  insist(
    sorted[0][0] === 0 &&
      sorted.every((r, i) => i === 0 || r[0] === sorted[i - 1][1]) &&
      sorted.at(-1)[1] === start,
    "unlisted data or local entries",
  );
  for (const h of headers) {
    const packed = b.subarray(h.data, h.data + h.compressed);
    const output =
      h.method === 0 ? packed.slice() : await inflate(packed, h.unpacked);
    insist(
      output.length === h.unpacked && crc32(output) === h.crc,
      `${h.name}: size or CRC mismatch`,
    );
    entries.set(h.name, output);
  }
  return { entries, methods, order: headers.map((h) => h.name) };
}
