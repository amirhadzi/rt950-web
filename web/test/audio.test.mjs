import test from "node:test";
import assert from "node:assert/strict";
import { AudioCapture, AudioMonitor, decodeMuLaw } from "../js/audio.mjs";
import {
  Link,
  TYPES as T,
  FrameDecoder,
  encodeFrame,
  join,
  le16,
  le32,
  DisconnectedError,
} from "../js/protocol.mjs";
import { ByteQueue } from "../js/transports.mjs";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (s) => new TextEncoder().encode(s);
const string = (s) => join(Uint8Array.of(s.length), text(s));
const payload = (seq, code = 0xff, slot = 0, flags = 1) =>
  join(le16(seq), Uint8Array.of(slot, flags), new Uint8Array(192).fill(code));
const hello = (auth = 1) =>
  join(Uint8Array.of(1, 0, auth), string("0.9.9"), Uint8Array.of(65, 2, 3, 3));
const info = () =>
  join(
    string("0.9.9"),
    le16(0),
    le16(0),
    Uint8Array.of(0),
    le16(424),
    Uint8Array.of(0),
    string("TEST"),
  );
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await delay(2);
  }
  assert.fail("condition did not become true");
}
class MockTransport {
  kind = "serial";
  baudRate = 115200;
  slow = false;
  q = new ByteQueue();
  frames = [];
  rates = [];
  decoder = new FrameDecoder();
  requestedRate = 115200;
  async write(data) {
    if (this.closed) throw new DisconnectedError();
    if (data.length === 1 && data[0] === 3) return;
    for (const frame of this.decoder.push(data)) {
      this.frames.push(frame);
      if (await this.handle?.(frame, this)) continue;
      if (frame.type === T.HELLO) this.answer(frame, hello());
      else if (frame.type === T.INFO) this.answer(frame, info());
      else if (frame.type === T.AUTH) this.answer(frame);
      else if (frame.type === T.BAUD) {
        this.requestedRate = new DataView(frame.payload.buffer).getUint32(
          0,
          true,
        );
        this.answer(frame);
      } else if (frame.type === T.AUDIO)
        this.answer(frame, join(le16(12000), le16(192)));
      else this.answer(frame);
    }
  }
  answer(f, data = new Uint8Array(), status = 0, suffix = new Uint8Array()) {
    this.q.push(
      join(
        encodeFrame(f.type | 128, f.seq, join(Uint8Array.of(status), data)),
        suffix,
      ),
    );
  }
  audio(p) {
    this.q.push(encodeFrame(T.AUDIO_DATA, 0, p));
  }
  read(o) {
    return this.q.read(o);
  }
  discardInput() {
    this.q.clear();
  }
  async setBaudRate(rate) {
    this.rates.push(rate);
    await this.setRate?.(rate);
    this.baudRate = rate;
    this.q.clear();
  }
  async close() {
    this.closed = true;
    this.q.fail();
  }
}
function context(options = {}) {
  return {
    currentTime: 1,
    destination: {},
    resumed: 0,
    closed: 0,
    scheduled: [],
    resume() {
      this.resumed++;
      return options.resume?.() ?? Promise.resolve();
    },
    async close() {
      this.closed++;
    },
    createBuffer(_, length, rate) {
      return {
        duration: length / rate,
        data: new Float32Array(length),
        getChannelData() {
          return this.data;
        },
      };
    },
    createBufferSource() {
      const parent = this;
      return {
        connect() {},
        disconnect() {},
        stop() {},
        start(at) {
          parent.scheduled.push({ at, data: this.buffer.data });
        },
      };
    },
  };
}
function setup(options = {}) {
  const transport = new MockTransport();
  const link = new Link(transport, {
    timeoutMs: 15,
    handshakeTimeoutMs: 10,
    wakeDelayMs: 0,
    sleep: async () => {},
    ...options.link,
  });
  const radio = { transport, link, hello: { caps: 2, authorised: true } };
  const ctx = context(options.context);
  const errors = [],
    updates = [];
  const monitor = new AudioMonitor(radio, {
    contextFactory: () => ctx,
    onError: (e) => errors.push(e),
    onUpdate: (s) => updates.push(s),
    ...options.monitor,
  });
  return { transport, link, radio, ctx, monitor, errors, updates };
}

