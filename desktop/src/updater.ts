/**
 * Auto-update integration using electron-updater.
 * Checks GitHub Releases for new versions and notifies the renderer.
 */

import { app, BrowserWindow, ipcMain } from "electron";
import { autoUpdater, UpdateInfo } from "electron-updater";

let mainWindow: BrowserWindow | null = null;
let initialized = false;

function notify(event: string, payload?: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(event, payload);
  }
}

export function setupAutoUpdater(win: BrowserWindow): void {
  if (process.windowsStore) return;
  mainWindow = win;
  // Re-activation on macOS creates a new window; only retarget notifications,
  // don't re-register updater/ipc listeners.
  if (initialized) return;
  initialized = true;

  const preview = app.getVersion().includes("-");
  autoUpdater.autoDownload = !preview;
  autoUpdater.autoInstallOnAppQuit = !preview;

  autoUpdater.on("error", (err: Error) => {
    console.warn("[updater] error:", err.message);
    notify("update-check-failed");
  });

  autoUpdater.on("checking-for-update", () => {
    console.log("[updater] checking for update…");
  });

  autoUpdater.on("update-available", (info: UpdateInfo) => {
    console.log(`[updater] update available: v${info.version}`);
    notify("update-available", { version: info.version });
  });

  autoUpdater.on("update-not-available", () => {
    console.log("[updater] up to date.");
    notify("update-not-available");
  });

  autoUpdater.on("download-progress", (progress) => {
    notify("update-download-progress", {
      percent: Math.round(progress.percent),
    });
  });

  autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
    console.log(`[updater] update downloaded: v${info.version}`);
    notify("update-downloaded", { version: info.version });
  });

  // Handle renderer request to install now
  ipcMain.on("update-install-now", () => {
    autoUpdater.quitAndInstall(false, true);
  });

  // Manual "Check for updates" from the About panel.
  ipcMain.on("update-check", () => {
    autoUpdater.checkForUpdatesAndNotify().catch((err: Error) => {
      console.warn("[updater] manual check failed:", err.message);
      notify("update-check-failed");
    });
  });

  // Private preview builds have no published update channel.
  if (preview) return;
  // Delay check slightly so the window is ready
  setTimeout(() => {
    autoUpdater.checkForUpdatesAndNotify().catch((err: Error) => {
      console.warn("[updater] check failed:", err.message);
    });
  }, 5000);
}

export function checkForUpdates(): void {
  if (process.windowsStore) return;
  autoUpdater.checkForUpdatesAndNotify().catch((err: Error) => {
    console.warn("[updater] manual check failed:", err.message);
  });
}
