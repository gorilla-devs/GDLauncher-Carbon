const fs = require("fs")
const path = require("path")

// The Linux executable. electron-builder no longer accepts the name builds up
// to 2.0.40 used ("@gddesktop") in an AppImage.
const LINUX_EXECUTABLE = "gdlauncher"
const PREVIOUS_LINUX_EXECUTABLE = "@gddesktop"

/**
 * Leaves the previous name as a link to the executable, so what still points
 * at it keeps starting the app: an installed 2.0.40 restarting itself after
 * it installed an update, `/usr/bin/@gddesktop`, a player's own shortcuts.
 */
function linkPreviousExecutable(appOutDir) {
  const link = path.join(appOutDir, PREVIOUS_LINUX_EXECUTABLE)
  fs.rmSync(link, { force: true })
  fs.symlinkSync(LINUX_EXECUTABLE, link)
}

module.exports = {
  LINUX_EXECUTABLE,
  PREVIOUS_LINUX_EXECUTABLE,
  linkPreviousExecutable
}
