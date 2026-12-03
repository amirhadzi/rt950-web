import { TYPES, le32, ProtocolError, TimeoutError } from "./protocol.mjs";

const AUDIO_CAPABILITY = 2;
const MIN_AUDIO_BAUD = 230400;
const RATE = 12000;
const BLOCK = 192;
const MAX_RECORDING_SECONDS = 300;
const RENEW_INTERVAL = 3000;

export function decodeMuLaw(codes) {
  const pcm = new Int16Array(codes.length);
  for (let i = 0; i < codes.length; i++) {
    const value = ~codes[i] & 255;
    const magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
    pcm[i] = value & 128 ? 132 - magnitude : magnitude - 132;
  }
  return pcm;
}

function pcmWave(samples) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const writeTag = (offset, tag) => {
    for (let i = 0; i < tag.length; i++) bytes[offset + i] = tag.charCodeAt(i);
  };
  writeTag(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  writeTag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // Linear PCM.
  view.setUint16(22, 1, true); // Mono.
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, "data");
  view.setUint32(40, bytes.length - 44, true);
  for (let i = 0; i < samples.length; i++)
    view.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}

export class AudioCapture {
  #pcm;
  #written = 0;
  #sequence = null;
  #blocks = 0;
  #keepalives = 0;
  #lost = 0;
  #invalid = 0;
  #source = "Quiet";

  constructor(limitSeconds = MAX_RECORDING_SECONDS) {
    if (
      !Number.isFinite(limitSeconds) ||
      !(limitSeconds > 0 && limitSeconds <= MAX_RECORDING_SECONDS)
    )
      throw new RangeError("Invalid audio capture length");
    this.#pcm = new Int16Array(Math.ceil(RATE * limitSeconds));
  }

  #reserve(length) {
    const start = this.#written;
    this.#written = Math.min(this.#pcm.length, start + length);
    return this.#pcm.subarray(start, this.#written);
  }

  accept(payload) {
    if (
      !(payload instanceof Uint8Array) ||
      (payload.length !== 4 && payload.length !== BLOCK + 4)
    ) {
      this.#invalid++;
      return null;
    }
    const sequence = payload[0] | (payload[1] << 8);
    if (this.#sequence !== null) {
      const step = (sequence - this.#sequence) & 0xffff;
      if (step === 0 || step > 0x7fff) return null;
      this.#lost += step - 1;
      this.#reserve((step - 1) * BLOCK); // Replace missing wire blocks with silence.
    }
    this.#sequence = sequence;
    if (payload.length === 4) {
      this.#keepalives++;
      this.#source = "Quiet";
      // Ferrite sends an empty frame after this many silent blocks (roughly one second).
      this.#reserve(Math.floor(RATE / BLOCK) * BLOCK);
      return null;
    }
    const [, , slot, flags] = payload;
    this.#source =
      flags & 4
        ? "HF"
        : flags & 2
          ? "Broadcast"
          : slot < 3
            ? `Slot ${"ABC"[slot]}`
            : "Receiver";
    this.#blocks++;
    const pcm = decodeMuLaw(payload.subarray(4));
    const destination = this.#reserve(pcm.length);
    destination.set(pcm.subarray(0, destination.length));
    return pcm;
  }

  get stats() {
    return {
      rate: RATE,
      blockSize: BLOCK,
      source: this.#source,
      blocks: this.#blocks,
      keepalives: this.#keepalives,
      lost: this.#lost,
      invalid: this.#invalid,
      // The wire has no sample timestamp; quiet keepalives approximate 62 blocks.
      durationApproximate: this.#keepalives > 0 || this.#lost > 0,
      durationSeconds: this.#written / RATE,
      captureFull: this.#written === this.#pcm.length,
    };
  }

  wavBytes() {
    return this.#written ? pcmWave(this.#pcm.subarray(0, this.#written)) : null;
  }
}

const BAUDS = [115200, 230400, 460800, 921600];
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

/** Cable receive audio only. Pause UI polling/controls until stop() settles.
 * start() must be called directly in the click handler (before its first await).
 * Saved recording stays local and is retained after stop/disconnect, up to 5 min.
 */
export class AudioMonitor {
  #session = null;
  #capture = null;
  #state = "idle";
  #closed = false;
  #reconnectRequired = false;

