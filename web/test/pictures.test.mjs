import test from "node:test";
import assert from "node:assert/strict";
import {
  SSTV,
  parseSstvHeader,
  rgb565ToRgba,
  listPictures,
  fetchPicture,
  demoPicture,
  PictureChangedError,
} from "../js/pictures.mjs";
import {
  TYPES,
  ProtocolError,
  RadioError,
  TimeoutError,
  DisconnectedError,
  Link,
  FrameDecoder,
  encodeFrame,
  join,
} from "../js/protocol.mjs";
import { ByteQueue } from "../js/transports.mjs";

function header({
  kind = 1,
  vis = 44,
  complete = true,
  lines = 2,
  width = 320,
  seq = 42,
  utc = 0,
  freq10 = 14550000,
  name = "Synthetic",
} = {}) {
  const bytes = new Uint8Array(SSTV.headerSize).fill(255),
    view = new DataView(bytes.buffer);
  bytes.set([83, 83, 84, 86, 1, kind, vis, complete ? 254 : 255]);
  view.setUint16(8, width, true);
  view.setUint16(10, lines === null ? 65535 : lines, true);
  view.setUint32(12, utc, true);
  view.setUint32(16, freq10, true);
  bytes.fill(0, 20, 36);
  bytes.set(new TextEncoder().encode(name).slice(0, 16), 20);
  view.setUint32(36, seq, true);
  return bytes;
}
function fixture({ kind = "serial", lines = 2, complete = true } = {}) {
  const calls = [],
    headers = Array.from({ length: 4 }, () => new Uint8Array(64).fill(255));
  headers[1] = header({ lines, complete });
  const pixels = new Uint8Array(SSTV.width * (lines ?? SSTV.maxLines) * 2).map(
    (_, i) => i & 255,
  );
  let handler;
  const radio = {
    info: { layout: 3, storedLayout: 3 },
    transport: { kind, slow: kind === "ble" },
    link: {
      closed: false,
      async ok(type, input, options) {
        const payload = input.slice(),
          address = new DataView(payload.buffer).getUint32(1, true),
          length = payload[5];
        const slot = Math.floor((address - SSTV.base) / SSTV.slotSize),
          offset = address - SSTV.base - slot * SSTV.slotSize;
        const call = { type, payload, address, length, slot, offset, options };
        calls.push(call);
        assert.equal(type, TYPES.DATA_READ);
        assert.equal(payload.length, 6);
        assert.equal(payload[0], 0);
        assert.ok(slot >= 0 && slot < 4);
        assert.ok(length > 0 && length <= 232);
        if (handler) {
          const result = await handler(call);
          if (result !== undefined) return result;
        }
        if (offset === 0) {
          assert.equal(length, 64);
          return headers[slot].slice();
        }
        assert.ok(
          offset >= SSTV.pixelOffset && offset + length <= SSTV.slotSize,
        );
        assert.equal(slot, 1);
        return pixels.slice(
          offset - SSTV.pixelOffset,
          offset - SSTV.pixelOffset + length,
        );
      },
    },
  };
  return {
    radio,
    headers,
    pixels,
    calls,
    setHandler(value) {
      handler = value;
    },
  };
}

test("SSTV header follows the fixed layout, sentinels and little-endian fields", () => {
  const bytes = header({
    utc: 123456,
    seq: 0x12345678,
    name: "Original fixture",
  });
  const result = parseSstvHeader(bytes);
  assert.equal(result.kind, "received");
  assert.equal(result.mode, "Martin M1");
  assert.equal(result.lines, 2);
  assert.equal(result.complete, true);
  assert.equal(result.width, 320);
  assert.equal(result.seq, 0x12345678);
  assert.equal(result.utc, 123456);
  assert.equal(result.freq, 145.5);
  assert.equal(result.frequencyHz, 145500000);
  assert.equal(result.freq10, 14550000);
  assert.equal(result.name, "Original fixture");
  const wrapped = new Uint8Array(80);
  wrapped.set(bytes, 9);
  assert.deepEqual(
    parseSstvHeader(new DataView(wrapped.buffer, 9, 64)),
    result,
  );
  const receiving = parseSstvHeader(
    header({ lines: null, complete: false, freq10: 0, vis: 200 }),
  );
  assert.equal(receiving.lines, null);
  assert.equal(receiving.complete, false);
  assert.equal(receiving.freq, null);
  assert.equal(receiving.mode, "VIS 200");
  assert.equal(parseSstvHeader(header({ kind: 2 })).kind, "to send");
  const terminated = header();
  terminated[22] = 255;
  assert.equal(parseSstvHeader(terminated).name, "Sy");
});

