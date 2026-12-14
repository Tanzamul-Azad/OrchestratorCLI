import { ChildProcess, spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import path from "path";
import {
  getBundledPython,
  getCacheDir,
  getDataDir,
  getProjectRoot,
  getTempDir,
  getUserDataDir,
  resolvePythonExecutable,
} from "./paths";

const DEFAULT_BACKEND_PORT = 8000;
const HEALTH_TIMEOUT_MS = 60_000; // extended for first-launch venv install

function readOrCreateSecret(fileName: string, byteLength = 32): string {
  const dir = path.join(getUserDataDir(), "secrets");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  if (fs.existsSync(filePath)) {
    return fs.readFileSync(filePath, "utf-8").trim();
  }

  const value = crypto
    .randomBytes(byteLength)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  fs.writeFileSync(filePath, `${value}\n`, { encoding: "utf-8", mode: 0o600 });
  return value;
}

/**
 * Resolve the system Python executable (not a venv).
 * Used only during venv bootstrap.
 */
function resolveSystemPython(): string | null {
  // C-CRIT-01: prefer a bundled interpreter so the installer is self-contained
  // and does not require the user to have Python installed.
  const bundled = getBundledPython();
  if (bundled) return bundled;

  const candidates =
    process.platform === "win32"
      ? ["py", "python", "python3"]
      : ["python3", "python"];

  for (const cmd of candidates) {
    try {
      const r = spawnSync(cmd, ["--version"], { timeout: 5000 });
      if (r.status === 0) return cmd;
    } catch {
      // not found
    }
  }
  return null;
}

/**
 * Create backend/venv and pip-install requirements if the venv is missing.
 * Returns true on success, throws on failure.
 */
export function ensureBackendVenv(
  backendDir: string,
  onProgress?: (msg: string) => void,
): boolean {
  const log = onProgress ?? ((m: string) => console.log(`[venv] ${m}`));

  // Fully self-contained path: if a bundled Python already has the backend deps
  // baked in (resources/python populated at build time), skip the venv entirely
  // so first launch needs no network and no system Python.
  const bundled = getBundledPython();
  if (bundled) {
    try {
      const probe = spawnSync(
        bundled,
        ["-B", "-c", "import fastapi, uvicorn, aiosqlite"],
        { timeout: 15_000 },
      );
      if (probe.status === 0) {
        log("Bundled Python has backend deps — skipping venv (self-contained).");
        return true;
      }
    } catch {
      // fall through to the venv bootstrap below
    }
  }

  const venvDir =
    process.platform === "win32"
      ? path.join(backendDir, "venv", "Scripts")
      : path.join(backendDir, "venv", "bin");

  const venvPython =
    process.platform === "win32"
      ? path.join(venvDir, "python.exe")
      : path.join(venvDir, "python");

  // Already installed — but verify it actually works before trusting it.
  // A stale or partially copied venv would otherwise crash-loop uvicorn.
  if (fs.existsSync(venvPython)) {
    try {
      const probe = spawnSync(
        venvPython,
        ["-c", "import fastapi, uvicorn, aiosqlite"],
        { timeout: 15_000 },
      );
      if (probe.status === 0) {
        log("venv already present, skipping setup.");
        return true;
      }
    } catch {
      // treat as broken
    }
    log("Existing venv is broken — rebuilding it…");
    fs.rmSync(path.join(backendDir, "venv"), { recursive: true, force: true });
  }

  log("venv not found — running first-launch setup…");

  const sysPython = resolveSystemPython();
  if (!sysPython) {
    throw new Error(
      "Python 3.8+ not found. Install Python from https://python.org and restart.",
    );
  }

  log(`Using system Python: ${sysPython}`);

  // Create venv
  log("Creating virtual environment…");
  const createResult = spawnSync(
    sysPython === "py" ? sysPython : sysPython,
    sysPython === "py"
      ? ["-3", "-m", "venv", path.join(backendDir, "venv")]
      : ["-m", "venv", path.join(backendDir, "venv")],
    { cwd: backendDir, stdio: "pipe", timeout: 60_000 },
  );

  if (createResult.status !== 0) {
    const stderr = createResult.stderr?.toString() ?? "";
    throw new Error(`venv creation failed:\n${stderr}`);
  }
  log("Virtual environment created.");

  // Install requirements
  const reqFile = path.join(backendDir, "requirements.txt");
  if (!fs.existsSync(reqFile)) {
    log("No requirements.txt found — skipping pip install.");
    return true;
  }

  log("Installing backend dependencies (this may take a minute)…");
  const pipResult = spawnSync(
    venvPython,
    ["-m", "pip", "install", "--upgrade", "pip", "-q"],
    { cwd: backendDir, stdio: "pipe", timeout: 120_000 },
  );
  if (pipResult.status !== 0) {
    log("Warning: pip upgrade failed (non-fatal).");
  }

  const installResult = spawnSync(
    venvPython,
    ["-m", "pip", "install", "-r", reqFile],
    { cwd: backendDir, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 },
  );

  if (installResult.status !== 0) {
    const stderr = installResult.stderr?.toString() ?? "";
    throw new Error(`pip install failed:\n${stderr}`);
  }

  log("Backend dependencies installed successfully.");
  return true;
}

function probePort(port: number, host: string): Promise<number | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => {
      resolve(null);
    });
    server.once("listening", () => {
      const address = server.address();
      server.close(() => resolve(address && typeof address === "object" ? address.port : null));
    });
    server.listen(port, host);
  });
}

