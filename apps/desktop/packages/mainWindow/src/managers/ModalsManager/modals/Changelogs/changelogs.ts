export interface ChangelogEntry {
  title: string
  description?: string
  media?: string
}

export type CategoryType = "new" | "improved" | "fixed"

interface Change extends ChangelogEntry {
  type: CategoryType
}

interface Section {
  title: string
  changes: Change[]
}

const added = (title: string, description?: string): Change => ({
  type: "new",
  title,
  description
})
const improved = (title: string, description?: string): Change => ({
  type: "improved",
  title,
  description
})
const fixed = (title: string, description?: string): Change => ({
  type: "fixed",
  title,
  description
})

const highlights: ChangelogEntry[] = [
  {
    title: "Explore your worlds before you press Play",
    description:
      "Open the new Worlds tab to see a map of your saves, find your last position and manage each world’s data packs. You can also make a copy before trying a new mod or Minecraft version."
  },
  {
    title: "See what Repair will change",
    description:
      "Repair replaces Reinstall for modpacks. Preview the missing files it will restore and the edits it will reset. You choose which extra files to remove. Your worlds stay in place."
  },
  {
    title: "Bring your instances from other launchers",
    description:
      "Import from Prism Launcher, MultiMC, the Modrinth App, the official Minecraft Launcher and more. GDLauncher reads the game version, loader and settings from the source wherever possible."
  }
]

