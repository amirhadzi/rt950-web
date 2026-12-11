// Build-time GitHub access only. This module is never copied into the website.
import { createHash } from "node:crypto";

export const NEUTRAL_FILES = Object.freeze({
  "tx-bench": "rt950-community-tx-bench-unsigned.ffw",
  "rx-game": "rt950-community-rx-game-unsigned.ffw",
  "tx-digital-data-144": "rt950-community-tx-digital-data-144-unsigned.ffw",
  "tx-digital-data-dstar-144": "rt950-community-tx-digital-data-dstar-144-unsigned.ffw",
});
const HASH = /^[0-9a-f]{64}$/;
const BUILD = /^[0-9a-f]{16}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_METADATA = 512 * 1024;
const MAX_FIRMWARE = 4 * 1024 * 1024;
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

export function repositoryName(value) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value ?? "") ||
    value.includes("..")
  ) {
    throw new Error("Expected GitHub owner/repository");
  }
  return value;
}

export function releaseTag(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9_-])?$/.test(value) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  ) {
    throw new Error(
      "Release tag must be a portable path segment of at most 80 characters",
    );
  }
  return value;
}

export function parseChecksums(bytes) {
  const entries = new Map();
  for (const line of Buffer.from(bytes).toString("utf8").split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([0-9a-f]{64}) [ *]([^\x00-\x1f]+)$/.exec(line);
    if (!match || entries.has(match[2]))
      throw new Error("Invalid or duplicate checksum entry");
    // Unrelated entries are never used as paths or copied into the site.
    entries.set(match[2], match[1]);
  }
  return entries;
}

function selectedProfiles(manifest) {
  if (
    !manifest ||
    !COMMIT.test(manifest.implementation_commit ?? "") ||
    !COMMIT.test(manifest.upstream_revision ?? "") ||
    !Array.isArray(manifest.profiles)
  ) {
    throw new Error("Invalid release manifest");
  }
  const selected = [];
  const seen = new Set();
  for (const p of manifest.profiles) {
    if (!p || !Object.hasOwn(NEUTRAL_FILES, p.kind)) continue;
    if (
      p.firmware_name !== NEUTRAL_FILES[p.kind] ||
      typeof p.firmware_sha256 !== "string" ||
      !HASH.test(p.firmware_sha256) ||
      typeof p.build_id !== "string" ||
      !BUILD.test(p.build_id) ||
      seen.has(p.kind)
    ) {
      throw new Error("Invalid, non-neutral or duplicate firmware profile");
    }
    seen.add(p.kind);
    selected.push(p);
  }
  if (!selected.length)
    throw new Error("Manifest contains no supported neutral firmware");
  return selected;
}

function assetNamed(assets, name) {
  const matches = assets.filter((a) => a.name === name);
  if (
    matches.length !== 1 ||
    !Number.isSafeInteger(matches[0].id) ||
    matches[0].id <= 0
  ) {
    throw new Error(`Missing or duplicate release asset: ${name}`);
  }
  return matches[0];
}

async function downloadChecked(download, asset, limit) {
  if (
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > limit ||
    asset.state !== "uploaded"
  ) {
    throw new Error(`Invalid release asset size/state: ${asset.name}`);
  }
  const bytes = Buffer.from(await download(asset, limit));
  if (bytes.length !== asset.size || bytes.length > limit)
    throw new Error(`Release asset size mismatch: ${asset.name}`);
  return bytes;
}

