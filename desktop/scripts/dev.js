/**
 * Dev launcher: Vite (frontend) + Electron shell.
 * Backend is started by Electron main process.
 */
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");
const waitOn = require("wait-on");

const root = path.resolve(__dirname, "..", "..");
const frontendDir = path.join(root, "frontend");
const desktopDir = path.join(root, "desktop");
const VITE_HOST = "127.0.0.1";

function probePort(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(null));
    server.once("listening", () => {
      const address = server.address();
      const boundPort = address && typeof address === "object" ? address.port : port;
      server.close(() => resolve(boundPort));
    });
    server.listen({ port, host, exclusive: true });
  });
}

async function findFreePort(startPort, maxAttempts = 20, host = "127.0.0.1") {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const port = await probePort(startPort + offset, host);
    if (port !== null) return port;
  }
  throw new Error(
    `No free port available on ${host} in range ${startPort}-${startPort + maxAttempts - 1}`,
  );
}

function spawnVite(viteArgs, env) {
  // Match desktop/scripts/windows-beta.cjs: invoke npm via process.execPath + npm_execpath
  // instead of spawning npm.cmd directly (avoids Node 22+ Windows EINVAL on .cmd scripts).
  if (process.env.npm_execpath) {
    return spawn(
      process.execPath,
      [process.env.npm_execpath, "run", "dev", "--", ...viteArgs],
      {
        cwd: frontendDir,
        env,
        stdio: "inherit",
        shell: false,
      },
    );
  }

  // Fallback when run directly via `node scripts/dev.js` outside npm.
  const viteBin = path.join(frontendDir, "node_modules", "vite", "bin", "vite.js");
  if (fs.existsSync(viteBin)) {
    return spawn(process.execPath, [viteBin, ...viteArgs], {
      cwd: frontendDir,
      env,
      stdio: "inherit",
      shell: false,
    });
  }

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  return spawn(npmCmd, ["run", "dev", "--", ...viteArgs], {
    cwd: frontendDir,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

let vite = null;
let cleanedUp = false;

const cleanup = () => {
  if (cleanedUp) return;
  cleanedUp = true;
  if (!vite || vite.exitCode !== null || vite.signalCode !== null) return;
  try {
    if (process.platform === "win32" && vite.pid) {
      spawnSync("taskkill", ["/PID", String(vite.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      vite.kill("SIGTERM");
    }
  } catch {
    /* ignore */
  }
};

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.on("exit", cleanup);

async function main() {
  const vitePort = await findFreePort(5173, 20, VITE_HOST);
  const viteUrl = `http://${VITE_HOST}:${vitePort}`;
  const backendPort = await findFreePort(8000);
  const backendTarget = `http://127.0.0.1:${backendPort}`;
  console.log(`[dev] Using backend target ${backendTarget}`);

  vite = spawnVite(["--host", VITE_HOST, "--port", String(vitePort), "--strictPort"], {
    ...process.env,
    VITE_BACKEND_TARGET: backendTarget,
    VITE_API_BASE: "/api",
  });

  vite.on("error", (err) => {
    console.error("[dev] Failed to start Vite:", err);
    cleanup();
    process.exit(1);
  });

  await waitOn({
    resources: [viteUrl],
    timeout: 120_000,
    validateStatus: (status) => status >= 200 && status < 300,
  });

  // Resolve the direct Electron executable path instead of electron.cmd
  // (avoids Windows Node 22+ spawn EINVAL on .cmd shims).
  const electronBinary = require("electron");
  const electron = spawn(electronBinary, ["."], {
    cwd: desktopDir,
    env: {
      ...process.env,
      ORCHESTRATOR_DEV: "1",
      ORCHESTRATOR_VITE_URL: viteUrl,
      ORCHESTRATOR_BACKEND_PORT: String(backendPort),
      API_PORT: String(backendPort),
    },
    stdio: "inherit",
    shell: false,
  });

  electron.on("error", (err) => {
    console.error("[dev] Failed to start Electron:", err);
    cleanup();
    process.exit(1);
  });

  electron.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
