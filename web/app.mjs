import { SerialTransport, BleTransport } from "./js/transports.mjs";
import { Radio } from "./js/radio.mjs";
import { parseFirmware, parseBackup } from "./js/firmware.mjs";
import { prepareUpdate, FirmwareFlasher } from "./js/flasher.mjs";
import {
  ObservationCapture,
  parseFrequencies,
  parseSurvey,
} from "./js/observations.mjs";
import {
  validateCatalog,
  firmwareProfileLabel,
  readFirmwareDownload,
} from "./js/catalog.mjs?v=0.1.0-2";
import { DemoRadio } from "./js/demo.mjs";
import { FeatureConsole } from "./js/features.mjs";
import { StockInstallUI } from "./js/stock-install-ui.mjs";

const $ = (id) => document.getElementById(id);
let radio = null,
  transport = null,
  busy = false,
  flashing = false,
  polling = false,
  pollingPromise = null,
  tab = "start",
  pollErrors = 0,
  ownedSurveyRun = null;
let features = null;
let stock = null;
let firmware = null,
  backup = null,
  preflight = null,
  abortUpdate = null,
  canCancel = false;
let capture = new ObservationCapture(),
  waterfall = [],
  priorSamples = new Map(),
  surveyRunning = false;
const MAX_FILE = 8 * 1024 * 1024;