test("mu-law matches G.711 endpoints and exact mono PCM WAV header", () => {
  assert.deepEqual(
    [...decodeMuLaw(Uint8Array.of(0, 0x80, 0x7f, 0xff, 0xfe, 0x7e))],
    [-32124, 32124, 0, 0, 8, -8],
  );
  const c = new AudioCapture();
  assert.equal(c.wavBytes(), null);
  c.accept(payload(8, 0x80));
  const wav = c.wavBytes(),
    v = new DataView(wav.buffer);
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), "RIFF");
  assert.equal(new TextDecoder().decode(wav.slice(8, 16)), "WAVEfmt ");
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(v.getUint32(24, true), 12000);
  assert.equal(v.getUint32(28, true), 24000);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getUint32(40, true), 384);
  assert.equal(v.getInt16(44, true), 32124);
});

test("capture handles wrap, duplicate/stale packets, wire gaps, quiet keepalives and malformed lengths", () => {
  const c = new AudioCapture();
  c.accept(payload(65534));
  c.accept(payload(0, 0x80));
  c.accept(payload(0));
  c.accept(payload(65535));
  c.accept(join(le16(1), Uint8Array.of(255, 0)));
  c.accept(new Uint8Array(5));
  c.accept(null);
  assert.equal(c.stats.blocks, 2);
  assert.equal(c.stats.lost, 1);
  assert.equal(c.stats.keepalives, 1);
  assert.equal(c.stats.invalid, 2);
  assert.equal(c.stats.source, "Quiet");
  assert.equal(c.stats.durationSeconds, (192 * 3 + 62 * 192) / 12000);
  assert.equal(c.stats.durationApproximate, true);
  assert.ok(
    c
      .wavBytes()
      .slice(44 + 384, 44 + 768)
      .every((x) => x === 0),
  );
});

test("recording is bounded to five minutes without losing monitor counters", () => {
  for (const bad of [0, -1, NaN, Infinity, 301])
    assert.throws(() => new AudioCapture(bad));
  const c = new AudioCapture(0.02);
  c.accept(payload(0));
  c.accept(payload(1));
  c.accept(payload(2));
  assert.equal(c.stats.durationSeconds, 0.02);
  assert.equal(c.stats.blocks, 3);
  assert.equal(c.wavBytes().length, 44 + 480);
  assert.equal(c.stats.captureFull, true);
});

test("audio starts in gesture, owns LINK exclusively, preserves trailing audio and restores baud", async () => {
  const { monitor, transport, link, radio, ctx } = setup();
  transport.handle = (f, t) => {
    if (f.type === T.AUDIO && f.payload[0] === 1) {
      t.answer(
        f,
        join(le16(12000), le16(192)),
        0,
        encodeFrame(T.AUDIO_DATA, 0, payload(0, 0x80)),
      );
      return true;
    }
  };
  const starting = monitor.start();
  assert.equal(ctx.resumed, 1, "resume precedes the queued serial work");
  assert.equal(transport.frames.length, 0);
  await starting;
  assert.equal(monitor.stats.blocks, 1, "audio following the ACK is delivered");
  const pendingInfo = link.readInfo();
  const before = transport.frames.filter((x) => x.type === T.INFO).length;
  transport.audio(payload(1, 0x80, 2));
  await until(() => ctx.scheduled.length === 1);
  assert.equal(monitor.stats.source, "Slot C");
  assert.equal(
    transport.frames.filter((x) => x.type === T.INFO).length,
    before,
    "normal polling stays queued",
  );
  await monitor.stop();
  await pendingInfo;
  assert.deepEqual(transport.rates, [230400, 115200]);
  assert.equal(transport.baudRate, 115200);
  assert.equal(monitor.stats.state, "idle");
  assert.equal(ctx.closed, 1);
  assert.equal(radio.hello.authorised, true);
  assert.equal(link.session.authorised, true);
  assert.equal(
    transport.frames.filter((x) => x.type === T.AUDIO).at(-1).payload[0],
    0,
  );
  assert.ok(monitor.wavBytes());
  assert.ok(
    transport.frames.every((x) =>
      [T.AUDIO, T.BAUD, T.HELLO, T.INFO].includes(x.type),
    ),
    "no keys, TX or configuration writes",
  );
});

