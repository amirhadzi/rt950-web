import test from "node:test";
import assert from "node:assert/strict";
import {
  FirmwareFlasher,
  prepareUpdate,
  bootFrame,
  bootReply,
  bootCrc16,
  uidText,
  FlashError,
} from "../js/flasher.mjs";
import { parseFirmware, parseBackup } from "../js/firmware.mjs";
import { crc32 } from "../js/zip.mjs";
import {
  firmware,
  backupArchive,
  spiBackup,
  packageParts,
  UID,
  UID_BYTES,
} from "./firmware-fixtures.mjs";
import { Link, FrameDecoder, encodeFrame } from "../js/protocol.mjs";
const enc = new TextEncoder();
class Rig {
  constructor(options = {}) {
    this.options = options;
    this.time = 0;
    this.kind = "serial";
    this.queue = [];
    this.commands = [];
    this.operations = [];
    this.spi = new Uint8Array(2 * 1024 * 1024).fill(255);
    this.layout = options.layout ?? 3;
    this.uid = UID_BYTES;
    this.blocks = [];
    this.stamped = false;
    this.exclusiveActive = false;
  }
  async discardInput() {
    this.queue = [];
  }
  async setBaudRate(rate) {
    assert.equal(rate, 115200);
  }
  async write(b) {
    if (b[0] !== 0xaa) return;
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength),
      cmd = b[1],
      seq = d.getUint16(2),
      length = d.getUint16(4),
      payload = b.slice(6, 6 + length);
    assert.equal(
      bootCrc16(b.subarray(1, b.length - 3)),
      d.getUint16(b.length - 3),
    );
    this.commands.push([cmd, seq, payload]);
    if (this.options.disconnect && cmd === 3) {
      const e = new Error("Cable disconnected");
      e.name = "DisconnectedError";
      throw e;
    }
    let result = this.options.failedBlock === seq && cmd === 3 ? 0xe3 : 6;
    if (cmd === 3 && result === 6) this.blocks[seq] = payload;
    if (this.options.noEnd && cmd === 0x45) return;
    const reply = Uint8Array.of(0xaa, cmd, 0, result, 0, 0, 0, 0, 0x55),
      crc = bootCrc16(reply.subarray(1, 6));
    reply[6] = crc >>> 8;
    reply[7] = crc & 255;
    if (this.options.badBootCrc && cmd === 3) reply[6] ^= 1;
    if (this.options.wrongReply && cmd === 3) reply[1] = 0x42;
    this.queue.push(reply);
  }
  async read({ timeoutMs }) {
    if (this.queue.length) return this.queue.shift();
    this.time += timeoutMs;
    return new Uint8Array();
  }
  link() {
    const rig = this;
    return {
      async exclusive(callback) {
        assert.equal(rig.exclusiveActive, false);
        rig.exclusiveActive = true;
        try {
          return await callback(rig);
        } finally {
          rig.exclusiveActive = false;
        }
      },
      async hello() {
        const version = enc.encode("0.9.9");
        return {
          raw: Uint8Array.of(
            1,
            240,
            1,
            version.length,
            ...version,
            rig.options.buildFlags ?? 0x40,
            4,
            3,
            rig.layout,
            0,
            0,
            0,
            0,
          ),
        };
      },
      async uiText(what = 2) {
        return what === 4
          ? `firmware version=0.9.9 build=${rig.stamped ? (rig.options.postStampBuild ?? "0123456789abcdef") : (rig.options.runningBuild ?? "0123456789abcdef")} official=0 tx=0 bench=0 dry=0`
          : `st scr=Home act=A keyed=${rig.options.keyed ?? "-"} remote=0 mode=off xb=0`;
      },
      async command(text) {
        assert.equal(text, "survey");
        return JSON.stringify({
          schema: "rt950.survey.v1",
          running: rig.options.survey ? 1 : 0,
        });
      },
      async ok(type, payload) {
        if (type === 2) {
          const version = enc.encode("0.9.9");
          return Uint8Array.of(
            version.length,
            ...version,
            ...new Uint8Array(8),
            0,
            rig.options.buildFlags ?? 0x40,
            ...rig.uid,
            3,
            rig.layout,
          );
        }
        if (type === 0x61 && payload[0] === 0) {
          const n = payload[5],
            b = new Uint8Array(n).fill(255);
          if (rig.options.markFrom) {
            const d = new DataView(b.buffer);
            b.fill(0, 0, 16);
            d.setUint32(0, 0x564d5246, true);
            d.setUint16(4, rig.options.markFrom, true);
            d.setUint32(12, crc32(b.subarray(0, 12)), true);
          }
          return b;
        }
        throw Error("Unexpected LINK ok");
      },
      async request(type, payload) {
        const op = payload[0],
          d = new DataView(
            payload.buffer,
            payload.byteOffset,
            payload.byteLength,
          );
        rig.operations.push([type, payload.slice()]);
        if (rig.options.busy && type === 0x62)
          return { status: 7, data: new Uint8Array() };
        if (type === 0x62) {
          if (op === 0) {
            const a = d.getUint32(1, true);
            rig.spi.fill(255, a, a + 4096);
          }
          if (op === 1) {
            const a = d.getUint32(1, true);
            assert.ok(payload.length <= 69);
            assert.equal(
              Math.floor(a / 256),
              Math.floor((a + payload.length - 6) / 256),
            );
            rig.spi.set(payload.subarray(5), a);
          }
          if (op === 2) {
            assert.deepEqual([...payload], [2, 3, 0]);
            rig.stamped = true;
            rig.layout = 3;
          }
          return { status: 0, data: new Uint8Array() };
        }
        if (type === 0x61 && op === 1) {
          const a = d.getUint32(1, true),
            len = d.getUint32(5, true),
            out = new Uint8Array(4);
          new DataView(out.buffer).setUint32(
            0,
            crc32(rig.spi.subarray(a, a + len)) ^
              (rig.options.badSpiCrc ? 1 : 0),
            true,
          );
          return { status: 0, data: out };
        }
        throw Error("Unexpected LINK request");
      },
    };
  }
  flasher() {
    return new FirmwareFlasher({
      linkFactory: async () => this.link(),
      now: () => this.time,
      sleep: async (ms) => {
        this.time += ms;
      },
      bootTimeoutMs: 500,
      startTimeoutMs: 1000,
    });
  }
}
async function ready(
  rig = new Rig(),
  { backup, allowUnsigned = true, sameRadioConfirmed = true, kind = "rx" } = {},
) {
  const parts = packageParts();
  parts.manifest.kind = kind;
  const f = await parseFirmware(firmware(parts)),
    b = backup ?? (await parseBackup(backupArchive(), "test.fbin")),
    link = rig.link();
  const preflight = await prepareUpdate({
    transport: rig,
    link,
    firmware: f,
    backup: b,
    allowUnsigned,
    sameRadioConfirmed,
  });
  return {
    rig,
    transport: rig,
    link,
    firmware: f,
    backup: b,
    preflight,
    confirmInstall: true,
  };
}
test("exact bootloader frame/CRC and UID wire encodings", () => {
  assert.equal(uidText(UID_BYTES), UID);
  assert.equal(bootCrc16(enc.encode("123456789")), 0x31c3);
  // Independently checked against pinned flash.py frame(CMD_PROBE).
  assert.deepEqual(
    [...bootFrame(0x42)],
    [0xaa, 0x42, 0, 0, 0, 0, 0x55, 0xeb, 0x55],
  );
  assert.equal(bootReply(Uint8Array.of(0xaa, 3, 0, 6, 0, 0, 0, 0, 0x55)), null);
});
test("complete MCU plus SPI erase/program/readback/stamp/reconnect succeeds", async () => {
  const opts = await ready(),
    progress = [];
  const result = await opts.rig
    .flasher()
    .install({ ...opts, onProgress: (p) => progress.push(p) });
  assert.equal(result.complete, true);
  assert.equal(result.partsVerified, 1);
  assert.equal(opts.rig.stamped, true);
  assert.deepEqual(Buffer.concat(opts.rig.blocks), packageParts().btf);
  assert.deepEqual(
    opts.rig.spi.subarray(0x90000, 0x90000 + packageParts().part.length),
    packageParts().part,
  );
  assert.equal(
    opts.rig.operations.filter(([t, p]) => t === 0x61 && p[0] === 1).length,
    2,
    "readback before and after stamp",
  );
  assert.equal(progress.at(-1).stage, "complete");
  assert.ok(
    progress
      .filter((p) => ["mcu", "spi", "stamp"].includes(p.stage))
      .every((p) => p.canCancel === false),
  );
});
test("tx-144 update requires ordinary transmit capability without bench capability", async () => {
  const opts = await ready(new Rig({ buildFlags: 0x41 }), { kind: "tx-144" });
  const result = await opts.rig.flasher().install(opts);
  assert.equal(result.complete, true);
  assert.equal(result.partsVerified, 1);
  assert.equal(opts.rig.stamped, true);
  for (const [buildFlags, expected] of [
    [0x40, /Running transmit capability/],
    [0xc1, /Running bench capability/],
  ]) {
    const bad = await ready(new Rig({ buildFlags }), { kind: "tx-144" });
    await assert.rejects(bad.rig.flasher().install(bad), expected);
    assert.equal(bad.rig.stamped, false);
    assert(!bad.rig.operations.some(([type]) => type === 0x62), "mismatch cannot write SPI assets");
  }
});
test("missing backup, unsigned acknowledgement, BLE, wrong UID and initial layout refuse before writes", async () => {
  const rig = new Rig(),
    f = await parseFirmware(firmware()),
    b = await parseBackup(backupArchive());
  const opts = {
    transport: rig,
    link: rig.link(),
    firmware: f,
    backup: b,
    allowUnsigned: true,
    sameRadioConfirmed: true,
  };
  for (const patch of [
    { backup: null },
    { allowUnsigned: false },
    { sameRadioConfirmed: false },
    { transport: { kind: "ble" } },
  ])
    await assert.rejects(prepareUpdate({ ...opts, ...patch }));
  rig.uid = new Uint8Array(12).fill(77);
  await assert.rejects(prepareUpdate(opts), /UID/);
  rig.uid = UID_BYTES;
  rig.layout = 1;
  await assert.rejects(prepareUpdate(opts), /layout 3/);
  assert.equal(rig.commands.length, 0);
});
test("raw backup requires ownership acknowledgement and reports unverified identity", async () => {
  const opts = await ready(new Rig(), {
    backup: await parseBackup(spiBackup()),
  });
  assert.match(opts.preflight.warnings.join(" "), /operator-confirmed/);
  await assert.rejects(
    opts.rig.flasher().install({ ...opts, confirmInstall: false }),
    /Install action/,
  );
  await assert.rejects(
    opts.rig.flasher().install({ ...opts, preflight: { ...opts.preflight } }),
    /preflight/,
  );
});
test("changed radio after preflight refuses before bootloader commands", async () => {
  const opts = await ready();
  opts.rig.uid = new Uint8Array(12).fill(3);
  await assert.rejects(
    opts.rig.flasher().install(opts),
    (e) => e instanceof FlashError && !e.wrote && /UID|changed/.test(e.message),
  );
  assert.equal(opts.rig.commands.length, 0);
});
test("keyed radio or active survey is refused; state is checked again after preflight", async () => {
  for (const options of [{ keyed: "A" }, { keyed: "HF" }, { survey: true }]) {
    const rig = new Rig(options);
    await assert.rejects(ready(rig), /PTT|survey/);
    assert.equal(rig.commands.length, 0);
  }
  const a = await ready();
  a.rig.options.survey = true;
  await assert.rejects(
    a.rig.flasher().install(a),
    (e) => !e.wrote && /survey/.test(e.message),
  );
  assert.equal(a.rig.commands.length, 0);
  const b = await ready();
  b.rig.options.keyed = "A";
  await assert.rejects(
    b.rig.flasher().install(b),
    (e) => !e.wrote && /PTT/.test(e.message),
  );
  assert.equal(b.rig.commands.length, 0);
});
test("partial write, invalid boot CRC, wrong reply, disconnect, busy timeout or bad SPI readback never succeeds", async () => {
  for (const option of [
    { failedBlock: 1 },
    { badBootCrc: true },
    { wrongReply: true },
    { disconnect: true },
    { busy: true },
    { badSpiCrc: true },
  ]) {
    const opts = await ready(new Rig(option)),
      progress = [];
    await assert.rejects(
      opts.rig
        .flasher()
        .install({ ...opts, onProgress: (p) => progress.push(p) }),
      (e) => e instanceof FlashError && e.wrote,
    );
    assert.equal(
      progress.some((p) => p.stage === "complete"),
      false,
    );
    assert.equal(opts.rig.stamped, false);
  }
});
test("same-version wrong MCU build blocks all SPI writes; post-stamp build mismatch is incomplete", async () => {
  const a = await ready(
      new Rig({ runningBuild: "old0123456789abc", noEnd: true }),
    ),
    progress = [];
  await assert.rejects(
    a.rig.flasher().install({ ...a, onProgress: (p) => progress.push(p) }),
    (e) => e.wrote && /build ID/.test(e.message),
  );
  assert.equal(a.rig.operations.length, 0);
  assert.equal(a.rig.stamped, false);
  assert.ok(!progress.some((p) => p.stage === "complete"));
  const b = await ready(new Rig({ postStampBuild: "other0123456789a" }));
  await assert.rejects(
    b.rig.flasher().install(b),
    (e) => e.wrote && /build ID/.test(e.message),
  );
  assert.equal(b.rig.stamped, true);
});
test("cancellation is accepted before writes and ignored after the protected write boundary", async () => {
  const a = await ready(),
    cancel = new AbortController();
  cancel.abort();
  await assert.rejects(
    a.rig.flasher().install({ ...a, signal: cancel.signal }),
    (e) => !e.wrote,
  );
  assert.equal(a.rig.commands.length, 0);
  const b = await ready(),
    late = new AbortController();
  const result = await b.rig.flasher().install({
    ...b,
    signal: late.signal,
    onProgress: (p) => {
      if (p.stage === "mcu") late.abort();
    },
  });
  assert.equal(result.complete, true);
});
test("interrupted layout3 asset update can resume; unrelated migration is refused", async () => {
  const opts = await ready(new Rig({ layout: 255, markFrom: 3 }));
  assert.equal(opts.preflight.identity.recoveredParts, true);
  assert.equal((await opts.rig.flasher().install(opts)).complete, true);
  await assert.rejects(
    ready(new Rig({ layout: 255, markFrom: 2 })),
    /layout 3/,
  );
});

