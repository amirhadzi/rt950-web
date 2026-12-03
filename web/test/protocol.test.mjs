import test from "node:test";
import assert from "node:assert/strict";
import {
  Link,
  TYPES as T,
  WHAT,
  FrameDecoder,
  ProtocolError,
  TimeoutError,
  DisconnectedError,
  RadioError,
  crc16,
  cobsEncode,
  cobsDecode,
  encodeFrame,
  join,
  le16,
  le32,
  parseHello,
  parseInfo,
} from "../js/protocol.mjs";
import { ByteQueue } from "../js/transports.mjs";

const enc = new TextEncoder();
const text = (s) => enc.encode(s);
const string = (s) => join(Uint8Array.of(s.length), text(s));
const hello = (auth = 1) =>
  join(
    Uint8Array.of(1, 0, auth),
    string("v0.9.9"),
    Uint8Array.of(65, 6, 3, 3),
    le32(5),
  );
const info = () =>
  join(
    string("v0.9.9"),
    le16(256),
    le16(32),
    Uint8Array.of(16),
    le16(424),
    Uint8Array.of(0),
    string("NOCALL"),
    Uint8Array.of(65),
    new Uint8Array(12).fill(1),
    Uint8Array.of(3, 3),
  );
class MockTransport {
  constructor(handler = () => {}) {
    this.kind = "serial";
    this.slow = false;
    this.q = new ByteQueue();
    this.frames = [];
    this.writes = [];
    this.handler = handler;
    this.decoder = new FrameDecoder();
  }
  async write(data) {
    this.writes.push(data.slice());
    // Ctrl-C is terminal wake, not part of the subsequent LINK frame stream.
    if (data.length === 1 && data[0] === 3) return;
    for (const frame of this.decoder.push(data)) {
      this.frames.push(frame);
      await this.handler(frame, this);
    }
  }
  answer(frame, data = new Uint8Array(), status = 0, chunk = 0) {
    const wire = encodeFrame(
      frame.type | 128,
      frame.seq,
      join(Uint8Array.of(status), data),
    );
    if (chunk)
      for (let i = 0; i < wire.length; i += chunk)
        this.q.push(wire.slice(i, i + chunk));
    else this.q.push(wire);
  }
  read(options) {
    return this.q.read(options);
  }
  discardInput() {
    this.q.clear();
  }
  async close() {
    this.q.fail();
  }
}
const options = {
  timeoutMs: 15,
  handshakeTimeoutMs: 10,
  wakeDelayMs: 0,
  sleep: async () => {},
};

test("CRC matches CCITT-FALSE reference and fixed COBS vectors", () => {
  assert.equal(crc16(text("123456789")), 0x29b1);
  for (const [raw, encoded] of [
    [[], [1]],
    [[0], [1, 1]],
    [
      [1, 0, 2],
      [2, 1, 2, 2],
    ],
    [
      [1, 2, 3],
      [4, 1, 2, 3],
    ],
  ]) {
    assert.deepEqual([...cobsEncode(Uint8Array.from(raw))], encoded);
    assert.deepEqual([...cobsDecode(Uint8Array.from(encoded))], raw);
  }
  for (const size of [254, 255, 512]) {
    const data = new Uint8Array(size).fill(254);
    data[size - 2] = 0;
    assert.deepEqual(cobsDecode(cobsEncode(data)), data);
  }
  for (const bad of [[], [0], [3, 1], [2, 0]])
    assert.throws(() => cobsDecode(Uint8Array.from(bad)), ProtocolError);
});

test("framing survives every split, concatenation, malformed CRC and oversize noise", () => {
  const frame = encodeFrame(0x82, 255, Uint8Array.of(0, 9, 0, 10));
  for (let split = 0; split <= frame.length; split++) {
    const decoder = new FrameDecoder();
    assert.deepEqual(
      [
        ...decoder.push(frame.slice(0, split)),
        ...decoder.push(frame.slice(split)),
      ],
      [{ type: 0x82, seq: 255, payload: Uint8Array.of(0, 9, 0, 10) }],
    );
  }
  const corrupt = frame.slice();
  corrupt[3] ^= 1;
  const decoder = new FrameDecoder();
  const result = decoder.push(
    join(new Uint8Array(400).fill(1), Uint8Array.of(0), corrupt, frame, frame),
  );
  assert.equal(result.length, 2);
  assert.equal(decoder.rejected, 2);
  assert.throws(() => encodeFrame(1, 0, new Uint8Array(241)), RangeError);
});

