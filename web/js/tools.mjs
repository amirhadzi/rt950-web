// Pinned firmware ABI: screens/nav.rs MENU0, screens/signals.rs key/lines,
// uistate.rs Listener and link.rs UI selectors. No terminal commands or TX keys.
const tool = (id, label, screen, digits, info, requires) =>
  Object.freeze({
    id,
    label,
    screen,
    keys: Object.freeze(digits ? ["MENU", "0", ...digits.split("")] : []),
    info,
    ...(requires ? { requires } : {}),
  });
export const TOOLS = Object.freeze([
  tool("home", "Receiver", "Home", "", "Receiver slots"),
  tool(
    "signals",
    "Signals",
    "Signals",
    "39",
    "RF levels, pulse timing and receive decoders",
    "hacker",
  ),
  tool(
    "morse",
    "Morse",
    "Signals",
    "39",
    "Receive Morse tone, key state and decoded overs",
    "hacker",
  ),
  tool(
    "repeaters",
    "Repeater finder",
    "Repeaters",
    "27",
    "Offline directory ordered by distance",
    "hacker",
  ),
  tool("gps", "GPS", "Gps", "62", "Radio position and satellite readback"),
  tool(
    "scope",
    "Band scope",
    "Scope",
    "316",
    "Sequential sweep and marker; takes the active receiver",
  ),
  tool(
    "counter",
    "Frequency counter",
    "Counter",
    "32",
    "Firmware frequency measurement; takes the receiver",
  ),
  tool(
    "tone",
    "Tone search",
    "ToneSearch",
    "35",
    "CTCSS/DCS detection; opening does not store a tone",
  ),
  tool(
    "acars",
    "ACARS",
    "Acars",
    "38",
    "Aircraft messages decoded by the firmware",
  ),
  tool(
    "sstv",
    "SSTV",
    "Sstv",
    "37",
    "Receiver and stored pictures; this shortcut does not send",
  ),
  tool(
    "pager",
    "Pager inbox",
    "Log",
    "421",
    "Event log filtered to received pages",
  ),
  tool("log", "Event log", "Log", "41", "Firmware event log"),
]);
export const SIGNALS_PAGES = Object.freeze([
  "levels",
  "pulses",
  "morse",
  "rtty",
  "psk31",
]);
export const DRAWING_NOTICE =
  "Firmware layout approximation: browser fonts and icon boxes, not a pixel mirror. Bitmap images and some graph primitives are absent from readback.";
const MAX_TEXT = 65536,
  MAX_LINES = 512,
  MAX_ITEMS = 512;

