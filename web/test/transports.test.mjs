import test from "node:test";
import assert from "node:assert/strict";
import {
  ByteQueue,
  SerialTransport,
  BleTransport,
  BLE_SERVICE,
  BLE_CHARACTERISTIC,
} from "../js/transports.mjs";
import { DisconnectedError, TimeoutError } from "../js/protocol.mjs";

test("byte queue bounds memory, times out without consuming later bytes and fails readers on disconnect", async () => {
  const q = new ByteQueue(4);
  assert.equal((await q.read({ timeoutMs: 2 })).length, 0);
  const bytes = Uint8Array.of(1, 2);
  q.push(bytes);
  bytes[0] = 9;
  assert.deepEqual(await q.read(), Uint8Array.of(1, 2));
  const pending = q.read();
  await assert.rejects(q.read(), /already has a reader/);
  q.fail();
  await assert.rejects(pending, DisconnectedError);
  await assert.rejects(q.read(), DisconnectedError);
  const small = new ByteQueue(2);
  small.push(new Uint8Array(3));
  await assert.rejects(small.read(), /overflow/);
});

function fakePort() {
  const port = { opens: [], writes: [], closes: 0, cancelled: 0, aborted: 0 };
  port.open = async (options) => {
    port.opens.push(options);
    port.readable = new ReadableStream({
      start(c) {
        port.controller = c;
      },
      cancel() {
        port.cancelled++;
      },
    });
    port.writable = new WritableStream({
      write(data) {
        port.writes.push(data.slice());
      },
      abort() {
        port.aborted++;
      },
    });
  };
  port.close = async () => {
    port.closes++;
  };
  return port;
}
test("Web Serial requests a user-selected port, opens 115200 8N1 and transports fragments", async () => {
  const port = fakePort();
  let request;
  const serial = {
    requestPort: async (options) => {
      request = options;
      return port;
    },
  };
  const transport = await SerialTransport.request({ serial });
  assert.deepEqual(request, { filters: [] });
  assert.equal(transport.kind, "serial");
  assert.deepEqual(port.opens[0], {
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    flowControl: "none",
  });
  port.controller.enqueue(Uint8Array.of(1, 2));
  port.controller.enqueue(Uint8Array.of(3));
  assert.deepEqual(await transport.read(), Uint8Array.of(1, 2));
  assert.deepEqual(await transport.read(), Uint8Array.of(3));
  await Promise.all([
    transport.write(Uint8Array.of(4)),
    transport.write(Uint8Array.of(5)),
  ]);
  assert.deepEqual(port.writes, [Uint8Array.of(4), Uint8Array.of(5)]);
  const pending = transport.read();
  await transport.close();
  await assert.rejects(pending, DisconnectedError);
  assert.equal(port.cancelled, 1);
  assert.equal(port.aborted, 1);
  assert.equal(port.closes, 1);
});

test("serial baud switch discards old bytes and pending reader; end of stream is a disconnect", async () => {
  const port = fakePort(),
    transport = new SerialTransport(port);
  await transport.open();
  const pending = transport.read();
  const rejected = assert.rejects(pending, DisconnectedError);
  await transport.setBaudRate(38400);
  await rejected;
  assert.equal(port.opens.at(-1).baudRate, 38400);
  port.controller.enqueue(Uint8Array.of(7));
  assert.deepEqual(await transport.read(), Uint8Array.of(7));
  port.controller.close();
  await assert.rejects(transport.read(), DisconnectedError);
  await transport.close();
});

