// The oldest macOS this release starts on (Electron 44 needs macOS 13).
const MAC_MINIMUM_SYSTEM_VERSION = "13.0"

// The same floor as the updater reads it: electron-updater compares it with
// os.release(), the Darwin version, and Darwin 22 is macOS 13.
const MAC_MINIMUM_DARWIN_VERSION = "22.0.0"

/**
 * Puts the minimum macOS into the Mac update files, so an installed build
 * skips a release that would not start. Added after electron-builder checks
 * its config, whose schema refuses `minimumSystemVersion` in `releaseInfo`.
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
