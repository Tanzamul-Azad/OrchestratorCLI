const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");

function run(file, args, options = {}) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 30000, windowsHide: true, ...options });
}

function verifyWindows(file) {
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, ORCHESTRATOR_VERIFY_FILE: file };
  delete env.PSModulePath;
  const status = run(powershell, [
    "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; (Get-AuthenticodeSignature -LiteralPath $env:ORCHESTRATOR_VERIFY_FILE).Status",
  ], { env }).trim();
  if (status !== "Valid") throw new Error("Authenticode verification failed (" + status + "): " + file);
}

function verifyMac(app) {
  run("codesign", ["--verify", "--deep", "--strict", app]);
  const details = spawnSync("codesign", ["-dv", "--verbose=4", app], { encoding: "utf8", timeout: 30000 });
  if (details.status !== 0 || !details.stderr.includes("Authority=Developer ID Application:")) {
    throw new Error("A Developer ID Application signature is required: " + app);
  }
  run("xcrun", ["stapler", "validate", app]);
}

exports.default = async function releaseGate(context) {
  if (process.env.ORCHESTRATOR_PUBLIC_RELEASE !== "1") return [];
  const files = context.artifactPaths;
  if (process.platform === "win32") {
    const installers = files.filter((name) => name.endsWith(".exe"));
    if (!installers.length) throw new Error("No Windows installer was produced.");
    const installedApp = path.join(context.outDir, "win-unpacked", "AI Orchestrator.exe");
    for (const file of [installedApp, ...installers]) verifyWindows(file);
  } else if (process.platform === "darwin") {
    if (!files.some((name) => name.endsWith(".dmg")) || !files.some((name) => name.endsWith(".zip"))) {
      throw new Error("The macOS release requires a DMG and an update ZIP.");
    }
    const apps = fs.readdirSync(context.outDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^mac(?:-|$)/.test(entry.name))
      .map((entry) => path.join(context.outDir, entry.name, "AI Orchestrator.app"))
      .filter((app) => fs.existsSync(app));
    if (!apps.length) throw new Error("The macOS app bundle was not produced.");
    for (const app of apps) verifyMac(app);
  } else {
    throw new Error("The verified public pipeline supports Windows and macOS.");
  }
  return [];
};
