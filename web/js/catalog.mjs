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
        !["tx-bench", "rx-game"].includes(a.kind) ||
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
