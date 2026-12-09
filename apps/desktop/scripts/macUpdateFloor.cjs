// The oldest macOS this release starts on (Electron 44 needs macOS 13).
const MAC_MINIMUM_SYSTEM_VERSION = "13.0"

// The same floor as the updater reads it: electron-updater compares it with
// os.release(), the Darwin version, and Darwin 22 is macOS 13.
const MAC_MINIMUM_DARWIN_VERSION = "22.0.0"

/**
 * Makes the Mac update files say which macOS the release starts on, so the
 * updater of an installed build skips a release that would not start there.
 *
 * electron-builder copies the Mac options' `releaseInfo` into those files,
 * but its config schema refuses a `minimumSystemVersion` there, so the field
 * is added once the config has been checked.
 */
function requireMacFloorInUpdateFiles(packager) {
  const options = packager.platformSpecificBuildOptions
  options.releaseInfo = {
    ...(options.releaseInfo || packager.config.releaseInfo),
    minimumSystemVersion: MAC_MINIMUM_DARWIN_VERSION
  }
}

module.exports = {
  MAC_MINIMUM_SYSTEM_VERSION,
  MAC_MINIMUM_DARWIN_VERSION,
  requireMacFloorInUpdateFiles
}