async function findFreePort(startPort: number, host: string): Promise<number> {
  const attempts = startPort === 0 ? 1 : 20;
  for (let offset = 0; offset < attempts; offset++) {
    const port = await probePort(startPort + offset, host);
    if (port !== null) return port;
  }
  throw new Error("No loopback port available for the local engine");
}

export class BackendManager {
  private process: ChildProcess | null = null;
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRestarts: number[] = [];
  port: number;
  private readonly host = "127.0.0.1";
  readonly sessionKey = process.env.ORCHESTRATOR_DEV === "1" ? "" :
    (process.env.ORCHESTRATOR_QA_USER_DATA_DIR && process.env.ORCHESTRATOR_QA_SESSION_KEY) ||
    crypto.randomBytes(32).toString("hex");

  constructor(port = DEFAULT_BACKEND_PORT) {
    this.port = port;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.process && this.process.exitCode === null) {
      return;
    }

    this.stopping = false;
    this.port = await findFreePort(this.port, this.host);

    const projectRoot = getProjectRoot();
    const backendDir = path.join(projectRoot, "backend");

    // ------------------------------------------------------------------
    // Ensure backend venv exists (first-launch auto-installer).
    // ------------------------------------------------------------------
    try {
      ensureBackendVenv(backendDir, (msg) =>
        console.log(`[backend-setup] ${msg}`),
      );
    } catch (err) {
      throw new Error(
        `Failed to set up Python environment:\n${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const python = resolvePythonExecutable();
    if (!python) {
      throw new Error(
        "Python not found after venv setup. Create backend/venv manually (see README).",
      );
    }

    const userDataDir = getUserDataDir();
    const dbPath = path.join(getDataDir(), "orchestrator.db");
    const dbAbs = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(dbAbs), { recursive: true });
    // Migrate the legacy database name from earlier releases in place.
    const legacyDb = path.join(getDataDir(), "bob.db");
    if (!fs.existsSync(dbAbs) && fs.existsSync(legacyDb)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          if (fs.existsSync(legacyDb + suffix)) {
            fs.renameSync(legacyDb + suffix, dbAbs + suffix);
          }
        } catch {
          /* keep using whichever copy exists */
        }
      }
    }
    getCacheDir();
    getTempDir();

    const desktopUiOrigins = Array.from({ length: 20 }, (_, i) => 5174 + i)
      .flatMap((port) => [
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
      ]);
    const corsOrigins = [
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      ...desktopUiOrigins,
    ].join(",");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_PATH: dbAbs,
      DATABASE_URL: `sqlite+aiosqlite:///${dbAbs.replace(/\\/g, "/")}`,
      CORS_ORIGINS: corsOrigins,
      API_HOST: this.host,
      API_PORT: String(this.port),
      DEBUG: "false",
      ENCRYPTION_KEY:
        process.env.ENCRYPTION_KEY || readOrCreateSecret("encryption.key"),
      SECRET_KEY:
        process.env.SECRET_KEY || readOrCreateSecret("secret.key"),
      ORCHESTRATOR_USER_DATA: userDataDir,
      ORCHESTRATOR_DESKTOP_INSTANCE: crypto.randomUUID(),
      ORCHESTRATOR_DESKTOP_SESSION: this.sessionKey,
      PYTHONDONTWRITEBYTECODE: "1",
    };

    delete env.ORCHESTRATOR_QA_SESSION_KEY;
    const debugValue = env.DEBUG?.trim().toLowerCase();
    if (debugValue && !["true", "false", "1", "0"].includes(debugValue)) {
      delete env.DEBUG;
    }

    const uvicornTail = [
      "uvicorn",
      "backend.main:app",
      "--host",
      this.host,
      "--port",
      String(this.port),
    ];
    const args =
      python === "py" ? ["-3", "-m", ...uvicornTail] : ["-m", ...uvicornTail];

    await this.launch(python, args, projectRoot, env);
  }

