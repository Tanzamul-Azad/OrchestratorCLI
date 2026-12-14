const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Build the Microsoft Store package on Windows x64.");
}

const preview = process.argv.includes("--preview");
const packageName = preview ? "TanzamulAzad.OrchestratorPreview" : process.env.ORCHESTRATOR_STORE_PACKAGE_NAME;
const publisher = preview ? "CN=Orchestrator Preview" : process.env.ORCHESTRATOR_STORE_PUBLISHER;
const publisherName = preview ? "Orchestrator Preview" : process.env.ORCHESTRATOR_STORE_PUBLISHER_NAME;
const version = preview ? "1.0.0.0" : process.env.ORCHESTRATOR_STORE_VERSION;
if (!packageName || !/^[a-z\d.-]{3,50}$/i.test(packageName) ||
    !publisher || !publisherName || !version || !/^\d+\.\d+\.\d+\.0$/.test(version) ||
    version.split(".").some((part) => Number(part) > 65535) || Number(version.split(".")[0]) < 1) {
  throw new Error("Set the Partner Center package name, publisher, display name and four-part version ending in .0. Use --preview for a local build.");
}

const desktop = path.resolve(__dirname, "..");
const output = path.join(desktop, "..", "temp", preview ? "windows-store-preview" : "windows-store-" + version);
fs.mkdirSync(output, { recursive: true });
const configPath = path.join(output, "electron-builder.json");
const label = preview ? "Orchestrator Preview" : "Orchestrator";
const config = require("../package.json").build;
fs.writeFileSync(configPath, JSON.stringify({
  ...config,
  productName: label,
  extraMetadata: { version: version.split(".").slice(0, 3).join(".") },
  buildVersion: version,
  directories: { ...config.directories, output },
  win: { ...config.win, target: "appx", signExecutable: false },
  appx: {
    identityName: packageName,
    applicationId: "Orchestrator",
    publisher,
    publisherDisplayName: publisherName,
    displayName: label,
    artifactName: preview ? "Orchestrator-Preview-x64.msix" : "Orchestrator-Store-x64.msix",
    minVersion: "10.0.19041.0",
  },
  publish: null,
}, null, 2));

const options = {
  cwd: desktop,
  stdio: "inherit",
  env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
};
execFileSync(process.execPath, [process.env.npm_execpath, "run", "build"], options);
execFileSync(process.execPath, [
  require.resolve("electron-builder/cli.js"), "--config", configPath, "--win", "appx", "--x64", "--publish", "never",
], options);
console.log("Microsoft Store package output:", output);
