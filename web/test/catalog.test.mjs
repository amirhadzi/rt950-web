import test from "node:test";
import assert from "node:assert/strict";
import { validateCatalog } from "../js/catalog.mjs";
const asset = {
  kind: "rx-game",
  name: "rt950-community-rx-game-unsigned.ffw",
  url: "firmware/v1/rt950-community-rx-game-unsigned.ffw",
  sha256: "a".repeat(64),
  bytes: 1234,
  buildId: "test",
};
const make = (a) => ({
  schema: 1,
  releases: [
    {
      tag: "v1",
      name: "Release",
      notesUrl: "https://github.com/example/radio/releases/tag/v1",
      prerelease: true,
      assets: [a],
    },
  ],
});
test("catalog works under a GitHub Pages repository prefix", () => {
  const r = validateCatalog(make(asset), "https://example.github.io/radio/");
  assert.equal(
    r[0].assets[0].url,
    "https://example.github.io/radio/" + asset.url,
  );
  assert.equal(r[0].prerelease, true);
});
test("catalog rejects cross-origin URLs, traversal, unverified or personal firmware", () => {
  for (const a of [
    { ...asset, url: "https://evil.example/file.ffw" },
    { ...asset, url: "firmware/../file.ffw" },
    { ...asset, url: "firmware/%2e%2e/file.ffw" },
    { ...asset, sha256: "" },
    { ...asset, name: "personal.ffw" },
    { ...asset, bytes: 1e10 },
  ])
    assert.throws(() =>
      validateCatalog(make(a), "https://example.github.io/radio/"),
    );
});
test("empty catalog is a real no-release state", () =>
  assert.deepEqual(
    validateCatalog({ schema: 1, releases: [] }, "https://example.github.io/"),
    [],
  ));
