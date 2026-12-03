import { bytes, DisconnectedError, TimeoutError, sleep } from "./protocol.mjs";

// Browser-only capabilities are resolved at call time, so importing this module
// works in Node and on browsers which only offer one of the transports.
export const BLE_SERVICE = "0000ffe0-0000-1000-8000-00805f9b34fb";
export const BLE_CHARACTERISTIC = "0000ffe1-0000-1000-8000-00805f9b34fb";
export class ByteQueue {
  constructor(limit = 65536) {
    this.limit = limit;
    this.chunks = [];
    this.size = 0;
    this.pending = null;
    this.error = null;
  }
  push(data) {
    if (this.error || !data.length) return;
    bytes(data);
    if (this.size + data.length > this.limit) {
      this.fail(
        new DisconnectedError("Receive buffer overflow; reconnect required"),
      );
      return;
    }
    if (this.pending) {
      const { resolve, timer } = this.pending;
      this.pending = null;
      clearTimeout(timer);
      resolve(data.slice());
    } else {
      this.chunks.push(data.slice());
      this.size += data.length;
    }
  }
  read({ timeoutMs = 4000 } = {}) {
    if (this.error) return Promise.reject(this.error);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      return Promise.reject(new RangeError("Invalid read timeout"));
    if (this.pending)
      return Promise.reject(new Error("Transport already has a reader"));
    if (this.chunks.length) {
      const data = this.chunks.shift();
      this.size -= data.length;
      return Promise.resolve(data);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        resolve(new Uint8Array());
      }, timeoutMs);
      this.pending = { resolve, reject, timer };
    });
  }
  clear() {
    this.chunks = [];
    this.size = 0;
  }
  fail(error = new DisconnectedError()) {
    if (this.error) return;
    this.error = error;
    this.clear();
    if (this.pending) {
      const { reject, timer } = this.pending;
      this.pending = null;
      clearTimeout(timer);
      reject(error);
    }
  }
}
async function bounded(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new TimeoutError(message, { executionUnknown: true })),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export class SerialTransport {
  constructor(port, { writeTimeoutMs = 10000 } = {}) {
    this.port = port;
    this.kind = "serial";
    this.slow = false;
    this.writeTimeoutMs = writeTimeoutMs;
    this.queue = new ByteQueue();
    this.opened = false;
    this._writes = Promise.resolve();
    this._generation = 0;
  }
  static async request({
    serial = globalThis.navigator?.serial,
    filters = [],
    baudRate = 115200,
  } = {}) {
    if (!serial)
      throw new Error(
        "Web Serial is unavailable. Use a supported browser over HTTPS or localhost.",
      );
    const port = await serial.requestPort({ filters });
    const transport = new SerialTransport(port);
    await transport.open({ baudRate });
    return transport;
  }
  async open({ baudRate = 115200 } = {}) {
    if (this.opened) throw new Error("Serial port is already open");
    if (!Number.isInteger(baudRate) || baudRate < 1200 || baudRate > 2000000)
      throw new RangeError("Invalid serial baud rate");
    await this.port.open({
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      flowControl: "none",
    });
    try {
      this.reader = this.port.readable.getReader();
      this.writer = this.port.writable.getWriter();
    } catch (error) {
      await this.port.close().catch(() => {});
      throw error;
    }
    this.baudRate = baudRate;
    this.queue = new ByteQueue();
    this.opened = true;
    this._writes = Promise.resolve();
    const generation = ++this._generation,
      reader = this.reader,
      queue = this.queue;
    this._pump = (async () => {
      try {
        while (this.opened && generation === this._generation) {
          const { value, done } = await reader.read();
          if (done) throw new DisconnectedError();
          if (generation === this._generation && value) queue.push(value);
        }
      } catch (error) {
        if (generation === this._generation)
          queue.fail(new DisconnectedError(error.message));
      }
    })();
    return this;
  }
  read(options) {
    return this.queue.read(options);
  }
  discardInput() {
    this.queue.clear();
  }
  clear() {
    this.discardInput();
  }
  write(data) {
    data = bytes(data).slice();
    const generation = this._generation;
    const action = this._writes.then(async () => {
      if (!this.opened || generation !== this._generation || this.queue.error)
        throw this.queue.error ?? new DisconnectedError();
      try {
        await bounded(
          this.writer.write(data),
          this.writeTimeoutMs,
          "Serial write timed out; execution outcome unknown",
        );
      } catch (error) {
        this.queue.fail(error);
        void this.close();
        throw error;
      }
    });
    this._writes = action.catch(() => {});
    return action;
  }
  async setBaudRate(baudRate) {
    if (!Number.isInteger(baudRate) || baudRate < 1200 || baudRate > 2000000)
      throw new RangeError("Invalid serial baud rate");
    if (this.opened && !this.queue.error && baudRate === this.baudRate) {
      this.discardInput();
      return this;
    }
    await this.close();
    return this.open({ baudRate });
  }
  async close() {
    if (this._closing) return this._closing;
    this.queue.fail();
    this.opened = false;
    ++this._generation;
    const reader = this.reader,
      writer = this.writer;
    this.reader = null;
    this.writer = null;
    this._closing = (async () => {
      // Cancel wakes the read pump; abort also releases a stalled pending write.
      try {
        await bounded(
          Promise.allSettled([reader?.cancel(), writer?.abort()]),
          1500,
          "Serial cancellation timed out",
        );
      } catch {
        /* A removed driver may not settle. */
      }
      try {
        await bounded(this._pump, 1500, "Serial reader did not close");
      } catch {
        /* Generation guard excludes stale data. */
      }
      try {
        reader?.releaseLock();
      } catch {
        /* Already disconnected. */
      }
      try {
        writer?.releaseLock();
      } catch {
        /* Already disconnected. */
      }
      try {
        await bounded(this.port.close(), 1500, "Serial port did not close");
      } catch {
        /* A removed port may already be closed. */
      }
    })();
    try {
      await this._closing;
    } finally {
      this._closing = null;
    }
  }
}
export class BleTransport {
  constructor(
    device,
    { sleep: wait = sleep, spacingMs = 25, writeTimeoutMs = 15000 } = {},
  ) {
    this.device = device;
    this.kind = "ble";
    this.slow = true;
    this.wait = wait;
    if (spacingMs < 25 || !Number.isFinite(spacingMs))
      throw new RangeError("BLE write spacing must be at least 25 ms");
    this.spacingMs = spacingMs;
    this.writeTimeoutMs = writeTimeoutMs;
    this.queue = new ByteQueue();
    this._writes = Promise.resolve();
    this.opened = false;
    this._disconnected = () => {
      this.opened = false;
      this.queue.fail();
    };
    this._notification = (event) => {
      const v = event.target.value;
      this.queue.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    };
  }
  static async request({
    bluetooth = globalThis.navigator?.bluetooth,
    ...options
  } = {}) {
    if (!bluetooth)
      throw new Error(
        "Web Bluetooth is unavailable. Use a supported browser over HTTPS or localhost.",
      );
    // Some BT513 advertisements expose the name without advertising the service.
    // Either advertisement may be selected; open() still requires FFE0/FFE1.
    const device = await bluetooth.requestDevice({
      filters: [{ services: [BLE_SERVICE] }, { namePrefix: "walkie-talkie" }],
      optionalServices: [BLE_SERVICE],
    });
    const transport = new BleTransport(device, options);
    await transport.open();
    return transport;
  }
  async open() {
    if (this.opened) throw new Error("Bluetooth connection is already open");
    this.queue = new ByteQueue();
    this._writes = Promise.resolve();
    this.device.addEventListener("gattserverdisconnected", this._disconnected);
    try {
      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(BLE_SERVICE);
      this.characteristic = await service.getCharacteristic(BLE_CHARACTERISTIC);
      this.characteristic.addEventListener(
        "characteristicvaluechanged",
        this._notification,
      );
      await this.characteristic.startNotifications();
      if (this.queue.error || !this.device.gatt.connected)
        throw this.queue.error ?? new DisconnectedError();
      this.opened = true;
      return this;
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  read(options) {
    return this.queue.read(options);
  }
  discardInput() {
    this.queue.clear();
  }
  clear() {
    this.discardInput();
  }
  write(data) {
    data = bytes(data).slice();
    const action = this._writes.then(async () => {
      try {
        for (let at = 0; at < data.length; at += 20) {
          if (!this.opened || this.queue.error)
            throw this.queue.error ?? new DisconnectedError();
          const characteristic = this.characteristic,
            chunk = data.slice(at, at + 20);
          let sent;
          if (
            characteristic.properties?.writeWithoutResponse &&
            characteristic.writeValueWithoutResponse
          )
            sent = characteristic.writeValueWithoutResponse(chunk);
          else if (characteristic.writeValueWithResponse)
            sent = characteristic.writeValueWithResponse(chunk);
          else sent = characteristic.writeValue(chunk);
          await bounded(
            sent,
            this.writeTimeoutMs,
            "Bluetooth write timed out; execution outcome unknown",
          );
          // Include the final chunk so adjacent frames obey the UART's pacing too.
          await this.wait(this.spacingMs);
        }
      } catch (error) {
        this.queue.fail(error);
        void this.close();
        throw error;
      }
    });
    this._writes = action.catch(() => {});
    return action;
  }
  async close() {
    this.opened = false;
    this.queue.fail();
    this.device.removeEventListener(
      "gattserverdisconnected",
      this._disconnected,
    );
    const characteristic = this.characteristic;
    this.characteristic = null;
    if (characteristic) {
      characteristic.removeEventListener(
        "characteristicvaluechanged",
        this._notification,
      );
      try {
        await bounded(
          characteristic.stopNotifications(),
          1000,
          "Bluetooth close timed out",
        );
      } catch {
        /* Disconnected. */
      }
    }
    if (this.device.gatt.connected) this.device.gatt.disconnect();
  }
}