  private async launch(python: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (this.stopping) return;
    const child = spawn(python, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.process = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      process.stdout.write("[backend] " + chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write("[backend] " + chunk.toString());
    });
    child.on("error", (error) => console.error("[backend] spawn failed", error));
    let healthy = false;
    child.once("exit", (code, signal) => {
      if (this.process === child) this.process = null;
      console.info("[backend] exited", code, signal);
      if (healthy && !this.stopping) this.scheduleRestart(python, args, cwd, env);
    });
    try {
      await this.waitForHealth(child, env.ORCHESTRATOR_DESKTOP_INSTANCE!);
      healthy = true;
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (this.process === child) this.process = null;
      throw error;
    }
  }

  private scheduleRestart(python: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
    if (this.stopping || this.restartTimer) return;
    const now = Date.now();
    this.lastRestarts = this.lastRestarts.filter((time) => now - time < 60_000);
    if (this.lastRestarts.length >= 4) {
      console.error("[backend] Restart limit reached. Restart the app to recover.");
      return;
    }
    this.lastRestarts.push(now);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.launch(python, args, cwd, env).catch((error) => {
        console.error("[backend] restart failed", error);
        this.scheduleRestart(python, args, cwd, env);
      });
    }, 500 * 2 ** (this.lastRestarts.length - 1));
  }

  private waitForHealth(proc: ChildProcess, instance: string): Promise<void> {
    const url = `${this.baseUrl}/health`;
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (this.stopping || !proc.pid || proc.exitCode != null || proc.signalCode != null) {
          reject(new Error("Backend process exited before becoming healthy"));
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error(`Backend health check timed out (${url})`));
          return;
        }

        const req = http.get(url, {headers: {"X-Orchestrator-Session": this.sessionKey}}, (res) => {
          res.resume();
          if (res.statusCode === 200 && res.headers["x-orchestrator-desktop-instance"] === instance) {
            resolve();
          } else {
            setTimeout(attempt, 300);
          }
        });
        req.on("error", () => setTimeout(attempt, 300));
        req.setTimeout(2000, () => req.destroy(new Error("Backend health request timed out")));
      };
      attempt();
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.process) return;
    const proc = this.process;
    this.process = null;
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 5000);
      proc.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