test("HELLO and INFO decode identity and reject truncated or compressed handshakes", () => {
  assert.equal(parseHello(hello()).authorised, true);
  const identity = parseInfo(info());
  assert.equal(identity.settingsLength, 424);
  assert.equal(identity.flavour, "tx");
  assert.equal(identity.official, false);
  assert.equal(identity.uid.length, 23);
  assert.equal(identity.layout, 3);
  for (const data of [
    new Uint8Array(),
    info().slice(0, 4),
    info().slice(0, -8),
  ])
    assert.throws(() => parseInfo(data), ProtocolError);
  const compressed = hello();
  compressed[compressed.length - 7] = 1;
  assert.throws(() => parseHello(compressed), /compressed/);
});

test("request handles fragmented replies and ignores wrong type/sequence and bad CRC", async () => {
  const transport = new MockTransport((frame, p) => {
    p.answer({ ...frame, seq: frame.seq + 1 }, Uint8Array.of(88));
    p.answer({ ...frame, type: T.READ }, Uint8Array.of(77));
    const bad = encodeFrame(frame.type | 128, frame.seq, Uint8Array.of(0, 55));
    bad[3] ^= 0x10;
    p.q.push(bad);
    p.answer(frame, Uint8Array.of(42), 0, 1);
  });
  const link = new Link(transport, options);
  assert.deepEqual(await link.ok(T.INFO), Uint8Array.of(42));
  assert.equal(link.decoder.rejected, 1);
});

test("post-HELLO INFO barrier tolerates lost probe before AUTH and never replays CMD", async () => {
  let infos = 0;
  const transport = new MockTransport((frame, p) => {
    if (frame.type === T.HELLO) {
      assert.equal(frame.payload[1], 0);
      p.answer(frame, hello(0));
    } else if (frame.type === T.INFO && ++infos > 1)
      p.answer(frame, new Uint8Array(), 5);
    else if (frame.type === T.AUTH) {
      assert.equal(new TextDecoder().decode(frame.payload), "1234");
      p.answer(frame);
    }
  });
  const link = new Link(transport, options);
  assert.equal((await link.hello({ pin: "1234" })).authorised, true);
  await assert.rejects(
    link.command("survey start 1000 -100 153.02500"),
    (e) => e instanceof TimeoutError && e.executionUnknown,
  );
  assert.deepEqual(
    transport.frames.map((f) => f.type),
    [T.HELLO, T.INFO, T.INFO, T.AUTH, T.CMD],
  );
  assert.equal(transport.frames.filter((f) => f.type === T.CMD).length, 1);
});

test("AUTH timeout and refusals are not retried; disconnect rejects pending request", async () => {
  const transport = new MockTransport((frame, p) => {
    if (frame.type === T.HELLO) p.answer(frame, hello(0));
    if (frame.type === T.INFO) p.answer(frame, new Uint8Array(), 5);
  });
  const link = new Link(transport, options);
  await assert.rejects(
    link.hello({ pin: "1234" }),
    (e) => e instanceof TimeoutError && e.executionUnknown,
  );
  assert.equal(transport.frames.filter((f) => f.type === T.AUTH).length, 1);
  transport.handler = (frame, p) =>
    p.answer(frame, text("synthetic refusal"), 9);
  await assert.rejects(
    link.command("synthetic"),
    (e) => e instanceof RadioError && e.status === 9,
  );
  transport.handler = (_frame, p) => {
    setTimeout(() => p.close(), 1);
  };
  await assert.rejects(link.ok(T.INFO), DisconnectedError);
});