const sections: Section[] = [
  {
    title: "Worlds and maps",
    changes: [
      added(
        "All your saves in one tab",
        "Worlds moved out of Addons. See the names Minecraft uses, tell matching names apart by folder and open a save’s own folder directly."
      ),
      added(
        "Explore the Overworld, Nether and End",
        "Drag to pan, zoom in or fill the tab with the map. Switch dimensions and look for the world spawn and your last saved position."
      ),
      added(
        "Maps for older saves",
        "The map reads terrain from Minecraft 1.2 onward. Some modded blocks and unsupported chunks may appear gray or blank."
      ),
      added(
        "Rename a world",
        "Change its in-game name and save folder together. GDLauncher checks for conflicts and keeps the world’s data pack records with it."
      ),
      added(
        "Duplicate a world",
        "Follow the copy’s progress or cancel it from the task list. GDLauncher checks free space before copying."
      ),
      improved(
        "Faster return visits",
        "GDLauncher caches rendered map areas locally, loads the visible area first and checks for terrain changes after you quit the game."
      ),
      improved(
        "Get a new version of a downloaded world",
        "Update installs a separate save so you can keep playing the original."
      ),
      fixed("New saves appear even when you open Worlds while playing"),
      fixed(
        "Deleting a world now removes its files after confirmation",
        "Rename, Duplicate and Delete are unavailable while the game is starting or running."
      )
    ]
  },
  {
    title: "Data packs",
    changes: [
      added(
        "See what’s in each world",
        "Browse installed data packs by world, including files you added yourself. Recognized packs show their CurseForge or Modrinth details."
      ),
      added(
        "Download straight into a save",
        "Start a search from a world or choose the destination when downloading a data pack. You can also keep a copy in the instance."
      ),
      added(
        "Use a pack you already downloaded",
        "Add an instance’s data pack to a world and review any copies it would replace."
      ),
      added(
        "Update one copy or update everywhere",
        "Install a newer build in one save or across the worlds that use it. You can also replace or remove a pack in just one world."
      ),
      improved(
        "World lists refresh while you pick a destination",
        "If a pack changes on disk, GDLauncher asks you to check the list again before replacing it."
      ),
      fixed(
        "Modrinth projects with both a mod and a data pack install the right file",
        "Data pack search also works for vanilla instances and when you paste a project link or ID."
      ),
      fixed(
        "Data packs with a byte order mark at the start of pack.mcmeta are recognized"
      )
    ]
  },
  {
    title: "Modpack updates and Repair",
    changes: [
      added(
        "Preview a repair",
        "See which pack files are missing, damaged or edited. Expand Advanced for file details, duplicate mods and extra files."
      ),
      added(
        "Find possible leftovers",
        "Compare extra files with other releases of the same pack. A match tells you which version shipped the file. The check itself removes nothing."
      ),
      added(
        "Restore disabled pack mods if you want to",
        "Repair leaves disabled mods off by default. Choose Also re-enable disabled pack mods to turn them back on."
      ),
      added(
        "Choose which extra files to remove",
        "Files used by the current pack are protected. GDLauncher checks your selection again before removing anything."
      ),
      added(
        "Review edits after an update",
        "When you and the pack author changed the same file, GDLauncher keeps your copy. Revisit the list in instance settings to use the pack’s version for selected files."
      ),
      improved(
        "Pick up an interrupted install",
        "Press Play to continue, even after upgrading from 2.0.40. GDLauncher reuses completed downloads and offers to cancel or replace an unfinished change in Repair when it’s safe."
      ),
      improved(
        "Less work for Repair",
        "The initial check focuses on files the pack owns. Repair reuses its scan and checks possible leftovers only when you ask."
      ),
      improved(
        "Clearer failure messages",
        "Play, Repair and Cancel explain what to do next in your language. A locked file error names the file that needs attention."
      ),
      fixed(
        "Disabled mods stay disabled across pack changes",
        "Updates handle renamed and disabled copies without leaving two active versions. Repair can switch off a conflicting personal copy when restoring the pack’s mod."
      ),
      fixed(
        "Worlds and local changes survive more update scenarios",
        "Pack changes protect saves even when folder names differ in case. A damaged download stops the update before it replaces the installed version."
      ),
      fixed(
        "Unpairing handles unfinished changes",
        "Unpair cancels a pending update or repair before it starts replacing files. Once files have changed, finish setup before unlinking the pack."
      ),
      fixed(
        "A damaged pack file list no longer locks you out",
        "You can still play an installed pack and use Repair to rebuild its file list before changing versions."
      ),
      fixed(
        "Changing versions no longer closes the version list when it refreshes"
      ),
      fixed(
        "Imported Modrinth packs keep enabled optional files through updates and Repair",
        "Modrinth installs also apply files intended only for the client."
      ),
      fixed("CurseForge Quilt packs install and import again"),
      fixed(
        "Failed setup requests appear on the instance immediately",
        "A failed Play, Repair or version change could leave the tile showing Queued."
      )
    ]
  },
  {
    title: "Imports, exports and sharing",
    changes: [
      added(
        "Import directly from more launchers",
        "Choose the Minecraft Launcher, Modrinth App, Prism Launcher, MultiMC, ATLauncher, Technic, FTB, XMCL, HMCL or PCL2 in the import dialog."
      ),
      added(
        "Import game data from Lunar, Badlion and Feather",
        "GDLauncher looks for the Minecraft folders used by these clients."
      ),
      added("Open Prism Launcher and MultiMC ZIP exports"),
      improved(
        "Keep more of your original setup",
        "Imports read supported Java paths, memory limits, JVM arguments and custom commands. Detection also covers more default folders and custom game locations."
      ),
      improved(
        "Choose exactly what a share includes",
        "Open Advanced to review the upload list and change individual selections. Worlds and their backups are excluded by default."
      ),
      improved(
        "More complete Modrinth exports",
        "When GDLauncher can’t verify a local mod against Modrinth, it includes the file in the export. Each linked file keeps its own version details."
      ),
      improved(
        "More reliable exports",
        "Non-mod add-ons keep their folders. If a linked mod changes or disappears during export, GDLauncher names the file so you can fix it."
      ),
      improved(
        "Clearer import failures",
        "Folder imports explain unreadable files and low disk space. A missing remote icon no longer blocks an otherwise valid archive."
      ),
      fixed(
        "Legacy Fabric instances from Prism Launcher and ATLauncher launch correctly"
      ),
      fixed(
        "Prism and MultiMC imports handle Windows Java paths without .exe and commands containing encoded URLs"
      ),
      fixed(
        "Imported instances can include linked game folders",
        "Archive imports skip links that could pull in unrelated files."
      ),
      fixed(
        "Exports to another drive clean up their temporary files",
        "Double-clicking Begin export starts one job, and quitting waits for active exports."
      ),
      fixed(
        "Editing a share can clear its title or download limit",
        "Creating and editing shares now use the same rules for limits."
      ),
      fixed(
        "Long share requests keep waiting for a result",
        "A slow response no longer ends the wait early. Reporting a share while signed out opens the account prompt."
      )
    ]
  },
  {
    title: "Java and memory",
    changes: [
      added(
        "A new Java manager",
        "Settings → Java groups installations by where they came from. See which instances use each one, the space it takes up and whether it can start."
      ),
      added(
        "Choose a default for each Java version",
        "Automatic uses GDLauncher-managed Java by default. Pick a specific installation to use your system Java. Existing manual system profile choices carry over where possible."
      ),
      added(
        "Browse Java builds",
        "Search by version and distribution, follow download and extraction progress or select a Java executable with the file picker."
      ),
      added(
        "Automatic updates for managed Java",
        "GDLauncher keeps the Java builds it installs up to date by default. You can keep a specific build or turn off automatic updates in Java settings."
      ),
      added(
        "Java warnings with next steps",
        "See known security issues and available fixes, memory limits for 32-bit Java and when a Mac is running Java through Rosetta."
      ),
      improved(
        "Choose Java per instance",
        "Use Automatic, a specific Java installation, a custom profile or an executable. Instance settings flag versions that may be too old for the game."
      ),
      improved(
        "Know what removing Java will affect",
        "Review the instances using an installation or profile before removing it. In-use files can wait until the game closes."
      ),
      fixed(
        "A newer Java override no longer triggers the same warning on every launch"
      ),
      fixed(
        "Play anyway works offline",
        "The expired account and Java prompts could send you back and forth without starting Minecraft."
      ),
      fixed(
        "Missing or broken managed Java installations download again",
        "Selecting a built-in profile also installs its Java when needed."
      ),
      fixed(
        "Low global memory settings no longer prevent launch",
        "Games also tolerate unsupported options added by Java advisories."
      )
    ]
  },
  {
    title: "Playing, logs and custom commands",
    changes: [
      added(
        "See what’s ahead in the launch queue",
        "A waiting instance names the one ahead of it. You can leave the queue, and games that are ready to play can start during another install."
      ),
      improved(
        "Hold Stop to end a game",
        "The button fills as you hold it. Releasing early cancels the action, and releasing after a stop won’t start the game again."
      ),
      improved(
        "Reconnect to running games",
        "After a launcher restart, GDLauncher can pick up a game it started earlier, track playtime and run the post-exit command when it closes."
      ),
      improved(
        "Return to the launcher after playing",
        "With Close Window selected, GDLauncher stays in the background and reopens after the game exits. Starting GDLauncher again also brings back a hidden window."
      ),
      improved(
        "See why a game stopped",
        "Launch failures and crashes point you to the log. Download failures distinguish connection issues, missing files, damaged downloads and disk errors."
      ),
      improved(
        "Find past sessions faster",
        "Logs load when you select a session. New sessions appear while the tab is open, and searches handle large logs and empty matches better."
      ),
      improved(
        "Follow custom commands",
        "Notifications show when pre-launch and post-exit commands run and how they finish. Failed commands identify missing programs."
      ),
      improved(
        "Test a global command on any instance",
        "Press Test, then search for the instance you want. Each test gets its own result."
      ),
      fixed(
        "Game logs keep the final lines, stack traces and output outside standard Minecraft log entries",
        "Split characters and color codes display correctly, and a malformed entry no longer hides the rest of the output."
      ),
      fixed(
        "Cleaning the cache keeps version information needed for offline play"
      ),
      fixed(
        "Games start from more network and mapped drives",
        "Previously linked native libraries can also stay in place."
      ),
      fixed(
        "Stopping a copied instance won’t stop the original",
        "GDLauncher checks which folder a running game or server belongs to, even if you copied its folder by hand."
      ),
      fixed(
        "Game tracking survives Linux clock changes",
        "Duplicating an instance no longer copies the running game’s process record."
      )
    ]
  },
  {
    title: "Add-ons, search and shaders",
    changes: [
      added(
        "See installed versions in search results",
        "Check which version an instance has and see when the installed file is linked elsewhere."
      ),
      improved(
        "More compatible mod choices",
        "Quilt instances can use Fabric builds, and NeoForge on Minecraft 1.20.1 can use Forge builds. One-click installs prefer a build for your own loader."
      ),
      improved(
        "Update several add-ons at once",
        "Update All can run four updates in parallel. If you close the updater early, it tells you how many haven’t started."
      ),
      improved(
        "More accurate dependency checks",
        "GDLauncher looks for dependencies that fit the target loader, recognizes libraries already on disk and tells you about skipped or disabled dependencies."
      ),
      improved(
        "Search follows the destination",
        "Opening search from an instance, world or server selects the relevant add-on type and compatible versions. Direct links and share codes hide unrelated filters."
      ),
      improved(
        "Retry failed searches and version lists",
        "You can retry a failed lookup without leaving the page. Patch notes can also be reloaded."
      ),
      improved(
        "Install errors stay visible",
        "Failed add-on installs leave a notification you can dismiss when you’re ready. Progress follows the specific download you started."
      ),
      improved(
        "Faster add-on scans",
        "GDLauncher scans in batches, skips unreadable files and picks up files added during a scan on the next refresh."
      ),
      fixed(
        "Updates follow the release channel you selected",
        "Modrinth updates use the platform’s recommended file for your setup."
      ),
      fixed(
        "Shader setup remembers your chosen version",
        "Resume a failed or dismissed loader setup without losing the shader version you clicked."
      ),
      fixed(
        "Version filters follow the selected instance",
        "Switching instances no longer leaves the previous instance’s results on screen. Server data packs use their own compatibility rules."
      ),
      fixed("CurseForge file links install only on compatible targets"),
      fixed(
        "Add-ons install and update across drives",
        "Very long filenames, mixed-case extensions and files you copied in by hand are handled more reliably."
      ),
      fixed(
        "Deleting one copy leaves the other alone",
        "When an enabled and a disabled copy both exist, each action targets the file you picked."
      ),
      fixed(
        "Modrinth author names and CurseForge icons display more reliably",
        "Missing thumbnails fall back to the full logo, and changing pages no longer mixes up project teams."
      ),
      fixed(
        "Embedded videos play in the packaged launcher",
        "Add-on descriptions, changelogs and icons also get stricter checks before they appear."
      )
    ]
  },
  {
    title: "Local servers",
    changes: [
      added(
        "Manage a server that’s still running after a restart",
        "The server page and dock can stop a server from a previous session or clear an outdated record."
      ),
      added(
        "Turn the whitelist on or off",
        "The switch on the Whitelist tab also takes effect on a running server without a restart."
      ),
      added(
        "Recover servers after a database reset",
        "GDLauncher saves settings in server.json alongside each server and can rebuild library entries from those files."
      ),
      improved(
        "Give worlds time to save",
        "Stop, Quit, Restart and Install Now wait for the server to finish saving. If you need to force a stop, GDLauncher asks you to confirm."
      ),
      improved(
        "Recover from a failed server repair",
        "Repair sets aside mods, libraries and game files so it can restore them if interrupted. Back up custom files in the folders it replaces before you start."
      ),
      improved(
        "Safer server deletion",
        "The confirmation explains what happens to the world. With the Recycle Bin setting enabled, GDLauncher moves the server folder there after the server exits."
      ),
      improved(
        "Clearer server logs and status",
        "The console keeps its last output after a stop, search follows new lines and a failed first install is labeled separately from a failed repair."
      ),
      fixed(
        "Auto-restart respects a normal shutdown",
        "Stopping from inside Minecraft, RCON or a data pack leaves the server off. A manual start resets the crash counter."
      ),
      fixed(
        "Forge and NeoForge server packs start with their launch arguments",
        "GDLauncher detects preinstalled loaders and installs a missing loader when a CurseForge server pack requires one."
      ),
      fixed("Quilt servers install in paths containing spaces"),
      fixed(
        "Server pack installs preserve existing worlds",
        "Start also stays unavailable while the server is installing."
      ),
      fixed(
        "Server data packs go into the data pack folder",
        "Add-on searches and dependency checks account for the server loader and files already installed."
      ),
      fixed(
        "Editing one server setting keeps the others",
        "Unsaved properties survive a stop, unrelated changes preserve extra Java arguments and large memory settings keep their value."
      ),
      fixed(
        "Operator permissions reflect the level assigned by the running server"
      ),
      fixed(
        "Servers appear in library search and accordion views",
        "Removing a server folder keeps its remaining servers in distinct positions in the library."
      )
    ]
  },
  {
    title: "Themes, language and navigation",
    changes: [
      added(
        "Install custom themes",
        "Drop a .gdltheme file onto the window or install it in Settings → Appearance. Themes can change the layout, artwork, colors, sounds and effects."
      ),
      added(
        "Silent Night",
        "During the holiday season, try a winter theme with snow and lights. Switch back early or let GDLauncher restore your previous theme when the season ends."
      ),
      added(
        "Customize sounds and effects",
        "Use Customize in Appearance to control theme sounds and visual effects separately. These preferences carry across themes."
      ),
      added(
        "Reset the theme from the keyboard",
        "Press Ctrl+Alt+Shift+T on Windows or Linux, or Command+Option+Shift+T on Mac. A theme that fails to load falls back to the default."
      ),
      added(
        "Four more languages",
        "French, Russian, Spanish and Simplified Chinese join English, Italian and Japanese."
      ),
      improved(
        "More messages in your language",
        "Translations now cover more of search, add-on installation, dependency warnings, shader setup, Repair, data folder moves and world management."
      ),
      improved(
        "Switch accounts from the top bar",
        "The account list opens over the other controls, keeping the search box in place and giving long account names more room."
      ),
      improved(
        "More consistent dialogs",
        "Common actions, warnings and confirmations share a layout. Long error messages wrap so you can still reach the buttons."
      ),
      improved(
        "A clearer notification area",
        "Large database warnings move into the notification list. Crash, task and install notices work with side navigation too."
      ),
      improved(
        "Better fit on small screens",
        "The launcher respects short displays. Search remains usable in narrow windows, and Repair and Share keep their actions in reach when Advanced is open."
      ),
      fixed(
        "Escape closes only the top dialog",
        "Dialogs that need to stay open during an operation also respect that restriction on Escape and backdrop clicks."
      ),
      fixed("Keyboard navigation shows checkbox focus and selection controls"),
      fixed(
        "Transparent themes no longer show the previous page after a transition",
        "Search filters also have their own background."
      ),
      fixed(
        "Names containing special characters display correctly in tasks, dialogs and search"
      )
    ]
  },
  {
    title: "Library, settings and accounts",
    changes: [
      improved(
        "Clearer folder deletion choices",
        "See which instances will be removed and whether they’ll go to the Recycle Bin. You can also remove the folder and keep its contents."
      ),
      improved(
        "See when an instance is being duplicated",
        "A notification follows the copy and the Duplicate action waits for it to finish."
      ),
      improved(
        "More protection against accidental deletes",
        "A quick second click won’t delete the next item in a list. Bulk removals and permanent deletion of files you can’t download again ask for confirmation."
      ),
      improved(
        "Sign-in recovery",
        "GDLauncher refreshes an expired Microsoft session before Play. If sign-in stalls, you can retry or use a device code."
      ),
      improved(
        "Copy error messages",
        "Use the copy action on error notifications when asking for help."
      ),
      fixed(
        "Library drag and drop follows the preview",
        "Renaming and rescanning instances also preserve their settings, identity and playtime more reliably."
      ),
      fixed(
        "A broken instance no longer hides the rest of the library",
        "You can delete broken entries and remove a folder even if an instance was already deleted outside GDLauncher."
      ),
      fixed(
        "Creating an instance keeps your choices after a failure",
        "Repeated clicks start one creation request. Changing an instance icon also works with more image URLs."
      ),
      fixed(
        "Settings keep your edits",
        "Resolution changes survive navigation and failed saves. Background refreshes no longer overwrite profile edits, and a failed language change can be retried."
      ),
      fixed(
        "Actions stay with the instance or account you selected",
        "An open editor, picker or delete dialog won’t silently switch targets as other entries change."
      ),
      fixed(
        "Temporary Xbox or Minecraft errors no longer clear a saved Microsoft sign-in",
        "Signing in again from Settings returns you there. Profile verification can also be retried."
      ),
      fixed("Avatars recover from failed skin downloads")
    ]
  },
  {
    title: "Downloads, storage and recovery",
    changes: [
      added(
        "Recover the launcher database after an update",
        "GDLauncher backs up its database before upgrading it. If an older build can’t read the newer database, it can offer a compatible backup. Back up your worlds separately."
      ),
      added(
        "Choose what moves with your data",
        "When GDLauncher finds unrelated items in the old folder, you can move them too or leave them there."
      ),
      improved(
        "Check the destination before moving",
        "GDLauncher checks free space, lists folder links and active tasks that block a move, and verifies copied files before removing originals."
      ),
      improved(
        "Know when your usual data folder is missing",
        "If a drive is disconnected, reconnect it and retry or choose to keep the default folder. Switching to existing data shows what GDLauncher found there."
      ),
      improved(
        "Switch folders without mixing files",
        "Choose an empty destination for a move or switch to a folder containing GDLauncher data. A folder holding only unrelated files is refused."
      ),
      improved(
        "A clearer startup recovery screen",
        "See the problem, the recommended action and selectable log details together. Reset asks for confirmation and sets aside the existing database files."
      ),
      improved(
        "Resume more downloads",
        "A stalled transfer can continue from the last downloaded byte. If the server won’t resume, GDLauncher retries from the beginning."
      ),
      improved(
        "More accurate progress and cancellation",
        "Resumed files count toward the total. Cancelling an install or download waits for writes to finish before cleaning up."
      ),
      improved(
        "Safer cache cleanup",
        "Busy caches tell you what’s using them. Finish the game, download or export before clearing its cache."
      ),
      improved(
        "Database upgrades for older installations",
        "GDLauncher can convert databases from early 2.0 releases on first start. The new SQLite code lets the launcher read data while it saves changes."
      ),
      fixed(
        "Deleting files on a full disk",
        "If the Recycle Bin can’t accept a file because the drive is full, you can choose Delete for good for that item. Your usual deletion preference stays the same."
      ),
      fixed(
        "Recycle Bin preferences apply to more files",
        "Deleted mods, packs, worlds and server add-ons follow your setting. On macOS, moving items to Trash no longer depends on Finder."
      ),
      fixed(
        "Folder links no longer lead cache cleanup into unrelated files",
        "Archive extraction and downloaded filenames also get stricter checks to keep files in their intended folders."
      ),
      fixed(
        "Removing an account is less likely to delete the database backup",
        "If disk space runs low while removing account details from the backup, GDLauncher can retry with less space."
      ),
      fixed(
        "Large modpack overrides are no longer limited by the sharing upload size"
      ),
      fixed(
        "A failed metadata request no longer spoils later downloads",
        "GDLauncher retries temporary failures, respects rate limits and checks file hashes before using downloads."
      )
    ]
  },
  {
    title: "Startup, updates and platform support",
    changes: [
      added(
        "Linux DEB and RPM updates",
        "Future updates can be installed from the launcher. GDLauncher requests system permission before stopping your session."
      ),
      improved(
        "Confirm a move to an older release",
        "Changing from a beta or alpha channel to an older build now asks first. Startup recovery checks the channel you last chose."
      ),
      improved(
        "Confirm before stopping work",
        "Closing, restarting or installing an update warns you before stopping a local server or cancelling active downloads and installs."
      ),
      improved(
        "Know what’s holding up a quit or update",
        "GDLauncher names running games, servers and tasks. You can wait, stop now or keep the launcher open."
      ),
      improved(
        "Faster startup when offline",
        "The launcher can open while online services are unavailable, including on first launch when animations can’t be downloaded. Offline Play spends less time retrying connections."
      ),
      improved(
        "Windows ZIP builds get a manual update link",
        "An extracted copy tells you when a new release is available and where to get it, without installing a second copy."
      ),
      improved(
        "macOS 13 or later is required",
        "This release uses a newer Electron runtime. The updater keeps Macs running macOS 12 or earlier on their existing version."
      ),
      fixed(
        "Update notices keep their state",
        "Later stays dismissed for the same download, failures appear once and Retry remains available. If an install stops the launcher service, the notice explains how to restart."
      ),
      fixed(
        "Opening an install link no longer repeats the action after a restart"
      ),
      fixed(
        "Windows downloads retry files briefly held by antivirus or backup software",
        "Long paths and read-only files also cause fewer failures during modpack updates and Repair."
      ),
      fixed("Minecraft starts without an extra Java console window on Windows"),
      fixed(
        "Linux AppImage and ZIP builds start on more Ubuntu 24.04 systems",
        "Older Minecraft releases also start on Linux systems that don’t report an OS version."
      ),
      fixed(
        "AppImage and macOS updates check that they can proceed before stopping the launcher service"
      )
    ]
  }
]

export default { highlights, sections }
