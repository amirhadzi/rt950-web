import { SerialTransport } from "./transports.mjs";
import { parseFirmware, BTF_MAX } from "./firmware.mjs";
import { validateCatalog, readFirmwareDownload, firmwareProfileLabel } from "./catalog.mjs";
import { STOCK_READER, validateReaderImage, validateStockRecoveryImage, installStockReader, StockReaderClient } from "./stock-reader.mjs";
import { createStockBackup, verifySavedStockBackup } from "./stock-backup.mjs";
import { prepareStockInstall, FirmwareFlasher } from "./flasher.mjs";
import { prepareStockSsb } from "./stock-ssb.mjs";

// The stock flow owns its cable from selection until completion/disconnect.
// It never shares a reader transport with the control console's polling loop.
export class StockInstallUI {
  constructor({ blocked, changed, notice, activity, document: doc = document }) {
    Object.assign(this, { blocked, changed, notice, activity, doc });
    this.$ = (id) => doc.getElementById(`stock-${id}`);
    this.busy = false;
    this.transport = null;
    this.reader = null;
    this.firmware = null;
    this.stockHash = null;
    this.stockSsb = null;
    this.captured = null;
    this.savedBytes = null;
    this.prepared = null;
    this.readerWritten = false;
    this.readerReady = false;
    this.communityWritten = false;
    this.done = false;
    this.canCancel = false;
    const click = (id, fn) => this.$(id).addEventListener("click", fn);
    const change = (id, fn) => this.$(id).addEventListener("change", fn);
    change("recovery-file", () => this.run(() => this.loadStock()));
    change("firmware-file", () => this.run(() => this.loadFirmwareFile()));
    click("latest", () => this.run(() => this.loadLatest()));
    click("connect", () => this.connect());
    click("reader-install", () => this.run(() => this.installReader()));
    click("reader-resume", () => this.run(async () => {
      this.reader = new StockReaderClient({ transport: this.transport });
      await this.reader.inspect({ signal: this.abort.signal, onProgress: (p) => this.progress(p) });
      this.readerWritten = true;
      this.readerReady = true;
      this.message("Backup reader found. Continue with Read original backup.");
    }));
    click("capture", () => this.run(() => this.capture()));
    click("save", () => this.save());
    change("saved-file", () => this.run(() => this.verifySaved()));
    click("check", () => this.run(() => this.check()));
    click("install", () => this.run(() => this.install()));
    click("disconnect", () => this.run(() => this.close()));
    click("cancel", () => { if (this.canCancel) this.abort?.abort(); });
    for (const id of ["stock-confirm", "reader-confirm", "unsigned", "install-confirm", "ssb-skip"])
      change(id, () => { this.prepared = null; this.availability(); });
    this.availability();
  }
  get active() { return this.busy || !!this.transport; }
  get needsUnloadWarning() { return this.active || (!!this.captured && !this.savedBytes); }
  message(text, error = false) {
    this.$("status").textContent = text;
    this.$("status").classList.toggle("error", error);
    if (error) this.showStatus();
  }
  showStatus() {
    this.$("status").scrollIntoView?.({ block: "center", behavior: "smooth" });
  }
  availability() {
    const locked = this.busy || this.blocked();
    const connected = !!this.transport;
    const readyFiles = !!this.stockHash && !!this.firmware;
    for (const id of ["recovery-file", "firmware-file", "latest"])
      this.$(id).disabled = locked || connected || this.readerWritten;
    this.$("connect").disabled = locked || connected || !readyFiles || this.done || this.communityWritten ||
      !globalThis.isSecureContext || !navigator.serial;
    this.$("disconnect").disabled = locked || !connected;
    for (const id of ["stock-confirm", "reader-confirm", "unsigned", "install-confirm", "ssb-skip"])
      this.$(id).disabled = locked;
    const needsSsbChoice = !!this.stockSsb && !this.stockSsb.available;
    this.$("ssb-warning").hidden = !needsSsbChoice;
    this.$("reader-install").disabled = locked || !connected || !readyFiles ||
      this.readerReady || this.communityWritten || !this.$("stock-confirm").checked || !this.$("reader-confirm").checked ||
      (needsSsbChoice && !this.$("ssb-skip").checked);
    this.$("reader-resume").disabled = locked || !connected || this.readerReady || this.communityWritten;
    this.$("capture").disabled = locked || !connected || !this.readerReady || this.communityWritten;
    this.$("save").disabled = locked || !this.captured;
    this.$("saved-file").disabled = locked || !this.captured || this.communityWritten;
    this.$("check").disabled = locked || !connected || !this.readerReady || !this.savedBytes || !this.firmware ||
      this.communityWritten || !this.$("install-confirm").checked ||
      (needsSsbChoice && !this.$("ssb-skip").checked) ||
      (!this.firmware.signed && !this.$("unsigned").checked);
    this.$("install").disabled = locked || !this.prepared || this.communityWritten;
    this.$("cancel").disabled = !this.busy || !this.canCancel;
    this.$("cancel").hidden = !this.busy;
  }
  async run(fn) {
    if (this.busy || this.blocked()) return;
    this.busy = true;
    this.abort = new AbortController();
    this.canCancel = false;
    this.changed();
    this.availability();
    let wake;
    try {
      try { wake = await navigator.wakeLock?.request("screen"); } catch {}
      await fn();
    } catch (error) {
      const recovery = this.communityWritten
        ? " Keep the original backup. Installation is incomplete; follow Recovery before another write."
        : this.readerWritten && !this.readerReady
          ? " A reader write was attempted, but startup is unconfirmed. Reconnect to the reader if it starts, or retry the same pinned reader upload. Keep your matching stock BTF for recovery."
        : this.readerWritten
          ? " The backup reader remains installed. You can retry the read or reconnect to the reader. Returning to stock needs your matching stock BTF."
          : "";
      this.message(`${error.message}${recovery}`, true);
      this.activity(`First installation: ${error.message}`, true);
    } finally {
      try { await wake?.release(); } catch {}
      this.busy = false;
      this.canCancel = false;
      this.abort = null;
      this.changed();
      this.availability();
    }
  }
  progress(p) {
    this.canCancel = p.canCancel === true;
    this.$("cancel").disabled = !this.canCancel;
    const meter = this.$("progress");
    if (p.total) meter.value = Math.round(100 * p.completed / p.total);
    else meter.removeAttribute("value");
    this.message(`${p.stage || "Working"}: ${p.message || "Please wait"}`);
  }
  async localFile(id, max) {
    const file = this.$(id).files[0];
    if (!file) throw new Error("Select the requested file first.");
    if (!file.size || file.size > max) throw new Error("The selected file has an unsupported size.");
    return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
  }
  async loadStock() {
    this.stockHash = null;
    this.stockSsb = null;
    this.$("ssb-skip").checked = false;
    this.$("recovery-summary").textContent = "";
    const file = await this.localFile("recovery-file", BTF_MAX);
    const recovery = await validateStockRecoveryImage(file.bytes);
    this.stockSsb = await prepareStockSsb(file.bytes);
    this.stockHash = recovery.sha256;
    this.$("recovery-summary").textContent = `${file.name}: valid RT-950 image structure. SHA-256 ${this.stockHash}. Confirm the model and version with its supplier; this check cannot establish that it is your original stock release.\n${this.stockSsb.available ? "Supported SSB receive patch found. It will be transferred locally and verified to retain USB/LSB/CW reception." : "No supported SSB receive patch found. Choose a different matching stock file, or explicitly continue without USB/LSB/CW reception below."}`;
  }
  async acceptFirmware(bytes, name, expected) {
    this.firmware = null;
    this.prepared = null;
    const parsed = await parseFirmware(bytes);
    if (expected && (parsed.sha256 !== expected.sha256 || parsed.byteLength !== expected.bytes))
      throw new Error("The firmware download does not match the release checksum and size.");
    this.firmware = parsed;
    this.$("firmware-summary").textContent = `${name}\n${parsed.signed ? "Verified signature" : "Unsigned community package"}\nSHA-256 ${parsed.sha256}`;
  }
  async loadFirmwareFile() {
    this.firmware = null;
    this.$("firmware-summary").textContent = "";
    this.$("release-notes").hidden = true;
    const file = await this.localFile("firmware-file", 8 * 1024 * 1024);
    await this.acceptFirmware(file.bytes, file.name);
  }
  async loadLatest() {
    this.firmware = null;
    this.$("firmware-summary").textContent = "";
    this.$("release-notes").hidden = true;
    const response = await fetch("./catalog.json", { cache: "no-store" });
    if (!response.ok) throw new Error("Release catalog unavailable. Select a downloaded .ffw file.");
    const releases = validateCatalog(await response.json(), location.href);
    const release = releases.find((r) => r.assets.some((a) => a.kind === "tx-digital-data-dstar-144"));
    const asset = release?.assets.find((a) => a.kind === "tx-digital-data-dstar-144");
    if (!asset) throw new Error("No D-STAR/C4FM community release is listed. Select a downloaded .ffw file.");
    const bytes = await readFirmwareDownload(await fetch(asset.url, { cache: "no-store" }), asset.bytes);
    await this.acceptFirmware(bytes, `${release.tag}: ${firmwareProfileLabel(asset.kind)}`, asset);
    this.$("release-notes").href = release.notesUrl;
    this.$("release-notes").hidden = false;
    this.message("Release downloaded and checked. Read its notes before continuing.");
  }
  connect() {
    if (this.active || this.blocked() || !this.stockHash || !this.firmware || this.done || this.communityWritten) return;
    // Keep the port chooser within the actual click's activation.
    const pending = SerialTransport.request();
    return this.run(async () => {
      this.transport = await pending;
      this.reader = null;
      this.readerReady = false;
      this.prepared = null;
      this.message("Cable open. Select Install backup reader, or reconnect to a reader already installed by this flow.");
    });
  }
  async installReader() {
    this.showStatus();
    if (!this.$("stock-confirm").checked || !this.$("reader-confirm").checked || !this.stockHash)
      throw new Error("Confirm the original firmware and recovery file before installing the reader.");
    if (this.stockSsb && !this.stockSsb.available && !this.$("ssb-skip").checked)
      throw new Error("Confirm whether to continue without the stock SSB receive patch.");
    if (this.communityWritten) throw new Error("Community writing has begun. Use Recovery instead of the stock reader.");
    this.readerReady = false;
    this.prepared = null;
    const response = await fetch(STOCK_READER.path, { cache: "no-store" });
    const image = await validateReaderImage(await readFirmwareDownload(response, STOCK_READER.bytes));
    try {
      await installStockReader({ transport: this.transport, reader: image, confirmReaderWrite: true,
        signal: this.abort.signal, onProgress: (p) => {
          if (p.wrote) this.readerWritten = true;
          this.progress(p);
        } });
    } catch (error) {
      if (error.wrote) this.readerWritten = true;
      throw error;
    }
    this.readerWritten = true;
    this.readerReady = true;
    this.reader = new StockReaderClient({ transport: this.transport });
    this.message("Backup reader installed. The original program has been replaced; original stored data has not been written. Continue with Read original backup.");
  }
  async capture() {
    this.showStatus();
    if (!this.readerReady || this.communityWritten) throw new Error("Reconnect to the installed reader before capturing original data.");
    this.captured = null;
    this.savedBytes = null;
    this.prepared = null;
    this.$("saved-file").value = "";
    if (!this.reader) this.reader = new StockReaderClient({ transport: this.transport });
    const read = await this.reader.capture({ signal: this.abort.signal, onProgress: (p) => this.progress(p) });
    this.captured = await createStockBackup({ ...read, readerSha256: STOCK_READER.sha256, stockFirmwareSha256: this.stockHash });
    this.$("backup-summary").textContent = `${read.capacity / 1024 / 1024} MiB original storage, original marker and menu icons captured.\nBackup SHA-256 ${this.captured.summary.sha256}`;
    this.message("Backup read and independently checked. Save the .fbin file, then select that saved file below to verify it.");
  }
  save() {
    if (this.busy || !this.captured) return;
    const url = URL.createObjectURL(new Blob([this.captured.bytes], { type: "application/octet-stream" }));
    const a = this.doc.createElement("a");
    a.href = url;
    a.download = `rt950-original-${this.captured.summary.sha256.slice(0, 12)}.fbin`;
    this.doc.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    this.message("Save the download somewhere safe. Now select that saved .fbin file below; a download alone does not pass verification.");
  }
  async verifySaved() {
    this.savedBytes = null;
    this.prepared = null;
    const file = await this.localFile("saved-file", 12 * 1024 * 1024);
    await verifySavedStockBackup(file.bytes, this.captured);
    this.savedBytes = file.bytes;
    this.message("Saved backup verified byte for byte against this capture. Keep a second copy and your stock BTF. Complete the installation acknowledgements, then check the radio.");
  }
  async check() {
    this.showStatus();
    this.prepared = null;
    if (!this.$("install-confirm").checked) throw new Error("Confirm the installation consequences first.");
    if (this.stockSsb && !this.stockSsb.available && !this.$("ssb-skip").checked)
      throw new Error("Confirm whether to continue without USB/LSB/CW reception.");
    this.message("Checking the same handset, original data and firmware. This may take several minutes; no community firmware is written during this check.");
    this.prepared = await prepareStockInstall({
      transport: this.transport, firmware: this.firmware, capturedBackup: this.captured,
      savedBackupBytes: this.savedBytes, readerClient: this.reader,
      allowUnsigned: this.$("unsigned").checked, sameRadioConfirmed: true,
      signal: this.abort.signal, onProgress: (p) => this.progress(p),
      stockSsb: this.stockSsb?.available ? this.stockSsb : null,
    });
    this.message("Checks passed. Install community firmware is now available. Keep this handset and cable connected.");
  }
  async install() {
    this.showStatus();
    if (!this.prepared || !this.$("install-confirm").checked) throw new Error("Run the installation checks first.");
    try {
      await new FirmwareFlasher().install({
        transport: this.transport, firmware: this.firmware, ...this.prepared,
        confirmInstall: true, allowUnsigned: this.$("unsigned").checked,
        sameRadioConfirmed: true, signal: this.abort.signal,
        onProgress: (p) => { if (p.canCancel === false) this.communityWritten = true; this.progress(p); },
      });
      this.done = true;
      this.message(`Installation complete. Firmware identity, initialized storage and every package part were checked. ${this.stockSsb?.available ? "The stock SSB receive patch was verified." : "No SSB patch was imported; USB/LSB/CW reception may be unavailable."} Finish the first-run setup on the radio, then reconnect under Radio control. Check reception and enter your channels/settings. Keep the original backup and stock BTF private.`);
      this.activity("Browser first installation completed and verified.");
    } catch (error) {
      if (error.wrote) this.communityWritten = true;
      throw error;
    } finally {
      this.prepared = null;
      if (this.communityWritten) {
        try { await this.close(false); }
        catch (error) { this.activity(`Cable close failed: ${error.message}. Keep the installation result above.`, true); }
      }
    }
  }
  async close(show = true) {
    const old = this.transport;
    this.transport = null;
    this.reader = null;
    this.readerReady = false;
    this.prepared = null;
    if (old) await old.close();
    if (show) this.message(this.readerWritten && !this.done
      ? "Disconnected. The backup reader or incomplete installation remains on the radio. Keep your files; reconnect to the reader only if community writing has not begun. Otherwise use Recovery."
      : "Cable disconnected.");
  }
}