test("header parser rejects truncated, oversized and unsupported formats, dimensions and row counts", () => {
  assert.equal(parseSstvHeader(new Uint8Array(64).fill(255)), null);
  assert.equal(parseSstvHeader(new Uint8Array(64)), null);
  for (const n of [0, 63, 65])
    assert.throws(() => parseSstvHeader(new Uint8Array(n)), ProtocolError);
  for (const input of [
    header({ kind: 0 }),
    header({ kind: 3 }),
    header({ width: 319 }),
    header({ lines: 257 }),
  ])
    assert.throws(() => parseSstvHeader(input), /Unsupported/);
  const version = header();
  version[4] = 2;
  assert.throws(() => parseSstvHeader(version), /Unsupported/);
});

test("RGB565 expands exact red, green, blue, white, black and midpoint values without byte swaps", () => {
  const words = [0xf800, 0x07e0, 0x001f, 0xffff, 0x0000, 0x8410];
  const bytes = Uint8Array.from(words.flatMap((n) => [n & 255, n >>> 8]));
  assert.deepEqual(
    [...rgb565ToRgba(bytes)],
    [
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0,
      0, 255, 132, 130, 132, 255,
    ],
  );
  assert.throws(() => rgb565ToRgba(new Uint8Array(3)), /two bytes/);
  assert.throws(
    () => rgb565ToRgba(new Uint8Array(320 * 256 * 2 + 2)),
    /exceeds/,
  );
});

test("listing reads only the four known header addresses and marks empty slots", async () => {
  const f = fixture();
  f.headers[0] = header({ kind: 2, name: "To send fixture" });
  const list = await listPictures(f.radio);
  assert.equal(list.length, 4);
  assert.equal(list[0].info.kind, "to send");
  assert.equal(list[1].info.name, "Synthetic");
  assert.equal(list[2].empty, true);
  assert.equal(list[2].info, null);
  assert.deepEqual(
    f.calls.map((c) => c.address),
    Array.from({ length: 4 }, (_, n) => SSTV.base + n * SSTV.slotSize),
  );
  assert.ok(
    f.calls.every(
      (c) =>
        c.type === TYPES.DATA_READ && c.length === 64 && c.payload[0] === 0,
    ),
  );
});

