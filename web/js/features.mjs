import { EventCapture } from "./events.mjs";
import {
  TOOLS,
  openTool,
  selectSignalsPage,
  toolDetails,
  readFirmwareDrawing,
  drawFirmwareScreen,
} from "./tools.mjs";
import {
  listPictures,
  fetchPicture,
  rgb565ToRgba,
  demoPicture,
} from "./pictures.mjs";
import { AudioMonitor, DemoAudioMonitor } from "./audio.mjs";

const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
};
function download(blob, name) {
  const url = URL.createObjectURL(blob),
    link = el("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function facts(target, pairs) {
  target.replaceChildren();
  for (const [key, value] of pairs) {
    const row = el("div");
    row.append(el("dt", key), el("dd", value ?? "—"));
    target.append(row);
  }
}
export class FeatureConsole {
  constructor(host) {
    this.host = host;
    this.events = new EventCapture();
    this.audio = null;
    this.wireBusy = false;
    this.pictureAbort = null;
    this.preview = null;
    for (const tool of TOOLS) {
      const button = el("button", tool.label);
      button.dataset.radio = "";
      button.dataset.tool = tool.id;
      button.title = tool.info || tool.label;
      button.addEventListener("click", () =>
        host.run(async () => {
          await openTool(host.radio(), tool.id);
          await host.refresh();
        }),
      );
      $("tool-buttons").append(button);
    }
    for (const button of document.querySelectorAll("[data-signals-page]"))
      button.addEventListener("click", () =>
        host.run(async () => {
          await selectSignalsPage(host.radio(), button.dataset.signalsPage);
          await host.refresh();
        }),
      );
    $("draw-screen").addEventListener("change", () =>
      host.run(() => this.drawing()),
    );
    $("events-read").addEventListener("click", () =>
      host.run(() => this.readEvents()),
    );
    $("events-older").addEventListener("click", () =>
      host.run(() => this.readEvents(false)),
    );
    $("events-source").addEventListener("change", () => this.renderEvents());
    $("events-export").addEventListener("click", () =>
      download(
        new Blob([this.events.json($("events-source").value)], {
          type: "application/json",
        }),
        "rt950-decoded-events.json",
      ),
    );
    $("events-clear").addEventListener("click", () => {
      this.events.reset(host.transport()?.kind || null);
      this.renderEvents();
    });
    $("pictures-read").addEventListener("click", () =>
      host.run(() => this.listPictures()),
    );
    $("pictures-open").addEventListener("click", () =>
      host.run(async () => {
        await openTool(host.radio(), "sstv");
        host.switchTab("control");
        await host.refresh();
      }),
    );
    $("picture-cancel").addEventListener("click", () =>
      this.pictureAbort?.abort(),
    );
    $("picture-save").addEventListener("click", () => {
      const slot = this.preview?.slot;
      if (slot === undefined) return;
      const prefix = this.preview.synthetic ? "rt950-demo" : "rt950";
      $("picture-canvas").toBlob((blob) => {
        if (blob) download(blob, `${prefix}-sstv-slot-${slot}.png`);
      }, "image/png");
    });
    $("audio-start").addEventListener("click", () => this.startAudio());
    $("audio-stop").addEventListener("click", () => this.stopAudio());
    $("audio-save").addEventListener("click", () => {
      const bytes = this.audio?.wavBytes();
      if (bytes)
        download(
          new Blob([bytes], { type: "audio/wav" }),
          this.audio.stats.demo
            ? "rt950-demo-tone.wav"
            : "rt950-receive-audio.wav",
        );
    });
  }
  reset(source) {
    this.events.reset(source);
    this.renderEvents();
    this.preview = null;
    this.audio = null;
    this.wireBusy = false;
    $("events-follow").checked = false;
    $("picture-slots").replaceChildren(
      el("p", "Read the radio's stored picture slots.", "muted"),
    );
    $("picture-canvas").hidden = true;
    $("picture-description").textContent = "No picture selected.";
    $("drawing-wrap").hidden = true;
    this.paintAudio();
  }
  availability({ busy, flashing, connected }) {
    const locked = busy || flashing || this.wireBusy;
    $("draw-screen").disabled = !connected || locked;
    $("events-follow").disabled = !connected || locked;
    $("events-older").disabled =
      !connected ||
      locked ||
      this.events.oldest === 0xffffffff ||
      this.events.oldest === 0 ||
      this.events.records.size >= this.events.limit;
    $("events-export").disabled = !this.events.visible($("events-source").value)
      .length;
    $("picture-save").disabled = !this.preview;
    const kind = this.host.transport()?.kind;
    $("audio-start").disabled =
      !connected ||
      locked ||
      this.host.surveyActive() ||
      !["serial", "demo"].includes(kind);
    $("audio-start").title = this.host.surveyActive()
      ? "Stop the survey before listening."
      : "";
    $("audio-stop").disabled = !this.wireBusy || this.stoppingAudio;
    $("audio-save").disabled = !(this.audio?.stats?.durationSeconds > 0);
  }
  render(ui) {
    const detail = toolDetails(ui);
    $("tool-detail-title").textContent = detail.screen || "Tool readback";
    $("tool-detail-page").textContent = detail.page || "RADIO READBACK";
    $("signals-pages").hidden = detail.screen !== "Signals";
    for (const button of document.querySelectorAll("[data-tool]")) {
      const tool = TOOLS.find((t) => t.id === button.dataset.tool);
      button.classList.toggle("selected", tool?.screen === detail.screen);
    }
    const body = $("tool-detail");
    body.replaceChildren();
    for (const group of detail.groups || []) {
      body.append(el("h3", group.title));
      const dl = el("dl", undefined, "facts");
      facts(dl, group.pairs);
      body.append(dl);
    }
    for (const table of detail.tables || []) {
      body.append(el("h3", table.title));
      const wrap = el("div", undefined, "table-scroll"),
        grid = el("table"),
        head = el("tr"),
        tbody = el("tbody");
      for (const name of table.columns) head.append(el("th", name));
      const thead = el("thead");
      thead.append(head);
      grid.append(thead);
      for (const row of table.rows) {
        const tr = el("tr", undefined, row.selected ? "selected" : undefined);
        for (const value of row.cells) tr.append(el("td", value ?? "—"));
        tbody.append(tr);
      }
      grid.append(tbody);
      wrap.append(grid);
      body.append(wrap);
    }
    for (const note of detail.notes || [])
      body.append(el("p", note, "muted small"));
    if (!body.childElementCount)
      body.append(
        el("p", "Open a radio tool to see its measurements here.", "muted"),
      );
  }
  async drawing() {
    if (!$("draw-screen").checked) {
      $("drawing-wrap").hidden = true;
      return;
    }
    const radio = this.host.radio();
    if (!radio || this.wireBusy) return;
    try {
      const items = await readFirmwareDrawing(radio);
      drawFirmwareScreen($("firmware-screen"), items);
      $("drawing-wrap").hidden = false;
    } catch (error) {
      $("draw-screen").checked = false;
      $("drawing-wrap").hidden = true;
      this.host.notice(`Firmware drawing unavailable: ${error.message}`, true);
    }
  }
  async readEvents(latest = true) {
    const radio = this.host.radio();
    if (!radio) return;
    const page = await radio.log({
      limit: 20,
      before: latest ? 0xffffffff : this.events.oldest,
    });
    if (radio !== this.host.radio()) return;
    this.events.accept(page, { latest });
    this.renderEvents();
  }
  renderEvents() {
    const records = this.events.visible($("events-source").value),
      box = $("event-records");
    $("event-count").textContent = `${records.length} RECORDS`;
    $("events-status").textContent =
      `${this.events.records.size} retained · ${this.events.total} reported in radio log · ${this.events.evicted} evicted locally · ${this.events.gaps} possible polling gaps · ${this.events.restarts} log restarts${this.events.source === "demo" ? " · SYNTHETIC DEMO" : ""}`;
    box.replaceChildren();
    for (const record of records) {
      const article = el("article", undefined, "event-record");
      const heading = el("div", undefined, "event-heading");
      heading.append(
        el("strong", record.src),
        el("span", `#${record.seq} · ${record.ago_s} s before read`, "muted"),
      );
      article.append(
        heading,
        el(
          "div",
          `${record.name || "Unnamed"} · ${Number.isFinite(record.frequencyHz) ? (record.frequencyHz / 1e6).toFixed(5) + " MHz" : "Frequency unavailable"}`,
          "small muted",
        ),
        el("pre", record.text),
      );
      box.append(article);
    }
    if (!records.length)
      box.append(el("p", "No matching decoded events read.", "muted"));
    this.host.availability();
  }
  async listPictures() {
    const radio = this.host.radio();
    const pictures =
      radio.transport.kind === "demo"
        ? Array.from({ length: 4 }, (_, slot) => ({
            slot,
            info: slot === 1 ? demoPicture(slot).info : null,
          }))
        : await listPictures(radio);
    if (radio !== this.host.radio()) return;
    const box = $("picture-slots");
    box.replaceChildren();
    for (const item of pictures) {
      const row = el("div", undefined, "picture-slot"),
        info = item.info;
      const copy = el("div");
      copy.append(
        el(
          "strong",
          `Slot ${item.slot}${item.slot === 0 ? " · outgoing" : " · received"}`,
        ),
        el(
          "p",
          info
            ? `${info.name || info.mode || "Stored picture"} · ${info.lines} lines${info.complete ? " · complete" : " · incomplete"}`
            : "Empty",
          "muted small",
        ),
      );
      const button = el("button", "Open picture");
      button.dataset.radio = "";
      button.disabled =
        !info || !Number.isInteger(info.lines) || info.lines <= 0;
      button.dataset.pictureSlot = String(item.slot);
      if (button.disabled) button.dataset.unavailable = "true";
      button.addEventListener("click", () =>
        this.host.run(() => this.fetchPicture(item.slot)),
      );
      row.append(copy, button);
      box.append(row);
    }
  }
  async fetchPicture(slot) {
    const radio = this.host.radio(),
      abort = new AbortController();
    this.pictureAbort = abort;
    $("picture-transfer").hidden = false;
    $("picture-progress").value = 0;
    const onProgress = (p) => {
      $("picture-progress").max = p.total || 1;
      $("picture-progress").value = p.completed;
      $("picture-progress-text").textContent =
        `${p.completed.toLocaleString()} / ${p.total.toLocaleString()} bytes · ${p.stage}`;
    };
    try {
      const picture =
        radio.transport.kind === "demo"
          ? demoPicture(slot)
          : await fetchPicture(radio, slot, {
              signal: abort.signal,
              onProgress,
            });
      if (radio !== this.host.radio() || abort.signal.aborted) return;
      this.preview = picture;
      const canvas = $("picture-canvas");
      canvas.width = picture.width;
      canvas.height = picture.height;
      const context = canvas.getContext("2d");
      const image = context.createImageData(picture.width, picture.height);
      image.data.set(rgb565ToRgba(picture.pixels));
      context.putImageData(image, 0, 0);
      canvas.hidden = false;
      $("picture-description").textContent =
        `Slot ${slot} · ${picture.width} × ${picture.height}${picture.synthetic ? " · synthetic demo" : " · stored radio image"}`;
      this.host.activity("Stored SSTV picture read locally.");
    } catch (error) {
      if (error.name === "AbortError")
        this.host.notice(
          "Picture download cancelled. The radio's stored picture was not changed.",
        );
      else throw error;
    } finally {
      this.pictureAbort = null;
      $("picture-transfer").hidden = true;
    }
  }
  async startAudio() {
    if (this.wireBusy || this.host.locked() || !this.host.radio()) return;
    if (this.host.surveyActive()) {
      this.host.notice("Stop the survey before listening.");
      return;
    }
    const radio = this.host.radio();
    const Monitor =
      radio.transport.kind === "demo" ? DemoAudioMonitor : AudioMonitor;
    this.audio = new Monitor(radio, {
      onUpdate: () => {
        this.paintAudio();
        this.host.availability();
      },
      onError: (error) => {
        this.host.notice(error.message, true);
        void this.stopAudio();
      },
      pin: $("pin").value || undefined,
    });
    this.wireBusy = true;
    this.host.invalidatePreflight();
    this.host.availability();
    try {
      // start creates/resumes AudioContext in this click's user activation.
      await this.audio.start({ pin: $("pin").value || undefined });
      if (this.audio.stats.active)
        this.host.activity(
          "Receive audio started; other radio controls paused.",
        );
    } catch (error) {
      this.host.notice(error.message, true);
      await this.stopAudio();
    }
    this.paintAudio();
  }
  async stopAudio() {
    if (this.stoppingAudio) return this.stoppingAudio;
    if (!this.audio) return;
    this.stoppingAudio = (async () => {
      try {
        await this.audio.stop();
      } catch (error) {
        this.host.notice(
          `Audio stopped with a link error: ${error.message}`,
          true,
        );
      } finally {
        this.wireBusy = false;
      }
    })();
    this.host.availability();
    await this.stoppingAudio;
    this.stoppingAudio = null;
    this.paintAudio();
    this.host.availability();
    if (this.audio.stats?.reconnectRequired && this.host.radio()) {
      await this.host.connectionLost();
      this.host.notice(
        "Audio link restoration was not confirmed. Reconnect the cable before using other controls.",
        true,
      );
    }
  }
  paintAudio() {
    const stats = this.audio?.stats || {};
    $("audio-state").textContent = stats.state || "Stopped";
    facts($("audio-stats"), [
      ["Source", stats.source],
      ["Recording", `${(stats.durationSeconds || 0).toFixed(1)} / 300 s`],
      ["Audio blocks", stats.blocks ?? 0],
      ["Wire gaps", stats.lost ?? 0],
      ["Invalid blocks", stats.invalid ?? 0],
      [
        "Buffer",
        stats.captureFull ? "Full · first five minutes retained" : "Available",
      ],
    ]);
  }
  async poll(tab) {
    if (tab === "events" && $("events-follow").checked) {
      try {
        await this.readEvents();
      } catch (error) {
        $("events-follow").checked = false;
        this.host.notice(`Event following stopped: ${error.message}`, true);
      }
    }
  }
}
