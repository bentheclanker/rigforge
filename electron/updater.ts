import { AUTO_UPDATE_ENABLED } from "../shared/app-config";

/**
 * Auto-update through GitHub Releases (electron-updater).
 * Disabled while the repo is private. Flip AUTO_UPDATE_ENABLED in shared/app-config.ts
 * and add the "publish" block from the README to electron-builder.yml to turn it on.
 */
export function initAutoUpdate(log: (m: string) => void) {
  if (!AUTO_UPDATE_ENABLED) return;
  try {
    // Loaded lazily so a disabled build never touches the updater.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { autoUpdater } = require("electron-updater");
    autoUpdater.autoDownload = true;
    autoUpdater.on("error", (e: Error) => log(`update error: ${e.message}`));
    autoUpdater.on("update-downloaded", () => log("update downloaded; installs on quit"));
    autoUpdater.checkForUpdatesAndNotify();
  } catch (e: any) {
    log(`auto-update unavailable: ${e?.message}`);
  }
}
