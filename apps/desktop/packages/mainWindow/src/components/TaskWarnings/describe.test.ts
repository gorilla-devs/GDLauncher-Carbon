import { describe, expect, it } from "vitest"
import i18next from "i18next"
import type {
  FESkippedDependencyReason,
  FETaskWarnings
} from "@gd/core_module/bindings"
import english from "../../../../../../../packages/i18n/locale/english/notifications.json"
import { describeTaskWarnings, type Translate } from "./describe"

const t: Translate = (key, options) => {
  if (!options) return key
  const { interpolation: _, ...rest } = options
  return `${key} ${JSON.stringify(rest)}`
}

const skipped = (
  reason: FESkippedDependencyReason,
  name: string | null = "Sodium",
  project_id = "AANobbMI",
  platform: "Curseforge" | "Modrinth" = "Modrinth"
) =>
  ({
    type: "SkippedDependency",
    value: { name, platform, project_id, reason }
  }) as const

const replaced = (pinned: string, installed: string) =>
  ({
    type: "ReplacedPinnedVersion",
    value: { name: "Sodium", project_id: "AANobbMI", pinned, installed }
  }) as const

const label = (name: string, project: string) =>
  `notifications:_trn_addon_dependency_label ${JSON.stringify({ name, project })}`

describe("describeTaskWarnings", () => {
  it("names the addon, its instance and every skipped dependency with its reason", () => {
    const entry: FETaskWarnings = {
      id: 7,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "Translations for Sodium", instance_name: "Vanilla" }
      },
      subject: null,
      warnings: [
        skipped("NoCompatibleVersion"),
        skipped("NotDownloadable", "Private Library", "9", "Curseforge")
      ]
    }
    expect(describeTaskWarnings(entry, t)).toEqual({
      title:
        'notifications:_trn_addon_dependencies_skipped_in_instance {"title":"Translations for Sodium","instance":"Vanilla"}',
      lines: [
        `notifications:_trn_addon_dependency_skipped_no_compatible_version ${JSON.stringify({ dependency: label("Sodium", "AANobbMI") })}`,
        `notifications:_trn_addon_dependency_skipped_not_downloadable ${JSON.stringify({ dependency: label("Private Library", "9") })}`
      ],
      hint: 'notifications:_trn_addon_dependencies_skipped_hint {"title":"Translations for Sodium"}'
    })
  })

  it("names a dependency the platform no longer knows by platform and id, and a file only once", () => {
    const entry: FETaskWarnings = {
      id: 9,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "Parent", instance_name: "Pack" }
      },
      subject: null,
      warnings: [
        skipped("Unavailable", null, "12345", "Curseforge"),
        skipped("Unavailable", null, "AANobbMI", "Modrinth"),
        skipped("Unavailable", "library-1.0.jar", "library-1.0.jar")
      ]
    }
    expect(describeTaskWarnings(entry, t)?.lines).toEqual([
      `notifications:_trn_addon_dependency_skipped_unavailable ${JSON.stringify({ dependency: 'notifications:_trn_addon_dependency_unnamed_curseforge {"project":"12345"}' })}`,
      `notifications:_trn_addon_dependency_skipped_unavailable ${JSON.stringify({ dependency: 'notifications:_trn_addon_dependency_unnamed_modrinth {"project":"AANobbMI"}' })}`,
      `notifications:_trn_addon_dependency_skipped_unavailable ${JSON.stringify({ dependency: "library-1.0.jar" })}`
    ])
  })

  it("falls back to a generic addon name and stays silent without warnings", () => {
    const entry: FETaskWarnings = {
      id: 8,
      name: { translation: "InstanceTaskDeleting" },
      subject: null,
      warnings: [skipped("Unavailable")]
    }
    expect(describeTaskWarnings(entry, t)?.title).toBe(
      'notifications:_trn_addon_dependencies_skipped {"title":"notifications:_trn_addon_fallback_name"}'
    )
    expect(describeTaskWarnings({ ...entry, warnings: [] }, t)).toBeNull()
  })

  it("shows names with apostrophes as written under the app's escaping i18next", async () => {
    // The app keeps i18next's default escapeValue: true.
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 10,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "Farmer's Delight", instance_name: "Steve's <Pack>" }
      },
      subject: null,
      warnings: [skipped("NoCompatibleVersion", "Biomes O' Plenty", "220318")]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Farmer's Delight was installed in Steve's <Pack> without some of its required dependencies",
      lines: [
        "Biomes O' Plenty (220318): no version for this Minecraft version and mod loader"
      ],
      hint: "If the game does not start, install them yourself or remove Farmer's Delight."
    })
  })
  it("names the addon by its project title, not a version name like 4.0", () => {
    const entry: FETaskWarnings = {
      id: 11,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "4.0", instance_name: "Vanilla" }
      },
      subject: "Cobblemon Emissive Ores",
      warnings: [skipped("NoCompatibleVersion", "Cobblemon", "MdwFAVRL")]
    }
    const toast = describeTaskWarnings(entry, t)
    expect(toast?.title).toBe(
      'notifications:_trn_addon_dependencies_skipped_in_instance {"title":"Cobblemon Emissive Ores","instance":"Vanilla"}'
    )
    expect(toast?.hint).toBe(
      'notifications:_trn_addon_dependencies_skipped_hint {"title":"Cobblemon Emissive Ores"}'
    )
  })

  it("says which pinned version was replaced and by which", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 12,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "Iris 1.11.4", instance_name: "Shaders" }
      },
      subject: "Iris Shaders",
      warnings: [replaced("mc26.1.2-0.9.2", "mc26.1.1-0.8.9-fabric")]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Iris Shaders was installed in Shaders, but not with the dependency versions it asks for",
      lines: [
        "Sodium (AANobbMI): installed mc26.1.1-0.8.9-fabric, because the required mc26.1.2-0.9.2 is not for this Minecraft version and mod loader"
      ],
      hint: "If the game does not start, try another version of Iris Shaders or remove it."
    })
    // A skipped dependency next to it decides the title and the way out.
    const mixed = describeTaskWarnings(
      { ...entry, warnings: [replaced("a", "b"), skipped("Unavailable")] },
      translate
    )
    expect(mixed?.title).toBe(
      "Iris Shaders was installed in Shaders without some of its required dependencies"
    )
    expect(mixed?.lines).toHaveLength(2)
    expect(mixed?.hint).toBe(
      "If the game does not start, install them yourself or remove Iris Shaders."
    )
  })
  it("names the server a server addon was installed on, and why each dependency is missing", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 13,
      name: {
        translation: "ServerTaskInstallMod",
        args: {
          mod_name: "Server addon and required dependencies",
          server_name: "Steve's Create SMP"
        }
      },
      subject: "Create: Steam 'n' Rails",
      warnings: [
        skipped("NotForServers", "Shader Toggle", "toggle"),
        skipped("RemovedDuringInstall", "Create", "LNytGWDc"),
        skipped("NoCompatibleVersion", "Flywheel", "5lpoZ8Ce")
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Create: Steam 'n' Rails was installed on Steve's Create SMP without some of its required dependencies",
      lines: [
        "Shader Toggle (toggle): its authors say it does not run on servers",
        "Create (LNytGWDc): it was removed while the installation was running",
        "Flywheel (5lpoZ8Ce): no version for this Minecraft version and mod loader"
      ],
      hint: "If the server does not start, install them yourself or remove Create: Steam 'n' Rails."
    })
  })

  it("says which required dependencies are installed but disabled, and to enable them", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 17,
      name: {
        translation: "InstanceTaskInstallMod",
        args: { mod_name: "Sodium Extra 0.5", instance_name: "Steve's Pack" }
      },
      subject: "Sodium Extra",
      warnings: [
        skipped("Disabled", "Fabric API", "306612", "Curseforge"),
        skipped("Disabled", "Sodium", "AANobbMI")
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Sodium Extra was installed in Steve's Pack, but some of its required dependencies are disabled",
      lines: [
        "Fabric API (306612): installed, but disabled",
        "Sodium (AANobbMI): installed, but disabled"
      ],
      hint: "Enable them in the instance's Addons tab, or the game may not start with Sodium Extra."
    })
    // Next to one that is missing, the missing one decides the title.
    const mixed = describeTaskWarnings(
      {
        ...entry,
        warnings: [
          skipped("Disabled", "Fabric API", "306612", "Curseforge"),
          skipped("NoCompatibleVersion")
        ]
      },
      translate
    )
    expect(mixed?.title).toBe(
      "Sodium Extra was installed in Steve's Pack without some of its required dependencies"
    )
    expect(mixed?.lines).toEqual([
      "Fabric API (306612): installed, but disabled",
      "Sodium (AANobbMI): no version for this Minecraft version and mod loader"
    ])
    expect(
      describeTaskWarnings(
        {
          ...entry,
          name: { translation: "InstanceTaskDeleting" },
          warnings: [skipped("Disabled", "Fabric API", "306612", "Curseforge")]
        },
        t
      )?.title
    ).toBe(
      'notifications:_trn_addon_dependencies_disabled {"title":"Sodium Extra"}'
    )
  })

  it("says which version was installed when two addons ask for different ones", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 14,
      name: {
        translation: "ServerTaskInstallMod",
        args: { mod_name: "Server addon", server_name: "Cobblemon" }
      },
      subject: "Cobblemon Addon",
      warnings: [
        {
          type: "ConflictingVersions",
          value: {
            name: "Cobblemon",
            platform: "Modrinth",
            project_id: "MdwFAVRL",
            installed: "1.5.2"
          }
        }
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Cobblemon Addon was installed on Cobblemon, but not with the dependency versions it asks for",
      lines: [
        "Cobblemon (MdwFAVRL): the addons ask for different versions of it, 1.5.2 was installed"
      ],
      hint: "If the server does not start, try another version of Cobblemon Addon or remove it."
    })
  })

  it("says which links a server's modpack files were not written through, and the way out", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 15,
      name: {
        translation: "ServerTaskInstallFromModpack",
        args: { server_name: "Steve's SMP" }
      },
      subject: null,
      warnings: [
        { type: "PackFilesSkippedAtLink", value: { path: "config" } },
        { type: "PackFilesSkippedAtLink", value: { path: "kubejs/assets" } }
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title: "Some modpack files were not installed on Steve's SMP",
      lines: [
        "config: this is a link to a file or folder stored elsewhere, and GDLauncher does not write through links",
        "kubejs/assets: this is a link to a file or folder stored elsewhere, and GDLauncher does not write through links"
      ],
      hint: "What the link points to was not changed. Copy the modpack's files there yourself, or replace the link with a normal folder and run Repair again."
    })
  })
  it("says under which name a world was saved when a save already had its own, and that the existing save is untouched", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 16,
      name: {
        translation: "InstanceTaskInstallMod",
        args: {
          mod_name: "Parkour Paradise v2.zip",
          instance_name: "Steve's Maps"
        }
      },
      subject: "Parkour Paradise",
      warnings: [
        {
          type: "WorldNameTaken",
          value: {
            name: "Parkour Paradise",
            saved_as: "Parkour Paradise (copy 1)"
          }
        }
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Parkour Paradise was installed in Steve's Maps as a separate save",
      lines: [
        'A save named "Parkour Paradise" already exists, so this world was saved as "Parkour Paradise (copy 1)"'
      ],
      hint: "Your existing save was not changed. Both saves are listed in the instance's Worlds tab and in Minecraft."
    })
  })
  it("says which files a modpack update kept, why, and where to review them", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 17,
      name: {
        translation: "InstanceTaskPrepare",
        args: { name: "Steve's Pack" }
      },
      subject: null,
      warnings: [
        {
          type: "PreviousPackFilesKept",
          value: { platform: "Curseforge", reason: "VersionUnavailable" }
        }
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title:
        "Steve's Pack was updated, but files from its previous version were kept",
      lines: [
        "Its previous version is no longer available on CurseForge, so GDLauncher could not tell that version's files from yours and kept them all."
      ],
      hint: "If a mod now shows up twice or the game does not start, open Repair in the instance settings: it lists the files the modpack does not track, and you can remove the ones you no longer need."
    })
    const reasons = (["VersionUnreadable", "SomeFilesUnchecked"] as const).map(
      (reason) =>
        describeTaskWarnings(
          {
            ...entry,
            warnings: [
              {
                type: "PreviousPackFilesKept",
                value: { platform: "Modrinth", reason }
              }
            ]
          },
          translate
        )?.lines
    )
    expect(reasons).toEqual([
      [
        "The files of its previous version could not be checked, so GDLauncher could not tell them from yours and kept them all."
      ],
      [
        "Some files of its previous version could not be checked, so they were kept."
      ]
    ])
    expect(
      describeTaskWarnings(
        {
          ...entry,
          name: { translation: "InstanceTaskPrepare", args: { name: "" } }
        },
        translate
      )?.title
    ).toBe(
      "The modpack was updated, but files from its previous version were kept"
    )
  })

  it("says an update was given up, which files went missing, and offers to try it again", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const modpack = {
      type: "modrinth",
      value: { project_id: "atm10", version_id: "4.2" }
    } as const
    const entry: FETaskWarnings = {
      id: 21,
      name: {
        translation: "InstanceTaskPrepare",
        args: { name: "Steve's Pack" }
      },
      subject: null,
      warnings: [
        {
          type: "PackUpdateAbandoned",
          value: {
            instance: 4,
            files: ["mods/example-lib-2.4.jar"],
            total: 1,
            modpack
          }
        }
      ]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title: "Steve's Pack wasn't updated",
      lines: ["Antivirus may have removed mods/example-lib-2.4.jar."],
      action: { kind: "retryUpdate", instance: 4, modpack }
    })
    // What the update would have said had it finished is not said of it.
    expect(
      describeTaskWarnings(
        {
          ...entry,
          name: { translation: "InstanceTaskLaunch", args: { name: "" } },
          warnings: [
            {
              type: "PreviousPackFilesKept",
              value: { platform: "Modrinth", reason: "VersionUnavailable" }
            },
            ...entry.warnings
          ]
        },
        translate
      )
    ).toEqual({
      title: "The modpack wasn't updated",
      lines: ["Antivirus may have removed mods/example-lib-2.4.jar."],
      action: { kind: "retryUpdate", instance: 4, modpack }
    })
  })

  it("says how many files an install is missing, names the first two, and offers Repair when it can download them", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const missing = (files: string[], total: number, repairable = true) =>
      describeTaskWarnings(
        {
          id: 22,
          name: {
            translation: "InstanceTaskLaunch",
            args: { name: "Steve's Pack" }
          },
          subject: null,
          warnings: [
            {
              type: "PackFilesMissing",
              value: { instance: 9, files, total, repairable }
            }
          ]
        },
        translate
      )
    const repair = { kind: "repair", instance: 9, name: "Steve's Pack" }
    expect(missing(["mods/a.jar"], 1)).toEqual({
      title: "Steve's Pack is missing 1 file",
      lines: ["Antivirus may have removed mods/a.jar."],
      action: repair
    })
    expect(missing(["config/b.toml", "mods/a.jar"], 2)).toEqual({
      title: "Steve's Pack is missing 2 files",
      lines: ["Antivirus may have removed config/b.toml and mods/a.jar."],
      action: repair
    })
    expect(missing(["config/b.toml", "mods/a.jar"], 14)).toEqual({
      title: "Steve's Pack is missing 14 files",
      lines: [
        "Antivirus may have removed config/b.toml, mods/a.jar and 12 more."
      ],
      action: repair
    })
    // Installed from a file alone: Repair has nothing to download it from.
    expect(missing(["mods/a.jar"], 1, false)).toEqual({
      title: "Steve's Pack is missing 1 file",
      lines: ["Antivirus may have removed mods/a.jar."]
    })
  })

  it("says an update kept files the new version changed too, and offers to review them", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const kept = (files: string[]) =>
      ({ type: "PackFilesKept", value: { instance: 6, files } }) as const
    const entry = (
      warnings: FETaskWarnings["warnings"],
      name = "Steve's Pack"
    ): FETaskWarnings => ({
      id: 23,
      name: { translation: "InstanceTaskPrepare", args: { name } },
      subject: null,
      warnings
    })
    const files = ["config/example.toml", "kubejs/server_scripts/recipes.js"]
    expect(describeTaskWarnings(entry([kept(files)]), translate)).toEqual({
      title: "Steve's Pack was updated",
      lines: ["The update has its own version of 2 files you edited."],
      action: { kind: "reviewKept", instance: 6, name: "Steve's Pack", files }
    })
    expect(
      describeTaskWarnings(entry([kept(["options.cfg"])]), translate)?.lines
    ).toEqual(["The update has its own version of a file you edited."])
    // Without the instance's name there is no dialog to open.
    expect(describeTaskWarnings(entry([kept(files)], ""), translate)).toEqual({
      title: "The modpack was updated",
      lines: ["The update has its own version of 2 files you edited."]
    })
    // What else the update kept is said under the same title.
    const both = describeTaskWarnings(
      entry([
        {
          type: "PreviousPackFilesKept",
          value: { platform: "Modrinth", reason: "SomeFilesUnchecked" }
        },
        kept(files)
      ]),
      translate
    )
    expect(both?.title).toBe("Steve's Pack was updated")
    expect(both?.lines).toEqual([
      "The update has its own version of 2 files you edited.",
      "Some files of its previous version could not be checked, so they were kept."
    ])
    expect(both?.hint).toContain("open Repair in the instance settings")
    expect(both?.action?.kind).toBe("reviewKept")
  })

  it("says that an update left waiting on an unpaired instance was cancelled", async () => {
    const i18n = i18next.createInstance()
    await i18n.init({
      lng: "en",
      ns: ["notifications"],
      resources: { en: { notifications: english } }
    })
    const translate: Translate = (key, options) =>
      i18n.t(key as string, options ?? {})
    const entry: FETaskWarnings = {
      id: 31,
      name: {
        translation: "InstanceTaskLaunch",
        args: { name: "Steve's Pack" }
      },
      subject: null,
      warnings: [{ type: "UnlinkedUpdateCancelled" }]
    }
    expect(describeTaskWarnings(entry, translate)).toEqual({
      title: "Steve's Pack: unfinished modpack update cancelled",
      lines: [
        "This instance is no longer linked to the modpack. What was installed is unchanged."
      ]
    })
    expect(
      describeTaskWarnings(
        {
          ...entry,
          name: { translation: "InstanceTaskLaunch", args: { name: "" } }
        },
        translate
      )?.title
    ).toBe("An unfinished modpack update was cancelled")
  })
})