  constructor(
    radio,
    {
      onUpdate = () => {},
      onError = () => {},
      contextFactory = () => new globalThis.AudioContext(),
      pin,
      limitSeconds = MAX_RECORDING_SECONDS,
    } = {},
  ) {
    if (
      !Number.isFinite(limitSeconds) ||
      limitSeconds <= 0 ||
      limitSeconds > MAX_RECORDING_SECONDS
    )
      throw new RangeError("Invalid audio capture length");
    Object.assign(this, {
      radio,
      onUpdate,
      onError,
      contextFactory,
      pin,
      limitSeconds,
    });
  }
  get wireBusy() {
    return this.#session !== null;
  }
  get stats() {
    return {
      wireBusy: this.wireBusy,
      state: this.#state,
      active: this.#state === "listening",
      reconnectRequired: this.#reconnectRequired,
      ...this.#capture?.stats,
    };
  }
  wavBytes() {
    return this.#capture?.wavBytes() ?? null;
  }
  #update() {
    try {
      this.onUpdate(this.stats);
    } catch {
      /* UI observer only. */
    }
  }
  #error(error) {
    try {
      this.onError(error);
    } catch {
      /* UI observer only. */
    }
  }

  start({ pin = this.pin } = {}) {
    if (this.#closed)
      return Promise.reject(new Error("Audio monitor has been closed"));
    if (this.#session)
      return Promise.reject(
        new Error("Audio is already starting or listening"),
      );
    const { transport, link, hello } = this.radio;
    if (
      transport.kind !== "serial" ||
      typeof transport.setBaudRate !== "function" ||
      !((hello ?? link.session)?.caps & AUDIO_CAPABILITY)
    )
      return Promise.reject(
        new Error(
          "Receive audio requires a connected USB radio with audio support",
        ),
      );
    const originalBaud = transport.baudRate ?? 115200;
    if (!BAUDS.includes(originalBaud))
      return Promise.reject(new Error("Unsupported USB baud rate"));
    if (pin !== undefined && !/^\d{4,6}$/.test(pin))
      return Promise.reject(new Error("PIN must contain 4-6 digits"));
    // Both calls occur within the click's browser user activation, not a queued task.
    let context, resumed;
    try {
      context = this.contextFactory();
      resumed = Promise.resolve(context.resume());
    } catch (error) {
      if (context) void Promise.resolve(context.close()).catch(() => {});
      return Promise.reject(error);
    }
    // Attach immediately: an earlier command may still hold the LINK queue.
    resumed.catch(() => {});
    const session = {
      context,
      resumed,
      originalBaud,
      pin,
      ready: deferred(),
      cancel: deferred(),
      stop: false,
      nextTime: 0,
      sources: new Set(),
      requested: false,
      listening: false,
      lastUpdate: 0,
      lastFrame: 0,
    };
    this.#session = session;
    this.#state = "starting";
    this.#reconnectRequired = false;
    session.done = link
      .streamSession((wire) => this.#run(session, wire), {
        onEvent: (frame) => {
          if (frame.type === TYPES.AUDIO_DATA) {
            try {
              this.#receive(session, frame.payload);
            } catch (error) {
              session.receiveError = error;
              session.stop = true;
            }
          }
        },
      })
      .then(
        () => this.#finish(session),
        async (error) => {
          session.ready.reject(error);
          await this.#finish(session);
          if (session.listening) this.#error(error);
          throw error;
        },
      );
    // Background failure is reported above; callers of stop() also receive it.
    session.done.catch(() => {});
    this.#update();
    return session.ready.promise;
  }

  async #hello(session, wire) {
    this.radio.hello = await wire.hello({
      name: "rt950-audio",
      pin: session.pin,
    });
  }
  async #baud(session, wire, rate) {
    const { transport } = this.radio;
    if (transport.baudRate === rate) return;
    session.baudUncertain = true;
    await wire.ok(TYPES.BAUD, le32(rate));
    // Firmware changes UART only after the acknowledgement has drained.
    await this.radio.link.wait(50);
    await transport.setBaudRate(rate);
    await this.#hello(session, wire); // Prove the new rate before firmware's 3 s rollback.
    session.baudUncertain = false;
  }
  async #restore(session, wire) {
    const { transport, link } = this.radio;
    let failure;
    if (session.requested) {
      try {
        await wire.ok(TYPES.AUDIO, Uint8Array.of(0));
      } catch (error) {
        failure = error;
      }
    }
    try {
      if (session.baudUncertain) {
        // A HELLO may have arrived even if its response was lost. Probe the
        // current host rate first; never assume that the radio rolled back.
        try {
          await this.#hello(session, wire);
        } catch {
          await link.wait(3300);
          await transport.setBaudRate(115200);
          await this.#hello(session, wire);
        }
      }
      await this.#baud(session, wire, session.originalBaud);
      // HELLO ends any uncertain AUDIO request and refreshes authorisation even
      // when the port already started fast and did not need a baud change.
      await this.#hello(session, wire);
      if (session.requested) await wire.ok(TYPES.AUDIO, Uint8Array.of(0));
      failure = null; // A fresh authenticated session and explicit stop prove cleanup.
    } catch (error) {
      this.#reconnectRequired = true;
      this.radio.link.session = null;
      this.radio.hello = null;
      // Do not leave queued controls talking at an unproven rate.
      await transport.close().catch(() => {});
      failure = error;
    }
    if (failure) throw failure;
  }
  async #run(session, wire) {
    let failure;
    try {
      await Promise.race([session.resumed, session.cancel.promise]);
      if (session.stop) return;
      if (session.originalBaud < MIN_AUDIO_BAUD)
        await this.#baud(session, wire, MIN_AUDIO_BAUD);
      if (session.stop) return;
      session.capture = new AudioCapture(this.limitSeconds);
      this.#capture = session.capture;
      session.lastFrame = this.radio.link.now();
      session.requested = true;
      const reply = await wire.ok(TYPES.AUDIO, Uint8Array.of(1));
      if (
        reply.length !== 4 ||
        (reply[0] | (reply[1] << 8)) !== RATE ||
        (reply[2] | (reply[3] << 8)) !== BLOCK
      )
        throw new ProtocolError("Unsupported receive audio format");
      if (session.stop) return;
      session.listening = true;
      this.#state = "listening";
      session.ready.resolve(this.stats);
      this.#update();
      let renewed = this.radio.link.now();
      while (!session.stop) {
        await wire.poll({ timeoutMs: 100 });
        const now = this.radio.link.now();
        if (session.stop) break;
        if (now - session.lastFrame > 6500)
          throw new TimeoutError(
            "Receive audio stream stopped; no blocks or quiet keepalives",
          );
        if (now - renewed >= RENEW_INTERVAL) {
          const reply = await wire.ok(TYPES.AUDIO, Uint8Array.of(1));
          if (
            reply.length !== 4 ||
            (reply[0] | (reply[1] << 8)) !== RATE ||
            (reply[2] | (reply[3] << 8)) !== BLOCK
          )
            throw new ProtocolError("Receive audio format changed");
          renewed = this.radio.link.now();
        }
      }
      if (session.receiveError) failure = session.receiveError;
    } catch (error) {
      failure = error;
    } finally {
      this.#state = "stopping";
      this.#update();
      if (
        session.requested ||
        session.baudUncertain ||
        this.radio.transport.baudRate !== session.originalBaud
      ) {
        try {
          await this.#restore(session, wire);
        } catch (error) {
          failure = failure
            ? new AggregateError(
                [failure, error],
                "Audio failed; reconnect the USB radio",
              )
            : error;
        }
      }
      // Interrupted startup resolves after complete cleanup, never while another
      // task can still be changing baud or consuming serial bytes.
      if (!session.listening && !failure) session.ready.resolve(this.stats);
      if (failure) throw failure;
    }
  }
  #receive(session, payload) {
    if (this.#session !== session || !session.capture || session.stop) return;
    const pcm = session.capture.accept(payload);
    if (payload.length === 4 || payload.length === BLOCK + 4)
      session.lastFrame = this.radio.link.now();
    const { context } = session;
    const now = context.currentTime;
    // Bounded live jitter buffer; recording still retains the received samples.
    if (this.#state === "listening" && pcm && session.nextTime < now + 0.25) {
      if (session.nextTime < now) session.nextTime = now + 0.04;
      const buffer = context.createBuffer(1, pcm.length, RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i++) channel[i] = pcm[i] / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      session.sources.add(source);
      source.onended = () => {
        source.disconnect();
        session.sources.delete(source);
      };
      source.start(session.nextTime);
      session.nextTime += buffer.duration;
    }
    const at = this.radio.link.now();
    if (at - session.lastUpdate >= 200) {
      session.lastUpdate = at;
      this.#update();
    }
  }
  async #finish(session) {
    for (const source of session.sources) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        /* Already ended. */
      }
    }
    session.sources.clear();
    try {
      await session.context.close();
    } catch (error) {
      this.#error(error);
    }
    if (this.#session === session) this.#session = null;
    this.#state = "idle";
    this.#update();
  }
  stop() {
    const session = this.#session;
    if (!session) return Promise.resolve();
    session.stop = true;
    session.cancel.resolve();
    this.#state = "stopping";
    this.#update();
    return session.done;
  }
  async close() {
    this.#closed = true;
    await this.stop();
  }
  dispose() {
    return this.close();
  }
}

