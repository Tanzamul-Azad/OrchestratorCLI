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

function getDefaultBackendPort(): number {
  const raw = process.env.ORCHESTRATOR_BACKEND_PORT ?? process.env.API_PORT;
  if (raw && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_BACKEND_PORT;
}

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
      const probe = ["-c", "import sys; sys.exit(sys.version_info < (3, 12))"];
      const r = spawnSync(cmd, cmd === "py" ? ["-3", ...probe] : probe, {
        timeout: 5000, windowsHide: true,
      });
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

  const checkRuntime = (python: string) => spawnSync(
    python, ["-I", "-B", path.join(backendDir, "check_runtime.py")],
    { timeout: 15_000, windowsHide: true },
  );
  const bundled = getBundledPython();
  if (bundled) {
    if (checkRuntime(bundled).status !== 0) {
      throw new Error("Bundled Python failed validation. Reinstall the application to repair it.");
    }
    log("Bundled Python has backend dependencies.");
    return true;
  }

  const venvDir =
    process.platform === "win32"
      ? path.join(backendDir, "venv", "Scripts")
      : path.join(backendDir, "venv", "bin");

  const venvPython =
    process.platform === "win32"
      ? path.join(venvDir, "python.exe")
      : path.join(venvDir, "python");

  const existing = fs.existsSync(venvPython);
  if (existing && checkRuntime(venvPython).status === 0) {
    log("Backend dependencies verified.");
    return true;
  }

  // Repair dependencies in place. Never remove a developer's existing environment.
  if (existing && spawnSync(venvPython, ["-I", "-m", "pip", "--version"], {
    windowsHide: true, timeout: 15_000,
  }).status === 0) {
    log("Refreshing existing backend dependencies…");
  } else {
    const sysPython = resolveSystemPython();
    if (!sysPython) {
      throw new Error(
        "Python 3.12+ not found. Install Python from https://python.org and restart.",
      );
    }

    log(`Using system Python: ${sysPython}`);

    // Create venv
    log("Creating virtual environment…");
    const createResult = spawnSync(
      sysPython,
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
  }

  // Install requirements
  const reqFile = path.join(backendDir, "requirements.txt");
  if (!fs.existsSync(reqFile)) {
    throw new Error("Missing backend/requirements.txt");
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

  if (checkRuntime(venvPython).status !== 0) {
    throw new Error("Python environment failed validation after setup. Check your Python version and backend/requirements.txt.");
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
    if (startPort + offset > 65535) break;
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

  constructor(port = getDefaultBackendPort()) {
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
    const requestedPort = this.port;
    this.port = await findFreePort(requestedPort, this.host);
    if (process.env.ORCHESTRATOR_DEV === "1" && this.port !== requestedPort) {
      throw new Error("The backend port was taken during startup. Restart desktop:dev to select another port.");
    }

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
    // backend.config opens a legacy bob.db in place when orchestrator.db
    // is absent. Keep its WAL and SHM sidecars together across restarts.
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
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          try {
            spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
              timeout: 5000,
            });
          } catch {
            child.kill();
          }
        } else {
          child.kill();
        }
      }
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
    if (proc.exitCode !== null || proc.signalCode !== null) return;

    if (process.platform === "win32" && proc.pid) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
          finish();
        }, 5000);

        proc.once("exit", finish);
        if (proc.exitCode !== null || proc.signalCode !== null) {
          finish();
          return;
        }

        const killer = spawn(
          "taskkill",
          ["/PID", String(proc.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
        killer.once("error", () => {
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
        });
        killer.once("exit", () => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            finish();
          }
        });
      });
      return;
    }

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
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
