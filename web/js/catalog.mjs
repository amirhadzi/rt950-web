const PROFILE_LABELS = Object.freeze({
  "tx-bench": "TX + bench diagnostics",
  "rx-game": "Receive-only + test room",
  "tx-digital-data-144": "C4FM receive data · analogue TX · no digital voice · experimental 144 MHz clock",
  "tx-digital-data-dstar-144": "D-STAR/C4FM receive data · analogue TX · no digital voice · experimental 144 MHz clock",
});

export function firmwareProfileLabel(kind) {
  if (!Object.hasOwn(PROFILE_LABELS, kind))
    throw new Error("Unknown firmware profile.");
  return PROFILE_LABELS[kind];
}

// Fetch decodes HTTP compression before exposing the body stream. Content-Length
// can describe compressed wire bytes; verify the actual decoded package instead.
export async function readFirmwareDownload(response, expectedBytes) {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 ||
      expectedBytes > 8 * 1024 * 1024)
    throw new Error("Invalid firmware download size.");
  if (!response.ok)
    throw new Error(`Firmware download failed (${response.status}).`);
  const reader = response.body?.getReader();
  if (!reader)
    throw new Error("Streaming downloads are unavailable. Select a local package.");
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expectedBytes)
        throw new Error("Firmware download exceeds the verified size.");
      chunks.push(value);
    }
    if (total !== expectedBytes)
      throw new Error("Firmware download size differs from the release catalog.");
  } catch (error) {
    try { await reader.cancel(); } catch { /* Preserve the original failure. */ }
    throw error;
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function validateCatalog(value, baseUrl) {
  if (
    !value ||
    value.schema !== 1 ||
    !Array.isArray(value.releases) ||
    value.releases.length > 20
  )
    throw new Error("Unsupported release catalog.");
  const base = new URL(baseUrl);
  const result = [];
  for (const release of value.releases) {
    if (
      typeof release.tag !== "string" ||
      !release.tag ||
      release.tag.length > 100 ||
      typeof release.name !== "string" ||
      !Array.isArray(release.assets) ||
      release.assets.length > 10
    )
      throw new Error("Invalid release record.");
    const notes = new URL(release.notesUrl);
    if (
      notes.protocol !== "https:" ||
      notes.hostname !== "github.com" ||
      notes.username ||
      notes.password
    )
      throw new Error("Invalid release notes link.");
    const assets = release.assets.map((a) => {
      if (
        !Object.hasOwn(PROFILE_LABELS, a.kind) ||
        a.name !== `rt950-community-${a.kind}-unsigned.ffw` ||
        typeof a.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(a.sha256) ||
        !Number.isInteger(a.bytes) ||
        a.bytes < 1 ||
        a.bytes > 8 * 1024 * 1024 ||
        typeof a.url !== "string" ||
        !/^firmware\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.ffw$/.test(a.url) ||
        a.url.split("/").includes("..")
      )
        throw new Error("Invalid firmware catalog entry.");
      const url = new URL(a.url, base);
      if (
        url.origin !== base.origin ||
        !url.pathname.startsWith(new URL("firmware/", base).pathname)
      )
        throw new Error("Firmware must be hosted with this client.");
      return { ...a, url: url.href, sha256: a.sha256.toLowerCase() };
    });
    result.push({
      ...release,
      prerelease: release.prerelease === true,
      notesUrl: notes.href,
      assets,
    });
  }
  return result;
}
