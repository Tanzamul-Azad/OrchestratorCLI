/**
 * In-app updates with electron-updater.
 *
 * The app picks the release itself: the newest GitHub release that ships latest.yml,
 * pre-releases included while this build is a pre-release (an rc build moves on to the next rc and
 * to the final release; a final build sees only final releases). It then points
 * electron-updater at that release's files, which downloads the installer in the
 * background, checks its SHA-512 from latest.yml, and installs it on restart.
 */

import { app, BrowserWindow, ipcMain, net } from "electron";
import { autoUpdater, UpdateInfo } from "electron-updater";

const REPO = "Tanzamul-Azad/OrchestratorCLI";
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

let mainWindow: BrowserWindow | null = null;
let initialized = false;
let checking = false;

function notify(event: string, payload?: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(event, payload);
  }
}

type Version = { core: number[]; pre: (string | number)[] };

function parse(version: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim());
  if (!match) return null;
  const pre = match[4] ? match[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

/** Semver order: 1.0.0-beta.2 < 1.0.0-rc.1 < 1.0.0-rc.2 < 1.0.0. */
export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p - q;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Versions newer than this build, newest first, from the release tags in GitHub's releases
 * feed (drafts are not in it). A pre-release build also takes pre-releases; a final build
 * takes only final releases.
 */
export function newerVersions(feedXml: string, current: string): string[] {
  const preview = (parse(current)?.pre.length ?? 0) > 0;
  const tags = [...feedXml.matchAll(/\/releases\/tag\/v?([0-9A-Za-z.+-]+)"/g)].map((m) => m[1]);
  return [...new Set(tags)]
    .filter((v) => parse(v) && (preview || !parse(v)!.pre.length) && compareVersions(v, current) > 0)
    .sort((a, b) => compareVersions(b, a));
}

/** Return the electron-builder update manifest filename for the given OS platform. */
export function manifestFilename(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "latest-mac.yml";
  if (platform === "linux") return "latest-linux.yml";
  return "latest.yml";
}

/** A local feed for testing an update, e.g. http://127.0.0.1:8765/. Loopback only. */
function testFeed(): string | null {
  const url = process.env.ORCHESTRATOR_UPDATE_TEST_FEED;
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) &&
      ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
      !parsed.username && !parsed.password ? url : null;
  } catch {
    return null;
  }
}

async function check(manual: boolean): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    let feed = testFeed();
    if (!feed && process.env.ORCHESTRATOR_QA_USER_DATA_DIR) {
      if (manual) notify("update-not-available");
      return;
    }
    if (!feed) {
      // The releases feed has no rate limit, unlike the API (60 requests an hour per IP,
      // often shared by a whole ISP).
      const response = await net.fetch(`https://github.com/${REPO}/releases.atom`);
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const manifest = manifestFilename();
      for (const version of newerVersions(await response.text(), app.getVersion())) {
        const base = `https://github.com/${REPO}/releases/download/v${version}/`;
        // A release without this platform's update manifest (published before self-updating) is skipped.
        if ((await net.fetch(base + manifest, { method: "HEAD" })).ok) {
          feed = base;
          break;
        }
      }
      if (!feed) {
        notify("update-not-available");
        return;
      }
    }
    autoUpdater.setFeedURL({ provider: "generic", url: feed });
    await autoUpdater.checkForUpdates();
  } catch (err) {
    console.warn("[updater] check failed:", (err as Error).message);
    if (manual) notify("update-check-failed");
  } finally {
    checking = false;
  }
}

export function setupAutoUpdater(win: BrowserWindow): void {
  if (process.windowsStore) return;
  mainWindow = win;
  // Re-activation on macOS creates a new window; only retarget notifications,
  // don't re-register updater/ipc listeners.
  if (initialized) return;
  initialized = true;

  autoUpdater.autoDownload = true;
  // A test feed only checks download and verification; it never installs on exit.
  autoUpdater.autoInstallOnAppQuit = !testFeed();
  autoUpdater.allowPrerelease = true; // the version is chosen in check()

  autoUpdater.on("error", (err: Error) => {
    console.warn("[updater] error:", err.message);
    notify("update-check-failed");
  });
  autoUpdater.on("update-available", (info: UpdateInfo) => {
    console.log(`[updater] update available: v${info.version}`);
    notify("update-available", { version: info.version });
  });
  autoUpdater.on("update-not-available", () => notify("update-not-available"));
  autoUpdater.on("download-progress", (progress) => {
    notify("update-download-progress", { percent: Math.round(progress.percent) });
  });
  autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
    console.log(`[updater] update downloaded: v${info.version}`);
    notify("update-downloaded", { version: info.version });
  });

  ipcMain.on("update-install-now", () => {
    if (!testFeed() && !process.env.ORCHESTRATOR_QA_USER_DATA_DIR) {
      autoUpdater.quitAndInstall(false, true);
    }
  });
  ipcMain.on("update-check", () => void check(true));

  // QA runs of the packaged app use a throwaway profile and must not download updates.
  if (process.env.ORCHESTRATOR_QA_USER_DATA_DIR && !testFeed()) return;
  setTimeout(() => void check(false), 5000);
  setInterval(() => void check(false), CHECK_EVERY_MS);
}

export function checkForUpdates(): void {
  if (process.windowsStore) return;
  void check(true);
}