test("unknown storage layouts and invalid slot numbers cannot cause a flash read", async () => {
  for (const info of [
    null,
    {},
    { layout: 2, storedLayout: 2 },
    { layout: 3, storedLayout: 255 },
    { layout: 4, storedLayout: 3 },
  ]) {
    const f = fixture();
    f.radio.info = info;
    await assert.rejects(listPictures(f.radio));
    await assert.rejects(fetchPicture(f.radio, 1));
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  for (const slot of [-1, 4, 1.5, "1", NaN, Infinity])
    await assert.rejects(fetchPicture(f.radio, slot), RangeError);
  assert.equal(f.calls.length, 0);
});

test("fetch reads exact finalized rows in <=232-byte chunks and verifies all 64 header bytes", async () => {
  const f = fixture({ lines: 2, complete: false }),
    progress = [];
  const picture = await fetchPicture(f.radio, 1, {
    onProgress: (p) => progress.push(p),
  });
  assert.deepEqual(picture.pixels, f.pixels);
  assert.equal(picture.width, 320);
  assert.equal(picture.height, 2);
  assert.equal(picture.info.complete, false); // A finalized partial image is still viewable.
  const reads = f.calls.filter((c) => c.offset >= SSTV.pixelOffset);
  assert.equal(reads.length, Math.ceil(1280 / 232));
  assert.equal(reads.at(-1).length, 120);
  assert.deepEqual(
    f.calls.filter((c) => !c.offset).map((c) => c.length),
    [64, 64],
  );
  assert.deepEqual(progress[0], {
    slot: 1,
    stage: "pixels",
    completed: 0,
    total: 1280,
  });
  assert.deepEqual(progress.at(-1), {
    slot: 1,
    stage: "verified",
    completed: 1280,
    total: 1280,
  });
  assert.ok(
    progress.every(
      (p, i) => i === 0 || p.completed >= progress[i - 1].completed,
    ),
  );
});

test("maximum image is bounded to its slot; BLE uses longer read timeouts without baud changes", async () => {
  const f = fixture({ kind: "ble", lines: 256 });
  const image = await fetchPicture(f.radio, 1);
  assert.equal(image.pixels.length, 163840);
  assert.equal(f.calls.length, Math.ceil(163840 / 232) + 2);
  assert.ok(
    f.calls.every(
      (c) => c.options.timeoutMs === 12000 && c.type === TYPES.DATA_READ,
    ),
  );
  assert.equal(
    Math.max(...f.calls.map((c) => c.offset + c.length)),
    SSTV.slotSize,
  );
});

test("empty, zero-row and still-receiving slots never trigger pixel reads", async () => {
  for (const value of [
    new Uint8Array(64).fill(255),
    header({ lines: 0 }),
    header({ lines: null, complete: false }),
  ]) {
    const f = fixture();
    f.headers[1] = value;
    await assert.rejects(
      fetchPicture(f.radio, 1),
      /empty|no stored|still being received/,
    );
    assert.equal(f.calls.length, 1);
  }
});

test("overwritten header rejects the entire image, including changes to reserved bytes", async () => {
  for (const changed of [7, 10, 20, 36, 63]) {
    const f = fixture();
    let headers = 0;
    f.setHandler((call) => {
      if (call.offset === 0 && ++headers === 2) {
        const b = f.headers[1].slice();
        b[changed] ^= 1;
        return b;
      }
    });
    const progress = [];
    await assert.rejects(
      fetchPicture(f.radio, 1, { onProgress: (p) => progress.push(p) }),
      PictureChangedError,
    );
    assert.ok(progress.every((p) => p.stage !== "verified"));
  }
});

test("short blocks, timeouts and disconnects fail without replaying reads", async () => {
  for (const failure of [
    new Uint8Array(63),
    new TimeoutError("synthetic timeout"),
    new DisconnectedError("synthetic disconnect"),
  ]) {
    const f = fixture();
    f.setHandler(() => {
      if (failure instanceof Error) throw failure;
      return failure;
    });
    await assert.rejects(
      fetchPicture(f.radio, 1),
      failure instanceof Error ? { name: failure.name } : /incomplete/,
    );
    assert.equal(f.calls.length, 1);
  }
});

test("explicit storage BUSY may retry, but cancellation ends the bounded wait", async () => {
  const f = fixture();
  let tries = 0;
  f.setHandler(() => {
    if (++tries <= 2) throw new RadioError(7);
  });
  await listPictures(f.radio);
  assert.equal(f.calls.length, 6);
  const controller = new AbortController();
  f.setHandler(() => {
    setTimeout(() => controller.abort(), 1);
    throw new RadioError(7);
  });
  const before = f.calls.length;
  await assert.rejects(
    fetchPicture(f.radio, 1, { signal: controller.signal }),
    { name: "AbortError" },
  );
  assert.equal(f.calls.length, before + 1);
});

test("cancelled calls schedule no further chunks and a later operation can proceed", async () => {
  const f = fixture(),
    before = new AbortController();
  before.abort();
  await assert.rejects(listPictures(f.radio, { signal: before.signal }), {
    name: "AbortError",
  });
  assert.equal(f.calls.length, 0);
  const controller = new AbortController();
  await assert.rejects(
    fetchPicture(f.radio, 1, {
      signal: controller.signal,
      onProgress: (p) => {
        if (p.completed >= 232) controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(f.calls.length, 2); // One header and one pixel block, no final header.
  assert.equal((await listPictures(f.radio)).length, 4);
});

test("concurrent gallery operation is rejected and reconnect invalidates the old transfer", async () => {
  const f = fixture();
  let release;
  f.setHandler(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const first = listPictures(f.radio);
  await assert.rejects(fetchPicture(f.radio, 1), /already in progress/);
  f.radio.info = { layout: 3, storedLayout: 3 };
  release(new Uint8Array(64).fill(255));
  await assert.rejects(first, /connection changed/);
  f.setHandler(null);
  assert.equal((await listPictures(f.radio)).length, 4);
});

test("abort drains an in-flight real Link frame before a queued status request", async () => {
  const queue = new ByteQueue(),
    decoder = new FrameDecoder(),
    requests = [];
  let reply;
  const transport = {
    slow: false,
    kind: "serial",
    async write(bytes) {
      for (const frame of decoder.push(bytes)) {
        requests.push(frame.type);
        const send = (data) =>
          queue.push(
            encodeFrame(
              frame.type | 128,
              frame.seq,
              join(Uint8Array.of(0), data),
            ),
          );
        if (frame.type === TYPES.DATA_READ) reply = () => send(header());
        else send(Uint8Array.of(9));
      }
    },
    read: (options) => queue.read(options),
    async close() {
      queue.fail();
    },
  };
  const radio = {
    transport,
    info: { layout: 3, storedLayout: 3 },
    link: new Link(transport, { timeoutMs: 50 }),
  };
  const controller = new AbortController(),
    transfer = fetchPicture(radio, 1, { signal: controller.signal });
  while (!reply) await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await assert.rejects(transfer, { name: "AbortError" });
  const status = radio.link.ok(TYPES.STATE);
  await Promise.resolve();
  assert.deepEqual(requests, [TYPES.DATA_READ]);
  reply();
  assert.deepEqual(await status, Uint8Array.of(9));
  assert.deepEqual(requests, [TYPES.DATA_READ, TYPES.STATE]);
  await radio.link.close();
});

test("generated demo is deterministic, bounded and explicitly synthetic", () => {
  const one = demoPicture(),
    two = demoPicture();
  assert.equal(one.synthetic, true);
  assert.equal(one.info.mode, "Synthetic demo");
  assert.equal(one.info.freq, null);
  assert.equal(one.info.utc, 0);
  assert.equal(one.pixels.length, 163840);
  assert.equal(rgb565ToRgba(one.pixels).length, 327680);
  assert.deepEqual(one.pixels, two.pixels);
  assert.notDeepEqual(one.pixels, demoPicture(2).pixels);
  assert.throws(() => demoPicture(4), RangeError);
});