test("complete update uses the real LINK framing and exclusive transport implementation", async () => {
  class WireRig extends Rig {
    constructor() {
      super();
      this.decoder = new FrameDecoder();
    }
    async write(b) {
      if (b[0] === 0xaa) return super.write(b);
      for (const f of this.decoder.push(b)) {
        let status = 0,
          data = new Uint8Array();
        if (f.type === 1) data = (await this.link().hello()).raw;
        else if (f.type === 2) data = await this.link().ok(2);
        else if (f.type === 0x33)
          data = Uint8Array.of(
            0,
            ...enc.encode(await this.link().uiText(f.payload[0])),
          );
        else if (f.type === 0x31)
          data = Uint8Array.of(
            0,
            ...enc.encode(
              await this.link().command(new TextDecoder().decode(f.payload)),
            ),
          );
        else if (f.type !== 0x21)
          ({ status, data } = await this.link().request(f.type, f.payload));
        this.queue.push(
          encodeFrame(f.type | 128, f.seq, Uint8Array.of(status, ...data)),
        );
      }
    }
  }
  const rig = new WireRig();
  const make = async () =>
    new Link(rig, {
      wakeDelayMs: 0,
      now: () => rig.time,
      sleep: async (ms) => {
        rig.time += ms;
      },
    });
  const link = await make(),
    f = await parseFirmware(firmware()),
    b = await parseBackup(backupArchive());
  const preflight = await prepareUpdate({
    transport: rig,
    link,
    firmware: f,
    backup: b,
    allowUnsigned: true,
    sameRadioConfirmed: true,
  });
  const flasher = new FirmwareFlasher({
    linkFactory: make,
    now: () => rig.time,
    sleep: async (ms) => {
      rig.time += ms;
    },
  });
  const result = await flasher.install({
    transport: rig,
    link,
    firmware: f,
    backup: b,
    preflight,
    confirmInstall: true,
  });
  assert.equal(result.complete, true);
  assert.equal(rig.stamped, true);
  assert.equal(link.session, null);
});