// Demonstration audio is generated locally; it never opens a radio or microphone.
export class DemoAudioMonitor {
  #state = "idle";
  #capture = null;
  #session = null;
  #closed = false;
  constructor(
    _radio,
    {
      onUpdate = () => {},
      onError = () => {},
      contextFactory = () => new globalThis.AudioContext(),
      limitSeconds = MAX_RECORDING_SECONDS,
      now = () => performance.now(),
    } = {},
  ) {
    if (
      !Number.isFinite(limitSeconds) ||
      limitSeconds <= 0 ||
      limitSeconds > MAX_RECORDING_SECONDS
    )
      throw new RangeError("Invalid audio capture length");
    Object.assign(this, {
      onUpdate,
      onError,
      contextFactory,
      limitSeconds,
      now,
    });
  }
  get wireBusy() {
    return false;
  }
  get stats() {
    return {
      ...this.#capture?.stats,
      source: "Demo tone",
      demo: true,
      state: this.#state,
      active: this.#state === "listening",
      wireBusy: false,
      reconnectRequired: false,
    };
  }
  wavBytes() {
    return this.#capture?.wavBytes() ?? null;
  }
  #update() {
    try {
      this.onUpdate(this.stats);
    } catch {
      /* UI observer only. */
    }
  }
  start() {
    if (this.#closed)
      return Promise.reject(new Error("Audio monitor has been closed"));
    if (this.#session)
      return Promise.reject(
        new Error("Audio is already starting or listening"),
      );
    let context, resumed;
    try {
      context = this.contextFactory();
      resumed = Promise.resolve(context.resume());
    } catch (error) {
      if (context) void Promise.resolve(context.close()).catch(() => {});
      return Promise.reject(error);
    }
    const session = { context, cancel: deferred(), seq: 0, stop: false };
    this.#session = session;
    this.#state = "starting";
    session.started = Promise.race([resumed, session.cancel.promise])
      .then(() => {
        if (session.stop) return;
        this.#capture = new AudioCapture(this.limitSeconds);
        session.gain = context.createGain();
        session.gain.gain.value = 0.08;
        session.gain.connect(context.destination);
        session.source = context.createOscillator();
        session.source.frequency.value = 440;
        session.source.connect(session.gain);
        session.source.start();
        session.since = this.now();
        this.#state = "listening";
        session.timer = setInterval(() => this.#tick(session), 100);
        this.#update();
        return this.stats;
      })
      .catch(async (error) => {
        await this.#release(session);
        throw error;
      });
    this.#update();
    return session.started;
  }
  #tick(session) {
    if (this.#session !== session || this.#state !== "listening") return;
    const blocks = Math.min(
      Math.ceil((RATE * this.limitSeconds) / BLOCK),
      Math.floor(((this.now() - session.since) * RATE) / 1000 / BLOCK),
    );
    while (session.seq < blocks) {
      const p = new Uint8Array(BLOCK + 4);
      p[0] = session.seq & 255;
      p[1] = session.seq >>> 8;
      p[3] = 1;
      for (let i = 0; i < BLOCK; i++) {
        const x = Math.round(
          2621 *
            Math.sin((2 * Math.PI * 440 * (session.seq * BLOCK + i)) / RATE),
        );
        const sign = x < 0 ? 128 : 0;
        const magnitude = Math.min(32635, Math.abs(x)) + 132;
        const exponent = Math.floor(Math.log2(magnitude)) - 7;
        p[i + 4] =
          ~(sign | (exponent << 4) | ((magnitude >> (exponent + 3)) & 15)) &
          255;
      }
      this.#capture.accept(p);
      session.seq++;
    }
    this.#update();
  }
  async #release(session) {
    clearInterval(session.timer);
    try {
      session.source?.stop();
      session.source?.disconnect();
      session.gain?.disconnect();
    } finally {
      try {
        await session.context.close();
      } finally {
        this.#session = null;
        this.#state = "idle";
        this.#update();
      }
    }
  }
  stop() {
    const session = this.#session;
    if (!session) return Promise.resolve();
    if (session.stopping) return session.stopping;
    this.#tick(session);
    session.stop = true;
    session.cancel.resolve();
    this.#state = "stopping";
    session.stopping = session.started
      .catch(() => {})
      .then(() => {
        if (this.#session === session) return this.#release(session);
      });
    this.#update();
    return session.stopping;
  }
  async close() {
    this.#closed = true;
    await this.stop();
  }
  dispose() {
    return this.close();
  }
}
