// Run: node --test tests/  (after npm run build:main)
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

// updater.js imports electron and electron-updater, which need the Electron runtime.
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return { app: {}, ipcMain: {}, net: {} };
  if (request === "electron-updater") return { autoUpdater: {} };
  return realLoad.call(this, request, ...rest);
};
const { compareVersions, newerVersions } = require("../dist/updater.js");

const feed = (...tags) => tags.map((t) =>
  `<entry><link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/${t}"/></entry>`).join("");

test("semver order with pre-releases", () => {
  const order = ["0.9.2-beta.17", "1.0.0-beta.2", "1.0.0-rc.1", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.1"];
  for (let i = 1; i < order.length; i++) assert.ok(compareVersions(order[i - 1], order[i]) < 0, order[i]);
  assert.strictEqual(compareVersions("1.0.0-rc.2", "v1.0.0-rc.2"), 0);
});

test("an rc build moves to the next rc and to the final release", () => {
  const xml = feed("v1.0.0-rc.3", "v1.0.0-rc.2", "v0.9.2-beta.17");
  assert.deepStrictEqual(newerVersions(xml, "1.0.0-rc.2"), ["1.0.0-rc.3"]);
  assert.deepStrictEqual(newerVersions(feed("v1.0.0") + xml, "1.0.0-rc.2"), ["1.0.0", "1.0.0-rc.3"]);
});

test("a final build ignores pre-releases and older releases", () => {
  assert.deepStrictEqual(newerVersions(feed("v1.1.0-rc.1", "v1.0.0", "v0.9.0"), "1.0.0"), []);
  assert.deepStrictEqual(newerVersions(feed("v1.0.1", "v1.1.0-rc.1"), "1.0.0"), ["1.0.1"]);
});