// download(asset, limit) is injected so packaging tests need no network or credentials.
export async function releaseCatalog({
  repository,
  releases,
  download,
  channel = "stable",
  limit = 3,
}) {
  repositoryName(repository);
  if (!["stable", "experimental"].includes(channel))
    throw new Error("Unknown release channel");
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 5 ||
    !Array.isArray(releases)
  )
    throw new Error("Invalid release limit/list");
  const catalog = { schema: 1, releases: [] };
  const files = new Map();
  const candidates = releases
    .filter(
      (r) =>
        r?.draft === false &&
        (r.prerelease === false ||
          (channel === "experimental" && r.prerelease === true)) &&
        typeof r.published_at === "string" &&
        Number.isFinite(Date.parse(r.published_at)),
    )
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  const tags = new Set();
  for (const release of candidates) {
    if (catalog.releases.length === limit) break;
    if (!Array.isArray(release.assets))
      throw new Error("Release assets are missing");
    if (!release.assets.some((a) => a.name === "manifest.json")) continue; // Non-firmware release.
    const tag = releaseTag(release.tag_name);
    if (tags.has(tag.toLowerCase())) throw new Error("Duplicate release tag");
    tags.add(tag.toLowerCase());
    const manifestAsset = assetNamed(release.assets, "manifest.json");
    const checksumAssets = release.assets.filter((a) =>
      ["SHA256SUMS", "SHA256SUMS.txt"].includes(a.name),
    );
    if (checksumAssets.length !== 1)
      throw new Error("Release needs exactly one SHA256SUMS asset");
    const checksumAsset = assetNamed(release.assets, checksumAssets[0].name);
    const sums = parseChecksums(
      await downloadChecked(download, checksumAsset, MAX_METADATA),
    );
    const rawManifest = await downloadChecked(
      download,
      manifestAsset,
      MAX_METADATA,
    );
    if (sums.get("manifest.json") !== sha256(rawManifest))
      throw new Error("Release manifest checksum mismatch");
    const profiles = selectedProfiles(JSON.parse(rawManifest.toString("utf8")));
    const assets = [];
    for (const profile of profiles) {
      const name = profile.firmware_name;
      if (sums.get(name) !== profile.firmware_sha256)
        throw new Error("Manifest and firmware checksum disagree");
      const asset = assetNamed(release.assets, name);
      const bytes = await downloadChecked(download, asset, MAX_FIRMWARE);
      if (sha256(bytes) !== profile.firmware_sha256)
        throw new Error(`Firmware checksum mismatch: ${name}`);
      const url = `firmware/${tag}/${name}`;
      files.set(url, bytes);
      assets.push({
        name,
        url,
        sha256: profile.firmware_sha256,
        bytes: bytes.length,
        kind: profile.kind,
        buildId: profile.build_id,
      });
    }
    catalog.releases.push({
      tag,
      name: typeof release.name === "string" ? release.name.slice(0, 160) : tag,
      publishedAt: release.published_at,
      prerelease: release.prerelease,
      notesUrl: `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`,
      assets,
    });
  }
  return { catalog, files };
}

async function boundedBody(response, max) {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))
    throw new Error("GitHub response exceeds size limit");
  const chunks = [];
  let count = 0;
  for await (const chunk of response.body ?? []) {
    count += chunk.length;
    if (count > max) throw new Error("GitHub response exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// GitHub's asset API may return a 302 to its binary host. Never forward the API
// token to that host, and never follow a redirect to an arbitrary service.
export async function githubBytes(
  url,
  {
    token,
    accept = "application/vnd.github+json",
    max = MAX_METADATA,
    fetchImpl = fetch,
  } = {},
) {
  let current = new URL(url);
  if (
    current.origin !== "https://api.github.com" ||
    current.username ||
    current.password
  )
    throw new Error("Expected GitHub API URL");
  for (let hop = 0; hop < 4; hop++) {
    const headers = {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "rt950-static-release-builder",
    };
    if (current.origin === "https://api.github.com" && token)
      headers.Authorization = `Bearer ${token}`;
    const response = await fetchImpl(current, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("GitHub redirect lacks a location");
      const next = new URL(location, current);
      if (
        next.protocol !== "https:" ||
        next.port ||
        next.username ||
        next.password ||
        ![
          "api.github.com",
          "release-assets.githubusercontent.com",
          "objects.githubusercontent.com",
        ].includes(next.hostname)
      ) {
        throw new Error("Untrusted release asset redirect");
      }
      await response.body?.cancel();
      current = next;
      continue;
    }
    if (!response.ok)
      throw new Error(`GitHub request failed (${response.status})`);
    return boundedBody(response, max);
  }
  throw new Error("Too many GitHub redirects");
}

export async function githubCatalog(
  repository,
  { token = process.env.GH_TOKEN, channel = "stable", fetchImpl = fetch } = {},
) {
  repositoryName(repository);
  const base = `https://api.github.com/repos/${repository}`;
  const releases = [];
  // Bound the query and total hosted size. Only the latest three eligible
  // releases among the most recent 100 API entries are considered.
  for (let page = 1; page <= 5; page++) {
    const list = JSON.parse(
      (
        await githubBytes(`${base}/releases?per_page=20&page=${page}`, {
          token,
          fetchImpl,
          max: 2 * MAX_METADATA,
        })
      ).toString("utf8"),
    );
    if (!Array.isArray(list)) throw new Error("Invalid GitHub release list");
    releases.push(...list);
    if (list.length < 20) break;
  }
  return releaseCatalog({
    repository,
    releases,
    channel,
    download: (asset, max) =>
      githubBytes(`${base}/releases/assets/${asset.id}`, {
        token,
        fetchImpl,
        max,
        accept: "application/octet-stream",
      }),
  });
}