function fakeBle({ withoutResponse = true } = {}) {
  const characteristic = new EventTarget(),
    device = new EventTarget();
  const writes = [],
    services = [],
    characteristics = [],
    waits = [];
  characteristic.properties = { writeWithoutResponse: withoutResponse };
  characteristic.writeValueWithoutResponse = async (data) =>
    writes.push({ kind: "without", data: data.slice() });
  characteristic.writeValueWithResponse = async (data) =>
    writes.push({ kind: "with", data: data.slice() });
  characteristic.startNotifications = async () => characteristic;
  characteristic.stopNotifications = async () => characteristic;
  device.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return this;
    },
    async getPrimaryService(id) {
      services.push(id);
      return {
        async getCharacteristic(id) {
          characteristics.push(id);
          return characteristic;
        },
      };
    },
    disconnect() {
      this.connected = false;
      device.dispatchEvent(new Event("gattserverdisconnected"));
    },
  };
  return {
    device,
    characteristic,
    writes,
    services,
    characteristics,
    waits,
    wait: async (ms) => {
      waits.push(ms);
    },
    notify(data) {
      characteristic.value = data;
      characteristic.dispatchEvent(new Event("characteristicvaluechanged"));
    },
  };
}
test("BLE FFE0/FFE1 writes at most 20 bytes with 25 ms spacing including between frames", async () => {
  const fake = fakeBle();
  let requested;
  const bluetooth = {
    requestDevice: async (options) => {
      requested = options;
      return fake.device;
    },
  };
  const transport = await BleTransport.request({ bluetooth, sleep: fake.wait });
  assert.deepEqual(requested.filters, [
    { services: [BLE_SERVICE] },
    { namePrefix: "walkie-talkie" },
  ]);
  assert.deepEqual(requested.optionalServices, [BLE_SERVICE]);
  assert.deepEqual(fake.services, [BLE_SERVICE]);
  assert.deepEqual(fake.characteristics, [BLE_CHARACTERISTIC]);
  await Promise.all([
    transport.write(new Uint8Array(41).fill(9)),
    transport.write(Uint8Array.of(7)),
  ]);
  assert.deepEqual(
    fake.writes.map((w) => w.data.length),
    [20, 20, 1, 1],
  );
  assert.deepEqual(fake.waits, [25, 25, 25, 25]);
  assert.ok(fake.writes.every((w) => w.kind === "without"));
  const data = Uint8Array.of(99, 1, 2, 88);
  fake.notify(new DataView(data.buffer, 1, 2));
  data[1] = 7;
  assert.deepEqual(await transport.read(), Uint8Array.of(1, 2));
  const pending = transport.read();
  const rejected = assert.rejects(pending, DisconnectedError);
  fake.device.gatt.disconnect();
  await rejected;
  await assert.rejects(transport.write(Uint8Array.of(1)), DisconnectedError);
  await transport.close();
});

test("BLE response fallback remains paced and stalled writes fail with an unknown outcome", async () => {
  const fake = fakeBle({ withoutResponse: false });
  const transport = new BleTransport(fake.device, {
    sleep: fake.wait,
    writeTimeoutMs: 3,
  });
  await transport.open();
  await transport.write(new Uint8Array(21));
  assert.deepEqual(
    fake.writes.map((w) => w.kind),
    ["with", "with"],
  );
  fake.characteristic.writeValueWithResponse = () => new Promise(() => {});
  await assert.rejects(
    transport.write(Uint8Array.of(1)),
    (e) => e instanceof TimeoutError && e.executionUnknown,
  );
  await transport.close();
  assert.throws(() => new BleTransport(fake.device, { spacingMs: 0 }), /25 ms/);
});

test("unsupported browser capabilities fail without attempting device access", async () => {
  await assert.rejects(
    SerialTransport.request({ serial: null }),
    /Web Serial is unavailable/,
  );
  await assert.rejects(
    BleTransport.request({ bluetooth: null }),
    /Web Bluetooth is unavailable/,
  );
});

test("name-selected BLE devices must provide FFE0 and FFE1 before any bytes are written", async () => {
  for (const missing of ["service", "characteristic"]) {
    const fake = fakeBle();
    fake.device.name = "walkie-talkie synthetic";
    fake.device.gatt.getPrimaryService = async (id) => {
      assert.equal(id, BLE_SERVICE);
      if (missing === "service") throw new Error("Synthetic missing FFE0");
      return {
        async getCharacteristic(id) {
          assert.equal(id, BLE_CHARACTERISTIC);
          throw new Error("Synthetic missing FFE1");
        },
      };
    };
    const bluetooth = {
      requestDevice: async (options) => {
        assert.ok(
          options.filters.some((filter) =>
            fake.device.name.startsWith(filter.namePrefix ?? "\u0000"),
          ),
        );
        assert.deepEqual(options.optionalServices, [BLE_SERVICE]);
        return fake.device;
      },
    };
    await assert.rejects(
      BleTransport.request({ bluetooth, sleep: fake.wait }),
      /Synthetic missing FFE[01]/,
    );
    assert.equal(fake.device.gatt.connected, false);
    assert.equal(fake.writes.length, 0);
  }
});
