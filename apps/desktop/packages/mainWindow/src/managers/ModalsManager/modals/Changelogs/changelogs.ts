export interface ChangelogEntry {
  title: string
  description?: string
  media?: string
}

export type CategoryType = "new" | "improved" | "fixed"

interface Changelog extends Record<CategoryType, ChangelogEntry[]> {
  highlights: ChangelogEntry[]
}

const changelogs: Changelog = {
  highlights: [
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
  ],
  new: [
    {
      title: "All your saves in one tab",
      description:
        "Worlds moved out of Addons. See the names Minecraft uses, tell matching names apart by folder and open a save’s own folder directly."
    },
    {
      title: "Explore the Overworld, Nether and End",
      description:
        "Drag to pan, zoom in or fill the tab with the map. Switch dimensions and look for the world spawn and your last saved position."
    },
    {
      title: "Maps for older saves",
      description:
        "The map reads terrain from Minecraft 1.2 onward. Some modded blocks and unsupported chunks may appear gray or blank."
    },
    {
      title: "Rename a world",
      description:
        "Change its in-game name and save folder together. GDLauncher checks for conflicts and keeps the world’s data pack records with it."
    },
    {
      title: "Duplicate a world",
      description:
        "Follow the copy’s progress or cancel it from the task list. GDLauncher checks free space before copying."
    },
    {
      title: "See what’s in each world",
      description:
        "Browse installed data packs by world, including files you added yourself. Recognized packs show their CurseForge or Modrinth details."
    },
    {
      title: "Download straight into a save",
      description:
        "Start a search from a world or choose the destination when downloading a data pack. You can also keep a copy in the instance."
    },
    {
      title: "Use a pack you already downloaded",
      description:
        "Add an instance’s data pack to a world and review any copies it would replace."
    },
    {
      title: "Update one copy or update everywhere",
      description:
        "Install a newer build in one save or across the worlds that use it. You can also replace or remove a pack in just one world."
    },
    {
      title: "Preview a repair",
      description:
        "See which pack files are missing, damaged or edited. Expand Advanced for file details, duplicate mods and extra files."
    },
    {
      title: "Find possible leftovers",
      description:
        "Compare extra files with other releases of the same pack. A match tells you which version shipped the file. The check itself removes nothing."
    },
    {
      title: "Restore disabled pack mods if you want to",
      description:
        "Repair leaves disabled mods off by default. Choose Also re-enable disabled pack mods to turn them back on."
    },
    {
      title: "Choose which extra files to remove",
      description:
        "Files used by the current pack are protected. GDLauncher checks your selection again before removing anything."
    },
    {
      title: "Review edits after an update",
      description:
        "When you and the pack author changed the same file, GDLauncher keeps your copy. Revisit the list in instance settings to use the pack’s version for selected files."
    },
    {
      title: "Import directly from more launchers",
      description:
        "Choose the Minecraft Launcher, Modrinth App, Prism Launcher, MultiMC, ATLauncher, Technic, FTB, XMCL, HMCL or PCL2 in the import dialog."
    },
    {
      title: "Import game data from Lunar, Badlion and Feather",
      description:
        "GDLauncher looks for the Minecraft folders used by these clients."
    },
    {
      title: "Open Prism Launcher and MultiMC ZIP exports"
    },
    {
      title: "A new Java manager",
      description:
        "Settings → Java groups installations by where they came from. See which instances use each one, the space it takes up and whether it can start."
    },
    {
      title: "Choose a default for each Java version",
      description:
        "Automatic uses GDLauncher-managed Java by default. Pick a specific installation to use your system Java. Existing manual system profile choices carry over where possible."
    },
    {
      title: "Browse Java builds",
      description:
        "Search by version and distribution, follow download and extraction progress or select a Java executable with the file picker."
    },
    {
      title: "Automatic updates for managed Java",
      description:
        "GDLauncher keeps the Java builds it installs up to date by default. You can keep a specific build or turn off automatic updates in Java settings."
    },
    {
      title: "Java warnings with next steps",
      description:
        "See known security issues and available fixes, memory limits for 32-bit Java and when a Mac is running Java through Rosetta."
    },
    {
      title: "See what’s ahead in the launch queue",
      description:
        "A waiting instance names the one ahead of it. You can leave the queue, and games that are ready to play can start during another install."
    },
    {
      title: "See installed versions in search results",
      description:
        "Check which version an instance has and see when the installed file is linked elsewhere."
    },
    {
      title: "Manage a server that’s still running after a restart",
      description:
        "The server page and dock can stop a server from a previous session or clear an outdated record."
    },
    {
      title: "Turn the whitelist on or off",
      description:
        "The switch on the Whitelist tab also takes effect on a running server without a restart."
    },
    {
      title: "Recover servers after a database reset",
      description:
        "GDLauncher saves settings in server.json alongside each server and can rebuild library entries from those files."
    },
    {
      title: "Install custom themes",
      description:
        "Drop a .gdltheme file onto the window or install it in Settings → Appearance. Themes can change the layout, artwork, colors, sounds and effects."
    },
    {
      title: "Silent Night",
      description:
        "During the holiday season, try a winter theme with snow and lights. Switch back early or let GDLauncher restore your previous theme when the season ends."
    },
    {
      title: "Customize sounds and effects",
      description:
        "Use Customize in Appearance to control theme sounds and visual effects separately. These preferences carry across themes."
    },
    {
      title: "Reset the theme from the keyboard",
      description:
        "Press Ctrl+Alt+Shift+T on Windows or Linux, or Command+Option+Shift+T on Mac. A theme that fails to load falls back to the default."
    },
    {
      title: "Four more languages",
      description:
        "French, Russian, Spanish and Simplified Chinese join English, Italian and Japanese."
    },
    {
      title: "Recover the launcher database after an update",
      description:
        "GDLauncher backs up its database before upgrading it. If an older build can’t read the newer database, it can offer a compatible backup. Back up your worlds separately."
    },
    {
      title: "Choose what moves with your data",
      description:
        "When GDLauncher finds unrelated items in the old folder, you can move them too or leave them there."
    },
    {
      title: "Linux DEB and RPM updates",
      description:
        "Future updates can be installed from the launcher. GDLauncher requests system permission before stopping your session."
    }
  ],
  improved: [
    {
      title: "Faster return visits",
      description:
        "GDLauncher caches rendered map areas locally, loads the visible area first and checks for terrain changes after you quit the game."
    },
    {
      title: "Get a new version of a downloaded world",
      description:
        "Update installs a separate save so you can keep playing the original."
    },
    {
      title: "World lists refresh while you pick a destination",
      description:
        "If a pack changes on disk, GDLauncher asks you to check the list again before replacing it."
    },
    {
      title: "Pick up an interrupted install",
      description:
        "Press Play to continue, even after upgrading from 2.0.40. GDLauncher reuses completed downloads and offers to cancel or replace an unfinished change in Repair when it’s safe."
    },
    {
      title: "Less work for Repair",
      description:
        "The initial check focuses on files the pack owns. Repair reuses its scan and checks possible leftovers only when you ask."
    },
    {
      title: "Clearer failure messages",
      description:
        "Play, Repair and Cancel explain what to do next in your language. A locked file error names the file that needs attention."
    },
    {
      title: "Keep more of your original setup",
      description:
        "Imports read supported Java paths, memory limits, JVM arguments and custom commands. Detection also covers more default folders and custom game locations."
    },
    {
      title: "Choose exactly what a share includes",
      description:
        "Open Advanced to review the upload list and change individual selections. Worlds and their backups are excluded by default."
    },
    {
      title: "More complete Modrinth exports",
      description:
        "When GDLauncher can’t verify a local mod against Modrinth, it includes the file in the export. Each linked file keeps its own version details."
    },
    {
      title: "More reliable exports",
      description:
        "Non-mod add-ons keep their folders. If a linked mod changes or disappears during export, GDLauncher names the file so you can fix it."
    },
    {
      title: "Clearer import failures",
      description:
        "Folder imports explain unreadable files and low disk space. A missing remote icon no longer blocks an otherwise valid archive."
    },
    {
      title: "Choose Java per instance",
      description:
        "Use Automatic, a specific Java installation, a custom profile or an executable. Instance settings flag versions that may be too old for the game."
    },
    {
      title: "Know what removing Java will affect",
      description:
        "Review the instances using an installation or profile before removing it. In-use files can wait until the game closes."
    },
    {
      title: "Hold Stop to end a game",
      description:
        "The button fills as you hold it. Releasing early cancels the action, and releasing after a stop won’t start the game again."
    },
    {
      title: "Reconnect to running games",
      description:
        "After a launcher restart, GDLauncher can pick up a game it started earlier, track playtime and run the post-exit command when it closes."
    },
    {
      title: "Return to the launcher after playing",
      description:
        "With Close Window selected, GDLauncher stays in the background and reopens after the game exits. Starting GDLauncher again also brings back a hidden window."
    },
    {
      title: "See why a game stopped",
      description:
        "Launch failures and crashes point you to the log. Download failures distinguish connection issues, missing files, damaged downloads and disk errors."
    },
    {
      title: "Find past sessions faster",
      description:
        "Logs load when you select a session. New sessions appear while the tab is open, and searches handle large logs and empty matches better."
    },
    {
      title: "Follow custom commands",
      description:
        "Notifications show when pre-launch and post-exit commands run and how they finish. Failed commands identify missing programs."
    },
    {
      title: "Test a global command on any instance",
      description:
        "Press Test, then search for the instance you want. Each test gets its own result."
    },
    {
      title: "More compatible mod choices",
      description:
        "Quilt instances can use Fabric builds, and NeoForge on Minecraft 1.20.1 can use Forge builds. One-click installs prefer a build for your own loader."
    },
    {
      title: "Update several add-ons at once",
      description:
        "Update All can run four updates in parallel. If you close the updater early, it tells you how many haven’t started."
    },
    {
      title: "More accurate dependency checks",
      description:
        "GDLauncher looks for dependencies that fit the target loader, recognizes libraries already on disk and tells you about skipped or disabled dependencies."
    },
    {
      title: "Search follows the destination",
      description:
        "Opening search from an instance, world or server selects the relevant add-on type and compatible versions. Direct links and share codes hide unrelated filters."
    },
    {
      title: "Retry failed searches and version lists",
      description:
        "You can retry a failed lookup without leaving the page. Patch notes can also be reloaded."
    },
    {
      title: "Install errors stay visible",
      description:
        "Failed add-on installs leave a notification you can dismiss when you’re ready. Progress follows the specific download you started."
    },
    {
      title: "Faster add-on scans",
      description:
        "GDLauncher scans in batches, skips unreadable files and picks up files added during a scan on the next refresh."
    },
    {
      title: "Give worlds time to save",
      description:
        "Stop, Quit, Restart and Install Now wait for the server to finish saving. If you need to force a stop, GDLauncher asks you to confirm."
    },
    {
      title: "Recover from a failed server repair",
      description:
        "Repair sets aside mods, libraries and game files so it can restore them if interrupted. Back up custom files in the folders it replaces before you start."
    },
    {
      title: "Safer server deletion",
      description:
        "The confirmation explains what happens to the world. With the Recycle Bin setting enabled, GDLauncher moves the server folder there after the server exits."
    },
    {
      title: "Clearer server logs and status",
      description:
        "The console keeps its last output after a stop, search follows new lines and a failed first install is labeled separately from a failed repair."
    },
    {
      title: "More messages in your language",
      description:
        "Translations now cover more of search, add-on installation, dependency warnings, shader setup, Repair, data folder moves and world management."
    },
    {
      title: "Switch accounts from the top bar",
      description:
        "The account list opens over the other controls, keeping the search box in place and giving long account names more room."
    },
    {
      title: "More consistent dialogs",
      description:
        "Common actions, warnings and confirmations share a layout. Long error messages wrap so you can still reach the buttons."
    },
    {
      title: "A clearer notification area",
      description:
        "Large database warnings move into the notification list. Crash, task and install notices work with side navigation too."
    },
    {
      title: "Better fit on small screens",
      description:
        "The launcher respects short displays. Search remains usable in narrow windows, and Repair and Share keep their actions in reach when Advanced is open."
    },
    {
      title: "Clearer folder deletion choices",
      description:
        "See which instances will be removed and whether they’ll go to the Recycle Bin. You can also remove the folder and keep its contents."
    },
    {
      title: "See when an instance is being duplicated",
      description:
        "A notification follows the copy and the Duplicate action waits for it to finish."
    },
    {
      title: "More protection against accidental deletes",
      description:
        "A quick second click won’t delete the next item in a list. Bulk removals and permanent deletion of files you can’t download again ask for confirmation."
    },
    {
      title: "Sign-in recovery",
      description:
        "GDLauncher refreshes an expired Microsoft session before Play. If sign-in stalls, you can retry or use a device code."
    },
    {
      title: "Copy error messages",
      description:
        "Use the copy action on error notifications when asking for help."
    },
    {
      title: "Check the destination before moving",
      description:
        "GDLauncher checks free space, lists folder links and active tasks that block a move, and verifies copied files before removing originals."
    },
    {
      title: "Know when your usual data folder is missing",
      description:
        "If a drive is disconnected, reconnect it and retry or choose to keep the default folder. Switching to existing data shows what GDLauncher found there."
    },
    {
      title: "Switch folders without mixing files",
      description:
        "Choose an empty destination for a move or switch to a folder containing GDLauncher data. A folder holding only unrelated files is refused."
    },
    {
      title: "A clearer startup recovery screen",
      description:
        "See the problem, the recommended action and selectable log details together. Reset asks for confirmation and sets aside the existing database files."
    },
    {
      title: "Resume more downloads",
      description:
        "A stalled transfer can continue from the last downloaded byte. If the server won’t resume, GDLauncher retries from the beginning."
    },
    {
      title: "More accurate progress and cancellation",
      description:
        "Resumed files count toward the total. Cancelling an install or download waits for writes to finish before cleaning up."
    },
    {
      title: "Safer cache cleanup",
      description:
        "Busy caches tell you what’s using them. Finish the game, download or export before clearing its cache."
    },
    {
      title: "Database upgrades for older installations",
      description:
        "GDLauncher can convert databases from early 2.0 releases on first start. The new SQLite code lets the launcher read data while it saves changes."
    },
    {
      title: "Confirm a move to an older release",
      description:
        "Changing from a beta or alpha channel to an older build now asks first. Startup recovery checks the channel you last chose."
    },
    {
      title: "Confirm before stopping work",
      description:
        "Closing, restarting or installing an update warns you before stopping a local server or cancelling active downloads and installs."
    },
    {
      title: "Know what’s holding up a quit or update",
      description:
        "GDLauncher names running games, servers and tasks. You can wait, stop now or keep the launcher open."
    },
    {
      title: "Faster startup when offline",
      description:
        "The launcher can open while online services are unavailable, including on first launch when animations can’t be downloaded. Offline Play spends less time retrying connections."
    },
    {
      title: "Windows ZIP builds get a manual update link",
      description:
        "An extracted copy tells you when a new release is available and where to get it, without installing a second copy."
    },
    {
      title: "macOS 13 or later is required",
      description:
        "This release uses a newer Electron runtime. The updater keeps Macs running macOS 12 or earlier on their existing version."
    }
  ],
  fixed: [
    {
      title: "New saves appear even when you open Worlds while playing"
    },
    {
      title: "Deleting a world now removes its files after confirmation",
      description:
        "Rename, Duplicate and Delete are unavailable while the game is starting or running."
    },
    {
      title:
        "Modrinth projects with both a mod and a data pack install the right file",
      description:
        "Data pack search also works for vanilla instances and when you paste a project link or ID."
    },
    {
      title:
        "Data packs with a byte order mark at the start of pack.mcmeta are recognized"
    },
    {
      title: "Disabled mods stay disabled across pack changes",
      description:
        "Updates handle renamed and disabled copies without leaving two active versions. Repair can switch off a conflicting personal copy when restoring the pack’s mod."
    },
    {
      title: "Worlds and local changes survive more update scenarios",
      description:
        "Pack changes protect saves even when folder names differ in case. A damaged download stops the update before it replaces the installed version."
    },
    {
      title: "Unpairing handles unfinished changes",
      description:
        "Unpair cancels a pending update or repair before it starts replacing files. Once files have changed, finish setup before unlinking the pack."
    },
    {
      title: "A damaged pack file list no longer locks you out",
      description:
        "You can still play an installed pack and use Repair to rebuild its file list before changing versions."
    },
    {
      title:
        "Changing versions no longer closes the version list when it refreshes"
    },
    {
      title:
        "Imported Modrinth packs keep enabled optional files through updates and Repair",
      description:
        "Modrinth installs also apply files intended only for the client."
    },
    {
      title: "CurseForge Quilt packs install and import again"
    },
    {
      title: "Failed setup requests appear on the instance immediately",
      description:
        "A failed Play, Repair or version change could leave the tile showing Queued."
    },
    {
      title:
        "Legacy Fabric instances from Prism Launcher and ATLauncher launch correctly"
    },
    {
      title:
        "Prism and MultiMC imports handle Windows Java paths without .exe and commands containing encoded URLs"
    },
    {
      title: "Imported instances can include linked game folders",
      description:
        "Archive imports skip links that could pull in unrelated files."
    },
    {
      title: "Exports to another drive clean up their temporary files",
      description:
        "Double-clicking Begin export starts one job, and quitting waits for active exports."
    },
    {
      title: "Editing a share can clear its title or download limit",
      description:
        "Creating and editing shares now use the same rules for limits."
    },
    {
      title: "Long share requests keep waiting for a result",
      description:
        "A slow response no longer ends the wait early. Reporting a share while signed out opens the account prompt."
    },
    {
      title:
        "A newer Java override no longer triggers the same warning on every launch"
    },
    {
      title: "Play anyway works offline",
      description:
        "The expired account and Java prompts could send you back and forth without starting Minecraft."
    },
    {
      title: "Missing or broken managed Java installations download again",
      description:
        "Selecting a built-in profile also installs its Java when needed."
    },
    {
      title: "Low global memory settings no longer prevent launch",
      description:
        "Games also tolerate unsupported options added by Java advisories."
    },
    {
      title:
        "Game logs keep the final lines, stack traces and output outside standard Minecraft log entries",
      description:
        "Split characters and color codes display correctly, and a malformed entry no longer hides the rest of the output."
    },
    {
      title:
        "Cleaning the cache keeps version information needed for offline play"
    },
    {
      title: "Games start from more network and mapped drives",
      description: "Previously linked native libraries can also stay in place."
    },
    {
      title: "Stopping a copied instance won’t stop the original",
      description:
        "GDLauncher checks which folder a running game or server belongs to, even if you copied its folder by hand."
    },
    {
      title: "Game tracking survives Linux clock changes",
      description:
        "Duplicating an instance no longer copies the running game’s process record."
    },
    {
      title: "Updates follow the release channel you selected",
      description:
        "Modrinth updates use the platform’s recommended file for your setup."
    },
    {
      title: "Shader setup remembers your chosen version",
      description:
        "Resume a failed or dismissed loader setup without losing the shader version you clicked."
    },
    {
      title: "Version filters follow the selected instance",
      description:
        "Switching instances no longer leaves the previous instance’s results on screen. Server data packs use their own compatibility rules."
    },
    {
      title: "CurseForge file links install only on compatible targets"
    },
    {
      title: "Add-ons install and update across drives",
      description:
        "Very long filenames, mixed-case extensions and files you copied in by hand are handled more reliably."
    },
    {
      title: "Deleting one copy leaves the other alone",
      description:
        "When an enabled and a disabled copy both exist, each action targets the file you picked."
    },
    {
      title: "Modrinth author names and CurseForge icons display more reliably",
      description:
        "Missing thumbnails fall back to the full logo, and changing pages no longer mixes up project teams."
    },
    {
      title: "Embedded videos play in the packaged launcher",
      description:
        "Add-on descriptions, changelogs and icons also get stricter checks before they appear."
    },
    {
      title: "Auto-restart respects a normal shutdown",
      description:
        "Stopping from inside Minecraft, RCON or a data pack leaves the server off. A manual start resets the crash counter."
    },
    {
      title:
        "Forge and NeoForge server packs start with their launch arguments",
      description:
        "GDLauncher detects preinstalled loaders and installs a missing loader when a CurseForge server pack requires one."
    },
    {
      title: "Quilt servers install in paths containing spaces"
    },
    {
      title: "Server pack installs preserve existing worlds",
      description:
        "Start also stays unavailable while the server is installing."
    },
    {
      title: "Server data packs go into the data pack folder",
      description:
        "Add-on searches and dependency checks account for the server loader and files already installed."
    },
    {
      title: "Editing one server setting keeps the others",
      description:
        "Unsaved properties survive a stop, unrelated changes preserve extra Java arguments and large memory settings keep their value."
    },
    {
      title:
        "Operator permissions reflect the level assigned by the running server"
    },
    {
      title: "Servers appear in library search and accordion views",
      description:
        "Removing a server folder keeps its remaining servers in distinct positions in the library."
    },
    {
      title: "Escape closes only the top dialog",
      description:
        "Dialogs that need to stay open during an operation also respect that restriction on Escape and backdrop clicks."
    },
    {
      title: "Keyboard navigation shows checkbox focus and selection controls"
    },
    {
      title:
        "Transparent themes no longer show the previous page after a transition",
      description: "Search filters also have their own background."
    },
    {
      title:
        "Names containing special characters display correctly in tasks, dialogs and search"
    },
    {
      title: "Library drag and drop follows the preview",
      description:
        "Renaming and rescanning instances also preserve their settings, identity and playtime more reliably."
    },
    {
      title: "A broken instance no longer hides the rest of the library",
      description:
        "You can delete broken entries and remove a folder even if an instance was already deleted outside GDLauncher."
    },
    {
      title: "Creating an instance keeps your choices after a failure",
      description:
        "Repeated clicks start one creation request. Changing an instance icon also works with more image URLs."
    },
    {
      title: "Settings keep your edits",
      description:
        "Resolution changes survive navigation and failed saves. Background refreshes no longer overwrite profile edits, and a failed language change can be retried."
    },
    {
      title: "Actions stay with the instance or account you selected",
      description:
        "An open editor, picker or delete dialog won’t silently switch targets as other entries change."
    },
    {
      title:
        "Temporary Xbox or Minecraft errors no longer clear a saved Microsoft sign-in",
      description:
        "Signing in again from Settings returns you there. Profile verification can also be retried."
    },
    {
      title: "Avatars recover from failed skin downloads"
    },
    {
      title: "Deleting files on a full disk",
      description:
        "If the Recycle Bin can’t accept a file because the drive is full, you can choose Delete for good for that item. Your usual deletion preference stays the same."
    },
    {
      title: "Recycle Bin preferences apply to more files",
      description:
        "Deleted mods, packs, worlds and server add-ons follow your setting. On macOS, moving items to Trash no longer depends on Finder."
    },
    {
      title: "Folder links no longer lead cache cleanup into unrelated files",
      description:
        "Archive extraction and downloaded filenames also get stricter checks to keep files in their intended folders."
    },
    {
      title: "Removing an account is less likely to delete the database backup",
      description:
        "If disk space runs low while removing account details from the backup, GDLauncher can retry with less space."
    },
    {
      title:
        "Large modpack overrides are no longer limited by the sharing upload size"
    },
    {
      title: "A failed metadata request no longer spoils later downloads",
      description:
        "GDLauncher retries temporary failures, respects rate limits and checks file hashes before using downloads."
    },
    {
      title: "Update notices keep their state",
      description:
        "Later stays dismissed for the same download, failures appear once and Retry remains available. If an install stops the launcher service, the notice explains how to restart."
    },
    {
      title:
        "Opening an install link no longer repeats the action after a restart"
    },
    {
      title:
        "Windows downloads retry files briefly held by antivirus or backup software",
      description:
        "Long paths and read-only files also cause fewer failures during modpack updates and Repair."
    },
    {
      title: "Minecraft starts without an extra Java console window on Windows"
    },
    {
      title: "Linux AppImage and ZIP builds start on more Ubuntu 24.04 systems",
      description:
        "Older Minecraft releases also start on Linux systems that don’t report an OS version."
    },
    {
      title:
        "AppImage and macOS updates check that they can proceed before stopping the launcher service"
    }
  ]
}

export default changelogs