function element(tag, text, className) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
}
function activity(message, error = false) {
  const li = element("li");
  if (error) li.className = "error";
  li.append(
    element("time", new Date().toLocaleTimeString()),
    document.createTextNode(String(message)),
  );
  $("activity").prepend(li);
  while ($("activity").children.length > 100)
    $("activity").lastElementChild.remove();
  $("activity-count").textContent = String($("activity").children.length);
}
function notice(message, error = false) {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = false;
}
function clearNotice() {
  $("notice").hidden = true;
}
function invalidPreflight() {
  preflight = null;
  $("preflight-summary").hidden = true;
  availability();
}
function availability() {
  const connected = !!radio;
  const locked = busy || flashing || !!features?.wireBusy || !!stock?.active;
  document
    .querySelectorAll("[data-radio]")
    .forEach(
      (b) =>
        (b.disabled = !connected || locked || b.dataset.unavailable === "true"),
    );
  $("connect-serial").disabled =
    connected || locked || !globalThis.isSecureContext || !navigator.serial;
  $("connect-ble").disabled =
    connected || locked || !globalThis.isSecureContext || !navigator.bluetooth;
  $("connect-serial").hidden = connected;
  $("connect-ble").hidden = connected;
  $("disconnect").hidden = !connected;
  $("disconnect").disabled = locked;
  $("demo").disabled = locked || connected;
  $("welcome-demo").disabled = locked || connected;
  $("refresh-releases").disabled = locked;
  $("preflight").disabled =
    locked ||
    transport?.kind !== "serial" ||
    !firmware ||
    !backup ||
    !$("same-radio").checked ||
    (!firmware.signed && !$("allow-unsigned").checked);
  $("install").disabled = locked || !preflight;
  for (const id of [
    "firmware-file",
    "backup-file",
    "marker-file",
    "icons-file",
    "same-radio",
    "allow-unsigned",
    "pin",
  ])
    $(id).disabled = locked;
  $("cancel-update").hidden = !flashing;
  $("cancel-update").disabled = !canCancel;
  $("export-jsonl").disabled = capture.records.length < 2;
  $("export-csv").disabled = !capture.latest.size;
  $("clear-capture").disabled = busy || flashing;
  document
    .querySelectorAll("[data-release-file]")
    .forEach((b) => (b.disabled = locked));
  features?.availability({ busy: busy || !!stock?.active, flashing, connected });
  stock?.availability();
}
async function action(fn, { label } = {}) {
  if (busy || flashing || features?.wireBusy || stock?.active) return;
  busy = true;
  availability();
  clearNotice();
  try {
    if (pollingPromise) await pollingPromise;
    await fn();
    if (label) activity(label);
  } catch (error) {
    notice(error.message || String(error), true);
    activity(error.message || String(error), true);
  } finally {
    busy = false;
    availability();
  }
}
function connectedDisplay(label) {
  $("connection-label").textContent = label;
  $("connection-dot").className =
    "status-dot " + (transport?.kind === "demo" ? "demo" : "on");
  $("transport-tag").textContent =
    transport?.kind === "serial"
      ? "USB SERIAL"
      : transport?.kind === "ble"
        ? "BLUETOOTH LE"
        : "SYNTHETIC DEMO";
}
async function disconnect({ stopOwned = true, audioStopped = false } = {}) {
  if (!audioStopped) await features?.stopAudio();
  const previous = radio;
  if (ownedSurveyRun !== null && previous) {
    if (stopOwned) {
      try {
        const current = parseSurvey(await previous.command("survey")).header;
        if (current.run === ownedSurveyRun && current.running) {
          await previous.command("survey stop");
          const stopped = parseSurvey(await previous.command("survey")).header;
          if (stopped.run !== ownedSurveyRun || stopped.running)
            throw new Error("Stop was not confirmed");
          activity("Browser-started survey stopped before disconnect.");
        }
      } catch (error) {
        notice(
          `Survey stop is unconfirmed: ${error.message}. Stop it on the radio.`,
          true,
        );
        activity("Survey restoration unconfirmed at disconnect.", true);
      }
    } else {
      notice(
        "Connection lost while this client’s survey was running. Stop the survey on the radio; restoration is unconfirmed.",
        true,
      );
      activity("Survey may still be running on the radio.", true);
    }
  }
  radio = null;
  transport = null;
  invalidPreflight();
  surveyRunning = false;
  ownedSurveyRun = null;
  if (previous) {
    try {
      await previous.close();
    } catch (error) {
      activity(`Connection closed: ${error.message}`, true);
    }
  }
  $("connection-dot").className = "status-dot";
  $("connection-label").textContent = "Not connected";
  $("readback-dot").className = "status-dot";
  $("last-read").textContent = "Disconnected · last readback retained";
  $("transport-tag").textContent = "—";
  capture.gap("device_disconnected");
  availability();
}
async function connect(kind) {
  if (busy || flashing || features?.wireBusy || stock?.active || radio) return;
  // requestPort/requestDevice remain in the click's user activation, before any await.
  const pending =
    kind === "serial"
      ? SerialTransport.request()
      : kind === "ble"
        ? BleTransport.request()
        : Promise.resolve(null);
  await action(async () => {
    const selected = await pending;
    transport = selected || { kind: "demo", slow: false };
    const next = kind === "demo" ? new DemoRadio() : new Radio(transport);
    try {
      await next.connect({
        pin: $("pin").value || undefined,
        name: "RT950 Web",
      });
      radio = next;
      pollErrors = 0;
      capture.connection(kind);
      features.reset(kind);
      waterfall = [];
      priorSamples.clear();
      invalidPreflight();
      connectedDisplay(
        kind === "demo" ? "Demo · no radio connected" : "Radio connected",
      );
      await refresh();
      notice(
        kind === "demo"
          ? "Demo mode uses synthetic samples. No radio connection is open."
          : "Connected. Controls and measurements stay local to this browser.",
      );
      activity(`Connected via ${kind === "demo" ? "synthetic demo" : kind}.`);
    } catch (error) {
      try {
        await next.close();
      } catch {}
      radio = null;
      transport = null;
      throw error;
    }
  });
}
function renderStatus(status) {
  $("info-active").textContent = status.active || "—";
  $("info-tx").textContent = status.keyed ? `Keyed: ${status.keyed}` : "Idle";
  $("screen-name").textContent = status.screen || "CONNECTED";
  $("last-read").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  $("readback-dot").className =
    "status-dot " + (transport?.kind === "demo" ? "demo" : "on");
}
function renderUi(ui) {
  features?.render(ui);
  $("full-readback").textContent = (ui.lines || []).join("\n");
  const display = $("radio-display");
  display.replaceChildren();
  for (const c of ui.cards || []) {
    const card = element(
      "div",
      undefined,
      "radio-slot" + (c.active ? " active" : ""),
    );
    const head = element("div", undefined, "slot-head");
    head.append(
      element("span", `${c.slot} · ${c.head || "Receiver"}`),
      element("span", c.state || ""),
    );
    card.append(head);
    const freq = element("div", c.freq || "—", "slot-frequency");
    freq.append(element("small", "MHz"));
    card.append(freq);
    display.append(card);
  }
  for (const row of ui.rows || []) {
    const node = element(
      "div",
      undefined,
      "radio-row" + (row.sel ? " selected" : ""),
    );
    node.append(
      element("span", row.name || ""),
      element("span", row.value || ""),
    );
    display.append(node);
  }
  if (!display.childElementCount)
    display.append(element("pre", (ui.lines || []).join("\n"), "screen-extra"));
  const hints = (ui.hints || [])
    .map((h) => (Array.isArray(h) ? h.join(" ") : String(h)))
    .join("  ·  ");
  if (hints) display.append(element("div", hints, "screen-hints"));
  for (const popup of [ui.toast, ui.popup])
    if (popup)
      display.append(
        element(
          "div",
          [popup.head, popup.body].filter(Boolean).join(" — "),
          "screen-toast",
        ),
      );
  const diag = (ui.lines || []).filter((l) =>
    /^(audio |adcraw |flexstage |cal )/.test(l),
  );
  $("diagnostics").textContent = diag.length
    ? diag.join("\n")
    : "This firmware did not return extended reception counters in its current readback.";
}
async function refresh() {
  if (!radio) return;
  const current = radio;
  renderStatus(await current.status());
  renderUi(await current.ui());
  await features?.drawing();
  $("info-version").textContent = current.info?.version || "—";
  const variant =
    current.info?.flavour ||
    (typeof current.info?.build === "string" ? current.info.build : "unknown");
  let buildId = "ID unavailable";
  if (current.link?.uiText) {
    try {
      const diagnostics = await current.link.uiText(4);
      buildId = diagnostics.match(/\bbuild=([a-f0-9]{16})\b/i)?.[1] || buildId;
    } catch (error) {
      activity(`Build identity readback unavailable: ${error.message}`);
    }
  }
  $("info-build").textContent =
    `${buildId} · ${variant}${current.info?.bench ? " · bench" : ""}`;
}
async function keys(sequence) {
  for (const key of sequence) await radio.press(key);
  await refresh();
}
function switchTab(name) {
  if (
    !["start", "first-install", "update", "recovery", "control", "survey", "events", "pictures", "audio", "firmware"].includes(
      name,
    )
  )
    name = "start";
  tab = name;
  document
    .querySelectorAll(".tab-panel")
    .forEach((p) => (p.hidden = p.id !== `tab-${name}`));
  document.querySelectorAll("[data-tab]").forEach((b) => {
    const selected = b.dataset.tab === name ||
      (b.dataset.tab === "start" && ["first-install", "update", "recovery"].includes(name));
    b.classList.toggle("active", selected);
    if (selected) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  const heading = document.querySelector(`#tab-${name} h1`);
  if (heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
  if (name === "survey") drawWaterfall();
}

function drawWaterfall() {
  const canvas = $("waterfall"),
    ctx = canvas.getContext("2d");
  if (!ctx) return;
  const width = canvas.width,
    height = canvas.height;
  ctx.fillStyle = "#0b1417";
  ctx.fillRect(0, 0, width, height);
  const count = capture.previous?.channels || 4,
    cellW = width / count,
    rowH = 7;
  ctx.strokeStyle = "#1d3034";
  ctx.lineWidth = 1;
  for (let x = 0; x <= count; x++) {
    ctx.beginPath();
    ctx.moveTo(x * cellW, 0);
    ctx.lineTo(x * cellW, height);
    ctx.stroke();
  }
  ctx.fillStyle = "#708a8b";
  ctx.font = "12px monospace";
  ctx.textAlign = "center";
  for (let i = 0; i < count; i++)
    ctx.fillText(String(i + 1), (i + 0.5) * cellW, 20);
  for (let r = 0; r < waterfall.length; r++)
    for (let c = 0; c < count; c++) {
      const v = waterfall[r][c],
        y = height - (waterfall.length - r) * rowH;
      if (v === null || v === undefined) {
        ctx.fillStyle = "#172327";
        ctx.fillRect(c * cellW + 1, y, cellW - 2, rowH - 1);
        continue;
      }
      const t = Math.max(0, Math.min(1, (v + 125) / 75));
      ctx.fillStyle = `rgb(${Math.round(20 + 180 * t)},${Math.round(60 + 170 * t)},${Math.round(57 + 75 * t)})`;
      ctx.fillRect(c * cellW + 1, y, cellW - 2, rowH - 1);
    }
  if (!waterfall.length) {
    ctx.fillStyle = "#6e8788";
    ctx.font = "14px monospace";
    ctx.fillText("Waiting for observations", width / 2, height / 2);
  }
}
function renderSurvey(result) {
  const { header, rows, issues, reset } = result;
  surveyRunning = !!header.running;
  if (
    ownedSurveyRun !== null &&
    (header.run !== ownedSurveyRun || !header.running)
  )
    ownedSurveyRun = null;
  if (reset) {
    waterfall = [];
    priorSamples.clear();
  }
  $("survey-state").textContent = header.running ? "RUNNING" : "STOPPED";
  const row = Array(header.channels).fill(null);
  for (const r of rows) {
    if (r.samples > 0 && r.samples > (priorSamples.get(r.channel) ?? 0))
      row[r.channel] = r.peak_dbm;
    priorSamples.set(r.channel, r.samples);
  }
  waterfall.push(row);
  if (waterfall.length > 32) waterfall.shift();
  drawWaterfall();
  $("sample-count").textContent = rows
    .reduce((s, r) => s + r.samples, 0)
    .toLocaleString();
  $("observed-time").textContent =
    (rows.reduce((s, r) => s + r.observed_ms, 0) / 1000).toFixed(1) + " s";
  $("gap-count").textContent = String(capture.gaps);
  $("survey-caption").textContent = issues.length
    ? `Incomplete snapshot: ${issues.join(" ")}`
    : `Run ${header.run} · ${(header.elapsed_ms / 1000).toFixed(1)} s elapsed · ${header.channels} channels · cell colour is cumulative peak when new samples arrive.`;
  const tbody = $("survey-rows");
  tbody.replaceChildren();
  for (const r of rows) {
    const tr = element("tr");
    for (const v of [
      r.channel + 1,
      (r.freq_hz / 1e6).toFixed(5),
      r.peak_dbm ?? "—",
      (r.observed_ms / 1000).toFixed(2) + " s",
      r.observed_ms
        ? ((100 * r.busy_ms) / r.observed_ms).toFixed(1) + "%"
        : "—",
      r.samples,
      r.visits,
      r.gaps,
    ])
      tr.append(element("td", String(v)));
    tbody.append(tr);
  }
  if (!rows.length) {
    const td = element("td", "No observations yet.", "table-empty");
    td.colSpan = 8;
    const tr = element("tr");
    tr.append(td);
    tbody.append(tr);
  }
  availability();
}
async function readSurvey() {
  const current = radio,
    epoch = capture.epoch,
    session = capture;
  const reply = await current.command("survey");
  if (current === radio && session === capture && epoch === capture.epoch)
    renderSurvey(capture.accept(reply));
}
function saveLocal(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = element("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function fileSummary(id, lines) {
  $(id).textContent = lines.filter(Boolean).join("\n");
  $(id).hidden = false;
}
async function loadFirmware(bytes, name, expected) {
  firmware = null;
  invalidPreflight();
  $("firmware-summary").hidden = true;
  if (bytes.byteLength > MAX_FILE)
    throw new Error("Firmware package exceeds the 8 MiB limit.");
  const parsed = await parseFirmware(bytes);
  if (
    expected &&
    (parsed.sha256.toLowerCase() !== expected.sha256 ||
      parsed.byteLength !== expected.bytes)
  )
    throw new Error(
      "The hosted firmware does not match its release checksum and size.",
    );
  firmware = parsed;
  fileSummary("firmware-summary", [
    name,
    `${parsed.byteLength.toLocaleString()} bytes · ${parsed.signed ? "Verified signature" : "Unsigned community package"}`,
    `SHA-256 ${parsed.sha256}`,
    `Parts: ${parsed.parts.map((p) => p.name).join(", ")}`,
  ]);
  notice(
    "Package structure and embedded checksums verified. Select this radio’s recovery backup next.",
  );
  activity(`Firmware package validated: ${name}`);
}
async function loadBackup() {
  backup = null;
  invalidPreflight();
  $("backup-summary").hidden = true;
  const file = $("backup-file").files[0];
  if (!file) return;
  if (file.size > 16 * 1024 * 1024)
    throw new Error("Backup exceeds the 16 MiB limit.");
  const companions = {};
  for (const [key, id] of [
    ["marker", "marker-file"],
    ["icons", "icons-file"],
  ]) {
    const f = $(id).files[0];
    if (f) {
      if (f.size > 1024 * 1024) throw new Error("Companion file is too large.");
      companions[key] = await f.arrayBuffer();
    }
  }
  backup = await parseBackup(await file.arrayBuffer(), file.name, companions);
  fileSummary("backup-summary", [
    `${backup.name} · ${backup.format}`,
    `${backup.byteLength.toLocaleString()} bytes · SHA-256 ${backup.sha256}`,
    backup.uid
      ? `Backup radio ID: ${backup.uid}`
      : "Backup identity is not recorded; same-handset confirmation is required.",
    ...(backup.warnings || []),
  ]);
  activity("Recovery backup validated locally.");
}
async function releases() {
  const box = $("releases");
  box.replaceChildren(element("p", "Loading release catalog…", "muted"));
  try {
    const response = await fetch("./catalog.json", { cache: "no-store" });
    if (!response.ok)
      throw new Error(
        "The hosted release catalog is not available yet. Local package selection is available below.",
      );
    const releases = validateCatalog(
      await response.json(),
      new URL("./", location.href),
    );
    box.replaceChildren();
    if (!releases.length) {
      box.append(
        element(
          "p",
          "No firmware releases are published in this catalog yet. You can select a verified local .ffw package below.",
          "muted",
        ),
      );
      return;
    }
    for (const release of releases)
      for (const asset of release.assets) {
        const row = element("div", undefined, "release-entry"),
          text = element("div");
        text.append(
          element(
            "strong",
            `${release.name} · ${firmwareProfileLabel(asset.kind)}`,
          ),
        );
        text.append(
          element(
            "p",
            `${release.prerelease ? "Experimental · " : ""}${release.tag} · ${(asset.bytes / 1024).toFixed(0)} KiB · ${asset.buildId || ""}`,
          ),
        );
        const notes = element("a", "Release notes ↗");
        notes.href = release.notesUrl;
        notes.target = "_blank";
        notes.rel = "noopener noreferrer";
        text.append(notes);
        const button = element("button", "Use this release");
        button.dataset.releaseFile = "1";
        button.addEventListener("click", () =>
          action(async () => {
            const response = await fetch(asset.url, { cache: "no-store" });
            const bytes = await readFirmwareDownload(response, asset.bytes);
            await loadFirmware(bytes.buffer, asset.name, asset);
          }),
        );
        row.append(text, button);
        box.append(row);
      }
  } catch (error) {
    box.replaceChildren(element("p", error.message, "muted"));
  } finally {
    availability();
  }
}
async function install() {
  if (!preflight || busy || flashing || features?.wireBusy || stock?.active) return;
  flashing = true;
  canCancel = true;
  abortUpdate = new AbortController();
  availability();
  clearNotice();
  $("update-progress").hidden = false;
  let wakeLock;
  try {
    if (pollingPromise) await pollingPromise;
    try {
      wakeLock = await navigator.wakeLock?.request("screen");
    } catch {}
    await new FirmwareFlasher().install({
      transport,
      link: radio.link,
      firmware,
      backup,
      preflight,
      confirmInstall: true,
      allowUnsigned: $("allow-unsigned").checked,
      sameRadioConfirmed: $("same-radio").checked,
      pin: $("pin").value || undefined,
      signal: abortUpdate.signal,
      onProgress: (p) => {
        canCancel = p.canCancel === true;
        $("cancel-update").disabled = !canCancel;
        $("progress-stage").textContent = p.stage || "Updating";
        const percent = p.total ? Math.round((100 * p.completed) / p.total) : 0;
        $("progress-percent").textContent = percent + "%";
        $("flash-progress").value = percent;
        $("progress-message").textContent = p.message || "";
      },
    });
    notice(
      "Update completed: MCU and SPI parts verified. Reconnect to inspect the running build and your settings.",
    );
    activity("Firmware update completed and all parts verified.");
  } catch (error) {
    notice(
      `Update did not complete: ${error.message} Keep your backup and use the complete cable update/recovery procedure.`,
      true,
    );
    activity(`Firmware update incomplete: ${error.message}`, true);
  } finally {
    try {
      await wakeLock?.release();
    } catch {}
    canCancel = false;
    abortUpdate = null;
    preflight = null;
    await disconnect({ stopOwned: false });
    flashing = false;
    availability();
  }
}

features = new FeatureConsole({
  radio: () => radio,
  transport: () => transport,
  locked: () => busy || flashing || !!stock?.active,
  run: action,
  refresh,
  switchTab,
  notice,
  activity,
  availability,
  invalidPreflight,
  invalidatePreflight: invalidPreflight,
  connectionLost: () => disconnect({ stopOwned: false, audioStopped: true }),
  surveyActive: () => surveyRunning || ownedSurveyRun !== null,
});
stock = new StockInstallUI({
  blocked: () => busy || flashing || !!features?.wireBusy || !!radio,
  changed: availability,
  notice,
  activity,
});
$("connect-serial").addEventListener("click", () => connect("serial"));
$("connect-ble").addEventListener("click", () => connect("ble"));
for (const id of ["demo", "welcome-demo"])
  $(id).addEventListener("click", () => {
    if (radio || busy || flashing || features?.wireBusy || stock?.active) return;
    switchTab("control");
    connect("demo");
  });
$("disconnect").addEventListener("click", () =>
  action(async () => {
    await disconnect();
    activity("Disconnected.");
  }),
);
$("refresh").addEventListener("click", () => action(refresh));
document
  .querySelectorAll("[data-tab]")
  .forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
window.addEventListener("hashchange", () => switchTab(location.hash.slice(1)));
document.querySelectorAll("[data-key]").forEach((b) =>
  b.addEventListener("click", () =>
    action(async () => {
      await radio.press(b.dataset.key, { long: $("long-press").checked });
      await refresh();
    }),
  ),
);
document.querySelectorAll("[data-knob]").forEach((b) =>
  b.addEventListener("click", () =>
    action(async () => {
      await radio.knob(Number(b.dataset.knob));
      await refresh();
    }),
  ),
);
$("tune-form").addEventListener("submit", (e) => {
  e.preventDefault();
  action(async () => {
    const values = parseFrequencies($("frequency").value);
    if (values.length !== 1) throw new Error("Enter one tuning frequency.");
    await radio.tune({
      slot: $("tune-slot").value,
      frequencyHz: values[0],
      mode: $("tune-mode").value,
      active: true,
    });
    await refresh();
    activity("Receiver tuning applied.");
  });
});
$("go-home").addEventListener("click", () =>
  action(async () => {
    await radio.press("BACK", { long: true });
    await refresh();
  }),
);
for (const [id, seq] of [
  ["go-pages", ["MENU", "0", "4", "2", "1"]],
  ["go-quality", ["MENU", "0", "4", "2", "7"]],
])
  $(id).addEventListener("click", () =>
    action(async () => {
      await radio.press("BACK", { long: true });
      await keys(seq);
    }),
  );
for (const [id, cmd] of [
  ["select-a", "slot A active"],
  ["pager-off", "set 0 5 3 Off"],
  ["pager-on", "set 0 4 2 2 On"],
])
  $(id).addEventListener("click", () =>
    action(async () => {
      const result = await radio.command(cmd);
      notice(result.trim() || "Radio setting applied.");
      await refresh();
    }),
  );
$("survey-form").addEventListener("submit", (e) => {
  e.preventDefault();
  action(async () => {
    const frequencies = parseFrequencies($("survey-frequencies").value);
    const dwell = Number($("dwell").value),
      threshold = Number($("threshold").value);
    if (
      !Number.isInteger(dwell) ||
      dwell < 250 ||
      dwell > 10000 ||
      !Number.isInteger(threshold) ||
      threshold < -160 ||
      threshold > 20
    )
      throw new Error("Check the dwell time and busy threshold.");
    let started;
    try {
      const reply = await radio.command(
        `survey start ${dwell} ${threshold} ${frequencies.map((f) => (f / 1e6).toFixed(5)).join(" ")}`,
      );
      started = parseSurvey(reply).header;
    } catch (error) {
      throw new Error(
        `Survey start outcome is unconfirmed: ${error.message}. Check the radio and stop the survey there if necessary.`,
      );
    }
    if (!started.running)
      throw new Error("The radio refused this survey plan.");
    ownedSurveyRun = started.run;
    surveyRunning = true;
    await readSurvey();
    if (!surveyRunning)
      throw new Error("The survey stopped before the follow-up read.");
    activity(`Started a ${frequencies.length}-channel survey.`);
  });
});
$("survey-stop").addEventListener("click", () =>
  action(async () => {
    await radio.command("survey stop");
    await readSurvey();
    if (surveyRunning)
      throw new Error("The radio still reports a running survey.");
    activity("Survey stopped; receiver restoration requested by firmware.");
  }),
);
$("survey-read").addEventListener("click", () => action(readSurvey));
$("export-jsonl").addEventListener("click", () =>
  saveLocal(
    "rt950-observations.jsonl",
    capture.jsonl(),
    "application/x-ndjson",
  ),
);
$("export-csv").addEventListener("click", () =>
  saveLocal("rt950-observations.csv", capture.csv(), "text/csv"),
);
$("clear-capture").addEventListener("click", () => {
  capture = new ObservationCapture();
  if (transport) capture.connection(transport.kind);
  waterfall = [];
  priorSamples.clear();
  $("survey-rows").replaceChildren();
  $("sample-count").textContent = "0";
  $("observed-time").textContent = "0 s";
  $("gap-count").textContent = "0";
  drawWaterfall();
  availability();
  activity("Local observation history cleared.");
});
$("firmware-file").addEventListener("change", () =>
  action(async () => {
    firmware = null;
    invalidPreflight();
    const f = $("firmware-file").files[0];
    if (!f) return;
    if (f.size > MAX_FILE) throw new Error("Firmware package exceeds 8 MiB.");
    await loadFirmware(await f.arrayBuffer(), f.name);
  }),
);
for (const id of ["backup-file", "marker-file", "icons-file"])
  $(id).addEventListener("change", () => action(loadBackup));
for (const id of ["same-radio", "allow-unsigned", "pin"])
  $(id).addEventListener("change", invalidPreflight);
$("preflight").addEventListener("click", () =>
  action(async () => {
    preflight = null;
    preflight = await prepareUpdate({
      transport,
      link: radio.link,
      firmware,
      backup,
      allowUnsigned: $("allow-unsigned").checked,
      sameRadioConfirmed: $("same-radio").checked,
      pin: $("pin").value || undefined,
    });
    fileSummary("preflight-summary", [
      `Compatible radio · data layout ${preflight.layout}`,
      preflight.identity
        ? `Identity: ${typeof preflight.identity === "string" ? preflight.identity : JSON.stringify(preflight.identity)}`
        : "",
      ...(preflight.warnings || []),
      "Ready for the explicit installation step.",
    ]);
    activity("Update preflight passed. No firmware was written.");
  }),
);
$("install").addEventListener("click", install);
$("cancel-update").addEventListener("click", () => {
  if (canCancel) abortUpdate?.abort();
});
$("refresh-releases").addEventListener("click", () => action(releases));
$("clear-activity").addEventListener("click", () => {
  $("activity").replaceChildren();
  $("activity-count").textContent = "0";
});
window.addEventListener("beforeunload", (event) => {
  if (
    flashing ||
    ownedSurveyRun !== null ||
    features.wireBusy ||
    features.pictureAbort ||
    stock?.needsUnloadWarning
  ) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("resize", drawWaterfall);

async function poll() {
  if (radio && !busy && !flashing && !features.wireBusy && !polling) {
    polling = true;
    const current = radio;
    pollingPromise = (async () => {
      try {
        const status = await current.status();
        if (current === radio) {
          renderStatus(status);
          if (tab === "control" && !busy && !flashing && !features.wireBusy) {
            const ui = await current.ui();
            if (current === radio) renderUi(ui);
          }
          if (tab === "survey" && !busy && !flashing && !features.wireBusy)
            await readSurvey();
          if (!busy && !flashing && !features.wireBusy)
            await features.poll(tab);
          pollErrors = 0;
        }
      } catch (error) {
        if (current === radio) {
          pollErrors++;
          capture.gap("poll_failed");
          $("readback-dot").className = "status-dot";
          $("last-read").textContent = "Readback interrupted";
          if (!busy && !flashing && !features.wireBusy) {
            if (pollErrors === 1) {
              notice(`Radio read interrupted: ${error.message}`, true);
              activity(error.message, true);
            }
            if (pollErrors >= 3) {
              const hadSurvey = ownedSurveyRun !== null;
              await disconnect({ stopOwned: false });
              if (!hadSurvey)
                notice(
                  "Connection lost. Reconnect the radio to continue.",
                  true,
                );
            }
          }
        }
      }
    })();
    try {
      await pollingPromise;
    } finally {
      polling = false;
      pollingPromise = null;
    }
  }
  setTimeout(poll, transport?.slow ? 5000 : 2000);
}
if (!globalThis.isSecureContext || !navigator.serial || !navigator.bluetooth) {
  $("support-note").hidden = false;
  $("support-note").textContent = !globalThis.isSecureContext
    ? "Open this client over HTTPS or localhost to connect devices."
    : !navigator.serial
      ? "USB serial is unavailable in this browser. Use desktop Chrome for cable control and updates."
      : "Bluetooth is unavailable in this browser. Cable control and updates may still be available.";
}
switchTab(location.hash.slice(1));
availability();
drawWaterfall();
releases();
poll();