test("CMD/MORE stays single-flight across UI polling; text can split a UTF-8 character", async () => {
  const euro = text("€");
  const transport = new MockTransport((frame, p) => {
    if (frame.type === T.CMD)
      p.answer(frame, join(Uint8Array.of(1), euro.slice(0, 1)));
    else if (frame.type === T.MORE)
      p.answer(frame, join(Uint8Array.of(0), euro.slice(1)));
    else if (frame.type === T.UI)
      p.answer(frame, join(Uint8Array.of(0), text("st scr=Home")));
  });
  const link = new Link(transport, options);
  const result = await Promise.all([link.command("read"), link.uiText(2)]);
  assert.deepEqual(result, ["€", "st scr=Home"]);
  assert.deepEqual(
    transport.frames.map((f) => f.type),
    [T.CMD, T.MORE, T.UI],
  );
});

test("continuation timeout is not retried; malformed and unbounded text are rejected", async () => {
  const transport = new MockTransport((f, p) => {
    if (f.type === T.CMD) p.answer(f, Uint8Array.of(1, 65));
  });
  const link = new Link(transport, options);
  await assert.rejects(link.command("read"), TimeoutError);
  assert.equal(transport.frames.filter((f) => f.type === T.MORE).length, 1);
  transport.handler = (f, p) => p.answer(f, Uint8Array.of(2));
  await assert.rejects(link.command("read"), /continuation/);
  transport.handler = (f, p) => p.answer(f, Uint8Array.of(1, 65));
  await assert.rejects(link.command("read", { maxBytes: 2 }), /size limit/);
  await assert.rejects(link.command("read", { maxChunks: 2 }), /Too many/);
});

test("large record chunking verifies total and progress; WRITE timeout exposes confirmed offset", async () => {
  const record = new Uint8Array(424).map((_, i) => i % 255);
  const transport = new MockTransport((f, p) => {
    const offset = f.payload[3] | (f.payload[4] << 8);
    p.answer(f, join(le16(record.length), record.slice(offset, offset + 200)));
  });
  const link = new Link(transport, options);
  assert.deepEqual(await link.read(WHAT.SETTINGS), record);
  assert.equal(transport.frames.length, 3);
  transport.handler = (f, p) => p.answer(f, le16(424));
  await assert.rejects(link.read(WHAT.SETTINGS), /progress/);
  let n = 0;
  transport.handler = (f, p) =>
    p.answer(f, join(le16(++n === 1 ? 424 : 425), new Uint8Array(200)));
  await assert.rejects(link.read(WHAT.SETTINGS), /changed size/);
  n = 0;
  transport.handler = (f, p) => {
    if (++n === 1) p.answer(f);
  };
  await assert.rejects(
    link.write(WHAT.SETTINGS, 0, record),
    (e) =>
      e instanceof TimeoutError &&
      e.confirmedBytes === 200 &&
      e.executionUnknown,
  );
  assert.equal(n, 2);
});

test("whole record reads and writes validate index, length and count", async () => {
  const transport = new MockTransport((f, p) =>
    p.answer(f, join(le16(6), le16(5), Uint8Array.of(2, 7, 8))),
  );
  const link = new Link(transport, options);
  assert.deepEqual(await link.read(WHAT.CHANNEL, 5), Uint8Array.of(7, 8));
  await assert.rejects(link.read(WHAT.CHANNEL, 4), /Unexpected/);
  transport.handler = (f, p) => p.answer(f, Uint8Array.of(1));
  await link.write(WHAT.CHANNEL, 5, Uint8Array.of(7, 8));
  assert.equal(transport.frames.at(-1).type, T.WRITE_MANY);
  transport.handler = (f, p) => p.answer(f, Uint8Array.of(0));
  await assert.rejects(
    link.write(WHAT.CHANNEL, 5, Uint8Array.of(7, 8)),
    /count mismatch/,
  );
});

