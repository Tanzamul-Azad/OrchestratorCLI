const { Arch } = require("builder-util");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

exports.default = async function verifyPackagedResources(context) {
  const mac = context.electronPlatformName === "darwin";
  const appName = context.packager.appInfo.productFilename;
  const resources = mac
    ? path.join(context.appOutDir, appName + ".app", "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  const paths = [
    "LICENSE.txt", "central_ai.json",
    "frontend/dist/index.html", "backend/main.py", "backend/database/schema.sql",
    ...fs.readdirSync(path.join(__dirname, "../../migrations"))
      .filter((name) => name.endsWith(".sql"))
      .map((name) => "migrations/" + name),
    "backend/services/orchestrator/switching.py", "backend/services/orchestrator/worker_db.py",
    "backend/services/providers/accounts.py", "backend/services/document_context.py",
    "packaging/bootstrapper/cli_registry.json",
  ];
  for (const relative of paths) {
    if (!fs.existsSync(path.join(resources, relative))) {
      throw new Error("Missing packaged resource " + relative);
    }
  }
  for (const relative of ["shared", "backend/.env", "backend/venv"]) {
    if (fs.existsSync(path.join(resources, relative))) {
      throw new Error("Unexpected local resource in package " + relative);
    }
  }
  const windows = context.electronPlatformName === "win32";
  const python = path.join(resources, "python", windows ? "python.exe" : "bin/python3");
  if (!fs.existsSync(python)) throw new Error("The bundled Python runtime is missing.");
  if (process.platform !== context.electronPlatformName) {
    throw new Error("Build on the target OS to verify the packaged Python runtime.");
  }
  const [machine, version] = execFileSync(python, [
    "-I", "-B", "-c", [
      "import platform, runpy",
      "runpy.run_path('backend/check_runtime.py', run_name='__main__')",
      "print(platform.machine())",
      "print(platform.python_version())",
    ].join("\n"),
  ], { cwd: resources, encoding: "utf8", timeout: 15000, windowsHide: true }).trim().toLowerCase().split(/\r?\n/);
  const arch = ({ amd64: "x64", x86_64: "x64", arm64: "arm64", aarch64: "arm64" })[machine];
  if (arch !== Arch[context.arch]) {
    throw new Error("Bundled Python architecture " + machine + " does not match " + Arch[context.arch]);
  }
  if (version !== "3.12.16") {
    throw new Error("Unexpected Python " + version + ". Run packaging/fetch_python.py to refresh the bundle.");
  }
  console.log("[afterPack] Backend files and bundled Python " + version + " verified (" + arch + ").");
};