test("an already fast session stays at its original rate and preserves PIN reconnect arguments", async () => {
  const { monitor, transport } = setup({ monitor: { pin: "1234" } });
  transport.baudRate = 460800;
  transport.handle = (f, t) => {
    if (f.type === T.HELLO) {
      t.answer(f, hello(0));
      return true;
    }
  };
  await monitor.start();
  await monitor.stop();
  assert.deepEqual(transport.rates, []);
  assert.ok(
    transport.frames.some(
      (x) =>
        x.type === T.AUTH && new TextDecoder().decode(x.payload) === "1234",
    ),
  );
});

test("BLE and unsupported radios are rejected before context creation or any wire mutation", async () => {
  for (const type of ["ble", "no-capability"]) {
    const { monitor, transport, radio, ctx } = setup();
    if (type === "ble") transport.kind = "ble";
    else radio.hello.caps = 0;
    await assert.rejects(monitor.start(), /USB radio/);
    assert.equal(ctx.resumed, 0);
    assert.equal(transport.frames.length, 0);
    assert.deepEqual(transport.rates, []);
  }
});

test("stop cancels blocked AudioContext startup without hanging or changing the radio", async () => {
  const gate = deferred();
  const { monitor, transport, ctx } = setup({
    context: { resume: () => gate.promise },
  });
  const start = monitor.start();
  await monitor.stop();
  await start;
  assert.equal(ctx.closed, 1);
  assert.equal(transport.frames.length, 0);
  assert.equal(monitor.stats.state, "idle");
  gate.resolve();
});

test("stop during a baud reopen waits and restores the original rate before releasing controls", async () => {
  const gate = deferred();
  const { monitor, transport, ctx } = setup();
  transport.setRate = (r) => (r === 230400 ? gate.promise : undefined);
  const start = monitor.start();
  await until(() => transport.rates.length === 1);
  let stopped = false;
  const stop = monitor.stop().then(() => {
    stopped = true;
  });
  await delay(2);
  assert.equal(stopped, false);
  gate.resolve();
  await start;
  await stop;
  assert.deepEqual(transport.rates, [230400, 115200]);
  assert.ok(transport.frames.every((x) => x.type !== T.AUDIO));
  assert.equal(ctx.closed, 1);
});

test("unsupported audio format fails startup and explicitly stops/restores the session", async () => {
  const { monitor, transport, ctx } = setup();
  transport.handle = (f, t) => {
    if (f.type === T.AUDIO && f.payload[0] === 1) {
      t.answer(f, join(le16(8000), le16(192)));
      return true;
    }
  };
  await assert.rejects(monitor.start(), /Unsupported receive/);
  await until(() => monitor.stats.state === "idle");
  assert.equal(transport.baudRate, 115200);
  assert.equal(ctx.closed, 1);
  assert.equal(monitor.stats.reconnectRequired, false);
});

test("failed speed proof probes current rate then fallback and does not leave the port fast", async () => {
  const { monitor, transport, ctx } = setup();
  transport.handle = (f) => f.type === T.HELLO && transport.baudRate === 230400;
  await assert.rejects(monitor.start(), /No answer/);
  await until(() => monitor.stats.state === "idle");
  assert.equal(transport.baudRate, 115200);
  assert.equal(monitor.stats.reconnectRequired, false);
  assert.equal(ctx.closed, 1);
});

test("disconnect stops playback, keeps bounded recording and requires reconnect", async () => {
  const { monitor, transport, ctx, errors } = setup();
  await monitor.start();
  transport.audio(payload(5));
  await until(() => monitor.stats.blocks === 1);
  transport.closed = true;
  transport.q.fail(new DisconnectedError());
  await until(() => monitor.stats.state === "idle");
  assert.equal(monitor.stats.reconnectRequired, true);
  assert.equal(ctx.closed, 1);
  assert.equal(errors.length, 1);
  assert.ok(monitor.wavBytes());
});