function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function linesOf(input) {
  let lines;
  if (typeof input === "string") {
    insist(input.length <= MAX_TEXT, "UI readback exceeds size limit");
    lines = input.split(/\r?\n/);
  } else if (Array.isArray(input?.lines)) lines = input.lines;
  else if (typeof input?.text === "string") return linesOf(input.text);
  else return [];
  insist(
    lines.length <= MAX_LINES &&
      lines.every((line) => typeof line === "string" && line.length <= 4096) &&
      lines.reduce((n, line) => n + line.length, 0) <= MAX_TEXT,
    "UI readback exceeds size limit",
  );
  return lines.filter(Boolean);
}
function unquote(text) {
  return text.slice(1, -1).replace(/\\(.)/gs, "$1");
}
// Keep quoted display strings (including numeric IDs with leading zeroes), and
// retain every repeated record; the ordinary screen parser stores only the last.
function record(line) {
  const fields = Object.create(null),
    args = [];
  const tokens =
    /([^\s"=]+)=("(?:[^"\\]|\\.)*"|[^\s"]*)|("(?:[^"\\]|\\.)*"|[^\s"]+)/g;
  for (const [, key, wire, arg] of line.matchAll(tokens)) {
    if (key === undefined) args.push(arg.startsWith('"') ? unquote(arg) : arg);
    else
      fields[key] = wire.startsWith('"')
        ? unquote(wire)
        : /^-?\d+$/.test(wire) && Number.isSafeInteger(Number(wire))
          ? Number(wire)
          : wire;
  }
  return { kind: args.shift() ?? "", args, fields };
}
function signalPage(ui) {
  const s =
    linesOf(ui)
      .map(record)
      .find((r) => r.kind === "signals")?.fields ?? ui?.signals;
  if (!s) return null;
  return s.page === "digital" ? String(s.mode).toLowerCase() : s.page;
}
async function screen(radio) {
  insist(
    typeof radio?.press === "function" && typeof radio?.ui === "function",
    "Connect to a radio with full UI readback",
  );
  const ui = await radio.ui();
  insist(
    typeof ui?.screen?.id === "string",
    "Radio returned no full screen identity",
  );
  return ui;
}
async function navigate(radio, definition) {
  await screen(radio); // Refuse unsupported/compact-only connections before keys.
  await radio.press("BACK", { long: true });
  insist(
    (await screen(radio)).screen.id === "Home",
    "Return to the receiver before opening a tool",
  );
  for (const key of definition.keys) await radio.press(key);
  const ui = await screen(radio);
  insist(
    ui.screen.id === definition.screen,
    `${definition.label} is unavailable or was not opened by this firmware`,
  );
  return ui;
}
export async function openTool(radio, id) {
  if (id === "signal") id = "signals"; // Local-console name retained for callers.
  const definition = TOOLS.find((item) => item.id === id);
  insist(definition, "Unknown radio tool");
  if (id === "morse") return selectSignalsPage(radio, "morse");
  return navigate(radio, definition);
}
export async function selectSignalsPage(radio, page) {
  insist(SIGNALS_PAGES.includes(page), "Unsupported Signals page");
  let ui = await screen(radio),
    from = ui.screen.id === "Signals" ? signalPage(ui) : null;
  if (!SIGNALS_PAGES.includes(from)) {
    ui = await navigate(
      radio,
      TOOLS.find((item) => item.id === "signals"),
    );
    from = signalPage(ui);
    insist(from === "levels", "Signals did not open its RF levels page");
  }
  if (from === page) return ui;
  const path = [];
  const digital = ["levels", "rtty", "psk31"];
  if (digital.includes(from) && digital.includes(page)) {
    path.push(
      ...Array((digital.indexOf(page) - digital.indexOf(from) + 3) % 3).fill(
        "5",
      ),
    );
  } else {
    if (from === "pulses") path.push("MENU");
    else if (from === "morse") path.push("STAR");
    else if (from === "rtty") path.push("5", "5");
    else if (from === "psk31") path.push("5");
    if (page === "pulses") path.push("MENU");
    else if (page === "morse") path.push("STAR");
    else if (page === "rtty") path.push("5");
    else if (page === "psk31") path.push("5", "5");
  }
  // At most four short keys; no retry/cycling loop if the firmware differs.
  for (const key of path) await radio.press(key);
  ui = await screen(radio);
  insist(
    ui.screen.id === "Signals" && signalPage(ui) === page,
    "Signals page changed or is unsupported; refresh before trying again",
  );
  return ui;
}

const show = (value) =>
  value === undefined || value === null || value === "" ? "—" : String(value);
const unit = (value, suffix) =>
  value === undefined || value === null || value === ""
    ? "—"
    : `${value} ${suffix}`;
const yes = (value) => (value === undefined ? "—" : value ? "Yes" : "No");
const mhz10 = (value) =>
  Number.isSafeInteger(value) ? (value / 100000).toFixed(5) : "—";
const widths = (value) =>
  /^\d+,\d+$/.test(String(value ?? ""))
    ? String(value)
        .split(",")
        .map((v) => (Number(v) / 1000).toFixed(1))
        .join(" / ") + " ms"
    : "—";
function tone(value) {
  if (!Number.isInteger(value) || value < 0 || value > 65535) return "—";
  if (!value) return "Carrier";
  if (value & 0x8000)
    return `DCS ${(value & 0x1ff).toString(8).padStart(3, "0")}${value & 0x4000 ? "I" : "N"}`;
  return `${(value / 10).toFixed(1)} Hz`;
}
const HEADINGS = {
  scope: "Band scope",
  counter: "Frequency counter",
  tsearch: "Tone search",
  acars: "ACARS",
  sstv: "SSTV",
  adcraw: "Raw ADC",
  flexstage: "FLEX decode stages",
};
const FIELDS = {
  scope: [
    ["centre", "Centre", "MHz"],
    ["step", "Step", "Hz"],
    ["bars", "Bars"],
    ["swept", "Observed bars"],
    ["blank", "Blank bars"],
    ["sweeps", "Sweeps"],
    ["marker", "Marker", "MHz"],
    ["listen", "Listening", yes],
  ],
  counter: [
    ["freq", "Frequency", "MHz"],
    ["s", "Signal"],
    ["meter", "Meter"],
    ["live", "Live", yes],
    ["hold", "Held", yes],
  ],
  tsearch: [
    ["slot", "Slot"],
    ["found", "Detected tone"],
    ["s", "Signal"],
    ["open", "Squelch open", yes],
    ["hits", "Recent tones"],
    ["ask", "Awaiting tone selection", yes],
  ],
  acars: [
    ["page", "Page"],
    ["n", "Messages"],
    ["sel", "Selected index"],
    ["freq", "Receive frequency", "MHz"],
    ["slot", "Slot"],
    ["radio", "Decoding", yes],
    ["scan", "Scan frequency", "MHz"],
    ["warn", "Status"],
    ["text", "Text filter", yes],
    ["flight", "Flight"],
    ["reg", "Registration"],
    ["label", "Label"],
    ["up", "Uplink", yes],
    ["crc", "CRC valid", yes],
    ["blocks", "Blocks"],
    ["data", "Binary data", yes],
  ],
  sstv: [
    ["view", "Picture slot"],
    ["page", "Page"],
    ["slot", "Picture type"],
    ["mode", "Stored mode"],
    ["lines", "Stored lines"],
    ["complete", "Complete", yes],
    ["rx", "Receiving mode"],
    ["rx_slot", "Receiving slot"],
    ["rx_lines", "Received lines"],
    ["forced", "Forced mode"],
    ["held", "Squelch held", yes],
    ["send", "Selected send mode"],
    ["tx", "Transmitting mode"],
    ["frame", "Transmit line"],
  ],
};

// Plain display data only. Callers render strings with textContent, never HTML.
export function toolDetails(ui) {
  const lines = linesOf(ui),
    records = lines.map(record);
  const by = (kind) => records.filter((r) => r.kind === kind);
  const first = (kind) => by(kind)[0];
  const result = {
    screen: ui?.screen?.id ?? first("screen")?.args[0] ?? "",
    page: null,
    groups: [],
    tables: [],
    notes: [],
  };
  const group = (title, pairs) => result.groups.push({ title, pairs });
  const table = (title, columns, rows) => {
    if (rows.length) result.tables.push({ title, columns, rows });
  };
  const s = first("signals")?.fields;
  if (s) {
    result.page = s.page === "digital" ? String(s.mode).toLowerCase() : s.page;
    if (s.page === "levels") {
      group("RF levels", [
        ["Level", unit(s.now, "dBm")],
        ["Noise floor", unit(s.floor, "dBm")],
        ["Burst interval", s.every ? unit(s.every, "ms") : "—"],
      ]);
      table(
        "Bursts",
        ["Age", "Duration", "Peak"],
        by("burst").map(({ fields: f }) => ({
          cells: [unit(f.ago, "s"), unit(f.ms, "ms"), unit(f.dbm, "dBm")],
          selected: false,
        })),
      );
    } else if (s.page === "pulses") {
      const p = first("pulses")?.fields ?? {};
      group("Pulse timing", [
        ["Sampler", s.ready ? "Ready" : "Waiting"],
        [
          "Sample period",
          Number.isFinite(s.sample_us) ? unit(s.sample_us / 1000, "ms") : "—",
        ],
        [
          "Minimum pulse",
          Number.isFinite(s.min_us) ? unit(s.min_us / 1000, "ms") : "—",
        ],
        ["Class", lines.find((l) => l.startsWith("pattern="))?.slice(8) ?? "—"],
        ["Pulses", show(p.n)],
        ["Other widths", show(p.other)],
        ["Pulse widths", widths(p.on_us)],
        ["Gap widths", widths(p.gap_us)],
      ]);
    } else if (s.page === "morse") {
      group("Morse", [
        ["Tone", s.hz ? unit(s.hz, "Hz") : "—"],
        ["Key", s.key ? "Down" : "Up"],
      ]);
      table(
        "Decoded overs",
        ["Text", "Speed", "Tone", "Age"],
        by("over").map(({ args, fields: f }) => ({
          cells: [
            show(args[0]),
            unit(f.wpm, "WPM"),
            unit(f.hz, "Hz"),
            unit(f.ago, "s"),
          ],
          selected: false,
        })),
      );
    } else if (s.page === "digital") {
      group("Digital receive", [
        ["Mode", show(s.mode)],
        ["Enabled", yes(s.enabled)],
        ["RTTY reversed", yes(s.reverse)],
      ]);
      table(
        "Decoded text",
        ["Text"],
        by("text").map(({ args }) => ({
          cells: [show(args[0])],
          selected: false,
        })),
      );
      result.notes.push(
        "RTTY/PSK31 use the active FM/NFM slot at 30 MHz or above, while receiving. This page does not configure an HF decoder.",
      );
    }
    result.notes.push(
      "Signals reports receiver samples and decoded text; RF bursts do not establish occupancy or protocol identity.",
    );
  }
  const repeaters = by("repeater");
  table(
    "Nearby repeaters",
    ["Name", "Distance", "RX MHz", "TX MHz", "Offset MHz", "Tone", "Type"],
    repeaters.map(({ args, fields: f }) => ({
      cells: [
        show(args[0]),
        Number.isFinite(f.m) ? unit((f.m / 1000).toFixed(1), "km") : "—",
        mhz10(f.rx10),
        mhz10(f.tx10),
        Number.isSafeInteger(f.rx10) && Number.isSafeInteger(f.tx10)
          ? ((f.tx10 - f.rx10) / 100000).toFixed(3)
          : "—",
        tone(f.tone),
        show(f.kind),
      ],
      selected: f.sel === 1,
    })),
  );
  for (const line of lines)
    if (
      [
        "Repeater database empty",
        "Waiting for a position",
        "No repeaters nearby",
      ].includes(line)
    )
      result.notes.push(line);
  const gps = first("gps"),
    position = first("pos"),
    near = first("near");
  if (gps || position || result.screen === "Gps")
    group("GPS", [
      ["GNSS", show(first("bar")?.fields.gps ?? ui?.bar?.gps)],
      ["Status", show(gps?.args[0])],
      ["Age", show(gps?.fields.age)],
      ["Latitude", show(position?.args[0])],
      ["Longitude", show(position?.args[1])],
      ["Nearest waypoint", show(near?.args[0])],
      ["Distance", show(near?.args[1])],
    ]);
  table(
    "Satellites",
    ["System", "PRN", "Elevation", "Azimuth", "SNR", "Used"],
    by("sat")
      .filter((r) => ["GPS", "BDS"].includes(r.args[0]))
      .map(({ args, fields: f }) => ({
        cells: [
          args[0],
          show(f.prn),
          unit(f.el, "°"),
          unit(f.az, "°"),
          show(f.snr),
          yes(f.used),
        ],
        selected: f.used === 1,
      })),
  );
  for (const [kind, title] of Object.entries(HEADINGS)) {
    const f = first(kind)?.fields;
    if (!f) continue;
    const definitions =
      FIELDS[kind] ?? Object.keys(f).map((k) => [k, k.replaceAll("_", " ")]);
    group(
      title,
      definitions
        .filter(([key]) => Object.hasOwn(f, key))
        .map(([key, label, format]) => [
          label,
          typeof format === "function"
            ? format(f[key])
            : format
              ? unit(f[key], format)
              : show(f[key]),
        ]),
    );
  }
  if (result.screen === "Scope")
    result.notes.push(
      "Scope samples frequencies sequentially and takes the active receiver. Readback provides summary values, not the complete RF waterfall.",
    );
  if (result.screen === "Repeaters")
    result.notes.push(
      "Results depend on the installed offline database and the radio's available position. Tuning a result is a separate keypad action.",
    );
  if (result.screen === "Sstv")
    result.notes.push(
      "This readback describes picture state. The drawing stream does not contain stored picture pixels.",
    );
  const rowRecords = by("row").map(({ args }) => {
    const a = [...args];
    if (/^\d+$/.test(a[0] ?? "")) a.shift();
    return {
      cells: [show(a[0]), show(a[1])],
      selected: a.slice(2).includes("sel"),
    };
  });
  const fallbackRows = Array.isArray(ui?.rows)
    ? ui.rows
        .slice(0, MAX_LINES)
        .map((r) => ({
          cells: [show(r.name), show(r.value)],
          selected: !!(r.sel ?? r.selected),
        }))
    : [];
  table(
    "Screen rows",
    ["Label", "Value"],
    rowRecords.length ? rowRecords : fallbackRows,
  );
  if (!result.groups.length && !result.tables.length && !result.notes.length)
    result.notes.push(
      "No detailed records in this readback. Refresh the full screen or use the ordinary keypad controls.",
    );
  return result;
}

function drawingItem(item) {
  insist(
    item && ["text", "fill", "icon"].includes(item.kind),
    "Invalid drawing command",
  );
  const { x, y, width, height } = item;
  insist(
    [x, y, width, height].every(Number.isSafeInteger) &&
      Math.abs(x) <= 4096 &&
      Math.abs(y) <= 4096 &&
      width > 0 &&
      height > 0 &&
      width <= 4096 &&
      height <= 4096,
    "Drawing rectangle exceeds bounds",
  );
  const color = (value) =>
    Number.isInteger(value) && value >= 0 && value <= 65535;
  if (item.kind === "text")
    insist(
      Number.isInteger(item.font) &&
        item.font >= 0 &&
        item.font <= 15 &&
        color(item.fg) &&
        (item.bg === null || color(item.bg)) &&
        typeof item.text === "string" &&
        item.text.length <= 512 &&
        !/[\x00-\x1f]/.test(item.text),
      "Invalid drawing text",
    );
  else insist(color(item.color), "Invalid drawing colour");
  return { ...item };
}
export function parseFirmwareDrawing(input) {
  const items = [];
  // Sticky matching prevents malformed commands from being silently skipped.
  const command =
    /(-?\d+),(-?\d+),(\d+),(\d+),(?:(\d+),([0-9a-f]{4}),(-|[0-9a-f]{4}),("(?:[^"\\]|\\.)*")|([0-9a-f]{4})(,o)?)(?=\s|$)/iy;
  for (const line of linesOf(input)) {
    if (!/^t(?:\s|$)/.test(line)) continue;
    let at = 1;
    while (at < line.length) {
      while (/\s/.test(line[at] ?? "") && at < line.length) at++;
      if (at === line.length) break;
      command.lastIndex = at;
      const match = command.exec(line);
      insist(match, "Malformed firmware drawing command");
      const [, x, y, width, height, font, fg, bg, label, color, icon] = match;
      const rect = {
        x: Number(x),
        y: Number(y),
        width: Number(width),
        height: Number(height),
      };
      const item =
        label !== undefined
          ? {
              ...rect,
              kind: "text",
              font: Number(font),
              fg: parseInt(fg, 16),
              bg: bg === "-" ? null : parseInt(bg, 16),
              text: unquote(label),
            }
          : {
              ...rect,
              kind: icon ? "icon" : "fill",
              color: parseInt(color, 16),
            };
      items.push(drawingItem(item));
      insist(items.length <= MAX_ITEMS, "Too many firmware drawing commands");
      at = command.lastIndex;
    }
  }
  return items;
}
export async function readFirmwareDrawing(radio) {
  const link = radio?.link ?? radio;
  insist(
    typeof link?.uiText === "function",
    "Firmware drawing readback is unavailable",
  );
  return parseFirmwareDrawing(
    await link.uiText(3, {
      maxBytes: MAX_TEXT,
      maxChunks: 512,
      timeoutMs: 120000,
    }),
  );
}
export function rgb565Css(value) {
  insist(
    Number.isInteger(value) && value >= 0 && value <= 65535,
    "Invalid RGB565 colour",
  );
  return `rgb(${Math.round(((value >>> 11) * 255) / 31)}, ${Math.round((((value >>> 5) & 63) * 255) / 63)}, ${Math.round(((value & 31) * 255) / 31)})`;
}
export function drawFirmwareScreen(canvas, input) {
  const raw = Array.isArray(input)
    ? input
    : Array.isArray(input?.texts)
      ? input.texts
      : parseFirmwareDrawing(input);
  insist(raw.length <= MAX_ITEMS, "Too many firmware drawing commands");
  const items = raw.map(drawingItem);
  insist(
    canvas && typeof canvas.getContext === "function",
    "A drawing canvas is required",
  );
  canvas.width = 240;
  canvas.height = 320;
  const ctx = canvas.getContext("2d");
  insist(ctx, "Canvas drawing is unavailable");
  ctx.fillStyle = "#152025";
  ctx.fillRect(0, 0, 240, 320);
  ctx.textBaseline = "middle";
  let count = 0;
  for (const item of items) {
    const x = Math.max(0, item.x),
      y = Math.max(0, item.y);
    const width = Math.min(240, item.x + item.width) - x,
      height = Math.min(320, item.y + item.height) - y;
    if (width <= 0 || height <= 0) continue;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    if (item.kind === "text") {
      if (item.bg !== null) {
        ctx.fillStyle = rgb565Css(item.bg);
        ctx.fillRect(x, y, width, height);
      }
      ctx.fillStyle = rgb565Css(item.fg);
      const size = Math.max(
        6,
        Math.min(
          item.height - 2,
          [12, 12, 15, 22, 26, 17, 26, 28, 46, 40][item.font] ?? 12,
        ),
      );
      ctx.font = `${[1, 2].includes(item.font) ? "bold " : ""}${size}px monospace`;
      ctx.fillText(item.text, item.x, item.y + item.height / 2, item.width);
    } else {
      ctx.fillStyle = rgb565Css(item.color);
      // The wire carries an icon's bounding box, never its bitmap mask.
      if (item.kind === "icon") {
        ctx.strokeStyle = ctx.fillStyle;
        ctx.lineWidth = 1;
        ctx.strokeRect(
          x + 0.5,
          y + 0.5,
          Math.max(0, width - 1),
          Math.max(0, height - 1),
        );
      } else ctx.fillRect(x, y, width, height);
    }
    ctx.restore();
    count++;
  }
  return {
    width: 240,
    height: 320,
    commands: count,
    approximate: true,
    notice: DRAWING_NOTICE,
  };
}