test("exclusive operation blocks queued reads and clears session; failed queue item does not poison queue", async () => {
  const transport = new MockTransport((f, p) => p.answer(f, Uint8Array.of(9)));
  const link = new Link(transport, options);
  link.session = { authorised: true };
  let release, entered;
  const start = new Promise((resolve) => {
    entered = resolve;
  });
  const exclusive = link.exclusive(async (port) => {
    assert.equal(port, transport);
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  const pending = link.ok(T.INFO);
  await start;
  assert.equal(transport.frames.length, 0);
  release();
  await exclusive;
  assert.equal(link.session, null);
  assert.deepEqual(await pending, Uint8Array.of(9));
  await assert.rejects(
    link.exclusive(() => {
      throw new Error("synthetic");
    }),
    /synthetic/,
  );
  assert.deepEqual(await link.ok(T.INFO), Uint8Array.of(9));
  await link.close();
  await assert.rejects(link.ok(T.INFO), DisconnectedError);
});

test("sequence wraps and a timed-out partial frame cannot corrupt the next complete reply", async () => {
  let count = 0;
  const transport = new MockTransport((f, p) => {
    if (++count === 1)
      p.q.push(
        encodeFrame(f.type | 128, f.seq, Uint8Array.of(0, 1)).slice(0, 3),
      );
    else p.answer(f, Uint8Array.of(2));
  });
  const link = new Link(transport, options);
  link.seq = 254;
  await assert.rejects(link.ok(T.INFO), TimeoutError);
  assert.deepEqual(await link.ok(T.INFO), Uint8Array.of(2));
  assert.deepEqual(
    transport.frames.map((f) => f.seq),
    [255, 0],
  );
});

test("caller mutation cannot change a queued payload and unknown events do not steal a response", async () => {
  let release;
  const transport = new MockTransport((f, p) => {
    p.q.push(encodeFrame(T.EVENT, 3, Uint8Array.of(9)));
    p.answer(f, f.payload);
  });
  const events = [],
    link = new Link(transport, {
      ...options,
      onEvent: (event) => events.push(event),
    });
  const lock = link.exclusive(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const data = Uint8Array.of(5),
    queued = link.ok(T.STATE, data);
  data[0] = 99;
  release();
  await lock;
  assert.deepEqual(await queued, Uint8Array.of(5));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, T.EVENT);
});

test("empty record write occurs once and complete UI selectors include radio diagnostics", async () => {
  const transport = new MockTransport((f, p) =>
    p.answer(f, f.type === T.UI ? Uint8Array.of(0) : new Uint8Array()),
  );
  const link = new Link(transport, options);
  await link.write(WHAT.SETTINGS, 0, new Uint8Array());
  assert.equal(transport.frames.length, 1);
  assert.equal(transport.frames[0].payload.length, 7);
  assert.equal(await link.uiText(4), "");
  assert.deepEqual(transport.frames.at(-1).payload, Uint8Array.of(4));
});

test("framed stream delivers unsolicited frames before and after replies and keeps a single reader", async () => {
  const events = [], stream = [];
  const transport = new MockTransport((f, p) => {
    p.q.push(join(
      encodeFrame(T.AUDIO_DATA, 0, Uint8Array.of(1, 0, 255, 0)),
      encodeFrame(f.type | 128, f.seq, Uint8Array.of(0)),
      encodeFrame(T.AUDIO_DATA, 0, Uint8Array.of(2, 0, 255, 0)),
    ));
  });
  const link = new Link(transport, { ...options, onEvent: (f) => events.push(f) });
  let scoped;
  await link.streamSession(async (wire) => {
    scoped = wire;
    await wire.ok(T.AUDIO, Uint8Array.of(1));
    const polling = wire.poll({ timeoutMs: 10 });
    await assert.rejects(wire.ok(T.INFO), /already has a reader/);
    await polling;
  }, { onEvent: (f) => stream.push(f) });
  assert.equal(events.length, 2); assert.equal(stream.length, 2);
  await assert.rejects(scoped.poll(), /ended/);
  await link.ok(T.INFO);
  assert.equal(events.length, 4); assert.equal(stream.length, 2, "scoped callback was removed");
});

test("read-only SPI timeout has no unknown mutation outcome", async () => {
  const link = new Link(new MockTransport(), options);
  await assert.rejects(link.ok(T.DATA_READ, Uint8Array.of(0)), (e) => e instanceof TimeoutError && !e.executionUnknown);
});
