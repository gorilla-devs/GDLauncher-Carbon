import type { UpdateInfo } from "electron-updater"

/** Whether `updater` holds a finished, checksum-matched download of `expected`.
 * electron-updater 6.8.3 fills `downloadedUpdateHelper` before it emits
 * `update-downloaded`. Reads metadata only, no files. */
export function ownsDownloadedUpdate(
  updater: unknown,
  expected: UpdateInfo
): boolean {
  const helper = (
    updater as {
      downloadedUpdateHelper?: {
        file: string | null
        versionInfo: UpdateInfo | null
        fileInfo: { info: { sha512: string } } | null
        downloadedFileInfo: { sha512: string } | null
      }
    }
  ).downloadedUpdateHelper
  const checksum = helper?.fileInfo?.info.sha512
  return !!(
    helper?.file &&
    helper.versionInfo?.version === expected.version &&
    checksum &&
    helper.downloadedFileInfo?.sha512 === checksum &&
    expected.files.some((file) => file.sha512 === checksum)
  )
}