test("lease renewal runs during stream polling and no-data timeout cannot silently stay listening", async () => {
  let now = 0;
  const { monitor, transport, ctx, errors } = setup({
    link: { now: () => now },
  });
  await monitor.start();
  now = 3100;
  transport.audio(payload(0));
  await until(
    () =>
      transport.frames.filter((f) => f.type === T.AUDIO && f.payload[0] === 1)
        .length === 2,
  );
  now = 10000;
  transport.q.push(Uint8Array.of(0));
  await until(() => monitor.stats.state === "idle");
  assert.match(errors[0].message, /stream stopped/);
  assert.equal(ctx.closed, 1);
  assert.equal(transport.baudRate, 115200);
});

test("close is idempotent, stops the stream and prevents later recording", async () => {
  const { monitor, ctx } = setup();
  await monitor.start();
  await Promise.all([monitor.close(), monitor.stop()]);
  await monitor.close();
  assert.equal(ctx.closed, 1);
  await assert.rejects(monitor.start(), /closed/);
});

test("demo plays a locally generated tone and offers bounded WAV without touching a transport", async () => {
  const { DemoAudioMonitor } = await import("../js/audio.mjs");
  let now = 0,
    starts = 0,
    stops = 0;
  const ctx = context();
  ctx.createGain = () => ({
    gain: { value: 0 },
    connect() {},
    disconnect() {},
  });
  ctx.createOscillator = () => ({
    frequency: { value: 0 },
    connect() {},
    disconnect() {},
    start() {
      starts++;
    },
    stop() {
      stops++;
    },
  });
  const demo = new DemoAudioMonitor(null, {
    contextFactory: () => ctx,
    now: () => now,
    limitSeconds: 0.02,
  });
  const starting = demo.start();
  assert.equal(ctx.resumed, 1);
  await starting;
  assert.equal(demo.wireBusy, false);
  assert.equal(demo.stats.demo, true);
  assert.equal(demo.stats.source, "Demo tone");
  now = 1000;
  await demo.stop();
  assert.equal(starts, 1);
  assert.equal(stops, 1);
  assert.equal(ctx.closed, 1);
  assert.equal(demo.wavBytes().length, 44 + 480);
  assert.ok(
    demo
      .wavBytes()
      .slice(44)
      .some((x) => x !== 0),
  );
  await demo.close();
  await assert.rejects(demo.start(), /closed/);
});

test("demo context startup can also be stopped before permission resolves", async () => {
  const { DemoAudioMonitor } = await import("../js/audio.mjs");
  const gate = deferred(),
    ctx = context({ resume: () => gate.promise });
  const demo = new DemoAudioMonitor(null, { contextFactory: () => ctx });
  const start = demo.start();
  await demo.stop();
  await start;
  assert.equal(ctx.closed, 1);
  assert.equal(demo.stats.state, "idle");
  gate.resolve();
});

test("AudioContext rejection closes it and sends no radio requests", async () => {
  const { monitor, transport, ctx } = setup({
    context: { resume: () => Promise.reject(new Error("playback denied")) },
  });
  await assert.rejects(monitor.start(), /playback denied/);
  await until(() => monitor.stats.state === "idle");
  assert.equal(ctx.closed, 1);
  assert.equal(transport.frames.length, 0);
});

test("a lost stop acknowledgement is recovered by fresh HELLO and explicit stop", async () => {
  const { monitor, transport } = setup();
  await monitor.start();
  let dropped = false;
  transport.handle = (f) => {
    if (f.type === T.AUDIO && f.payload[0] === 0 && !dropped) {
      dropped = true;
      return true;
    }
  };
  await monitor.stop();
  assert.equal(dropped, true);
  assert.equal(monitor.stats.reconnectRequired, false);
  assert.equal(transport.baudRate, 115200);
  assert.equal(transport.frames.at(-1).type, T.AUDIO);
  assert.equal(transport.frames.at(-1).payload[0], 0);
});
