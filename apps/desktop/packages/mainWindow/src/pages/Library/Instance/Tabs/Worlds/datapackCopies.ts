import type { FEWorld, Mod } from "@gd/core_module/bindings"

/** Identifies a data pack's project: a world pack or an addon row. */
export interface DatapackProject {
  curseforge: { project_id: number } | null
  modrinth: { project_id: string } | null
}

/** Whether two data packs are files of one Modrinth or CurseForge project. */
export const sameDatapackProject = (a: DatapackProject, b: DatapackProject) =>
  (!!a.modrinth &&
    !!b.modrinth &&
    a.modrinth.project_id === b.modrinth.project_id) ||
  (!!a.curseforge &&
    !!b.curseforge &&
    a.curseforge.project_id === b.curseforge.project_id)

/**
 * Copies of `pack`'s project with an update, in every world and the instance's
 * own data packs, matched by project like the core's "update everywhere".
 * Includes the pack itself; folders are never updated.
 */
export function datapackCopies(
  worlds: readonly FEWorld[],
  instanceMods: readonly Mod[],
  pack: DatapackProject
): { withUpdate: number } {
  let withUpdate = 0
  for (const world of worlds)
    for (const copy of world.datapacks)
      if (!copy.is_folder && copy.has_update && sameDatapackProject(copy, pack))
        withUpdate++
  for (const row of instanceMods)
    if (
      row.addon_type === "datapacks" &&
      row.has_update &&
      sameDatapackProject(row, pack)
    )
      withUpdate++
  return { withUpdate }
}
