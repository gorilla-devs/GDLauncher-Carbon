import path from "node:path"

/** Every addon type that is not `mods`. Values are `AddonType`'s serialised
 *  form, as it arrives on `Mod.addon_type`. */
export type NonModAddonType =
  | "resourcepacks"
  | "shaders"
  | "datapacks"
  | "worlds"

/**
 * On-disk folder per addon type, mirroring `AddonType::get_folder_path`.
 * Two differ from their type name: `shaders` install into `shaderpacks/`,
 * and `worlds` into `saves/`.
 */
export const ADDON_FOLDER: Record<NonModAddonType, string> = {
  resourcepacks: "resourcepacks",
  shaders: "shaderpacks",
  datapacks: "datapacks",
  worlds: "saves"
}

export const addonDir = (
  instanceRoot: string,
  addonType: NonModAddonType
): string => path.join(instanceRoot, ADDON_FOLDER[addonType])

export interface AddonFixture {
  addonType: NonModAddonType
  platform: "curseforge" | "modrinth"
  /** Search string that reaches the project as the first result. */
  query: string
  /** Platform project id, checked against the platform API. */
  projectId: string
  /** The search page's content-type filter (`FEUnifiedSearchType`'s
   *  serialised form). It is singular where `addonType` is plural. */
  searchType: string
}

/**
 * Worlds and datapacks are CurseForge-only: Modrinth has no world type and
 * files datapacks as mods, which would land in `mods/`.
 *
 * Each fixture targets 1.20.1, has no dependencies, small files, and two
 * newest versions with different file hashes (files are matched by hash).
 */
export const ADDON_FIXTURES: AddonFixture[] = [
  // CurseForge classId 12 (ResourcePacks). Small files, no dependencies.
  {
    addonType: "resourcepacks",
    platform: "curseforge",
    query: "Eclectic Trove",
    projectId: "538850",
    searchType: "resourcePack"
  },
  // Modrinth `project_type` "resourcepack". Small files, no dependencies.
  {
    addonType: "resourcepacks",
    platform: "modrinth",
    query: "Low On Fire",
    projectId: "RRxvWKNC",
    searchType: "resourcePack"
  },
  // CurseForge classId 6552 (Shaders). Small files, no dependencies.
  {
    addonType: "shaders",
    platform: "curseforge",
    query: "Sildurs Vibrant Shaders",
    projectId: "544096",
    searchType: "shader"
  },
  // Modrinth `project_type` "shader". Small files, no dependencies.
  {
    addonType: "shaders",
    platform: "modrinth",
    query: "Complementary Reimagined",
    projectId: "HVnmMxH1",
    searchType: "shader"
  },
  // CurseForge classId 6945 (Datapacks). Small files, no dependencies.
  {
    addonType: "datapacks",
    platform: "curseforge",
    query: "Dynamic Lights",
    projectId: "831385",
    searchType: "datapack"
  },
  // CurseForge classId 17 (Worlds). The smallest multi-version world without
  // dependencies found (a few MB).
  {
    addonType: "worlds",
    platform: "curseforge",
    query: "Find The Button Plus 2",
    projectId: "1310753",
    searchType: "world"
  }
]
