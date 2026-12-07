import { relaunch } from '@tauri-apps/plugin-process';
import { check, type DownloadEvent } from '@tauri-apps/plugin-updater';

/** A newer release on GitHub, signed with the key in `tauri.conf.json`. */
export interface UpdateOffer {
  version: string;
  /**
   * Downloads, verifies and installs it, then restarts the app. `onProgress` gets the share
   * downloaded (0 to 1), or `null` when the size is unknown.
   */
  install: (onProgress: (done: number | null) => void) => Promise<void>;
}

/**
 * Asks the latest published GitHub release whether it is newer than this build. `null` when it
 * is not, or when the check fails: being offline, or no published release yet, is no error to show.
 */
export async function checkForUpdate(): Promise<UpdateOffer | null> {
  let update;
  try {
    update = await check();
  } catch (e) {
    console.warn('update check', e);
    return null;
  }
  if (!update) return null;
  const found = update;
  return {
    version: found.version,
    install: async (onProgress) => {
      let total = 0;
      let got = 0;
      await found.downloadAndInstall((e: DownloadEvent) => {
        if (e.event === 'Started') {
          total = e.data.contentLength ?? 0;
          onProgress(total > 0 ? 0 : null);
        } else if (e.event === 'Progress') {
          got += e.data.chunkLength;
          onProgress(total > 0 ? Math.min(1, got / total) : null);
        } else {
          onProgress(1);
        }
      });
      // On Windows the installer has already closed the app; on Linux the AppImage is replaced.
      await relaunch();
    },
  };
}
