import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  deleteInstanceViaUi,
  ensureLibraryInteractive
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import {
  changeModpackVersion,
  installModpackVersion,
  repairModpack
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_V_MID,
  MODPACK_MR_V_NEW
} from "./helpers/modpackFixtures.js"
import { withCleanup } from "./helpers/cleanup.js"

/**
 * A version change and a repair never touch a tracked file under `saves/`; a
 * missing save is recreated only when the old packinfo never recorded it. The
 * tracked save is seeded by hand (see the README).
 */
test.describe("modpack save guard", () => {
  // `authenticatedApp` is worker-scoped, so `afterEach` leaves the library
  // usable for the next test in this worker.
  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    await authenticatedApp.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  test("never deletes a pack-tracked file under saves/", async ({
    authenticatedApp
  }) => {
    const { page, harness } = authenticatedApp

    let name: string | undefined
    await withCleanup(
      async () => {
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const data = path.join(root, "instance")

        // Seed a world file and claim it for the pack. MODPACK_MR_V_NEW does
        // not ship this path, so without the guard the version change would
        // delete it.
        const rel = "saves/e2e-seeded-world/level.dat"
        const body = "seeded-by-modpackSaveGuard"
        await fs.promises.mkdir(path.dirname(path.join(data, rel)), {
          recursive: true
        })
        await fs.promises.writeFile(path.join(data, rel), body)

        // Round-trip the whole parsed object so `_version` stays; the type
        // below names only the field this test changes.
        const raw = JSON.parse(
          await fs.promises.readFile(path.join(root, "packinfo.json"), "utf8")
        ) as { files: Record<string, { sha512: string; md5: string }> }
        raw.files[`/${rel}`] = {
          sha512: createHash("sha512").update(body).digest("hex"),
          md5: createHash("md5").update(body).digest("hex")
        }
        await fs.promises.writeFile(
          path.join(root, "packinfo.json"),
          JSON.stringify(raw)
        )

        await changeModpackVersion(page, name, MODPACK_MR_V_NEW)

        expect(
          await fs.promises.readFile(path.join(data, rel), "utf8"),
          "a pack-tracked file under saves/ was modified or deleted by the upgrade"
        ).toBe(body)

        const audit = await readInstallAudit(root)
        expect(
          audit,
          "the version change wrote no install audit"
        ).not.toBeNull()
        expect(
          audit!.skipped.find((s) => s.file === `/${rel}`)?.reason,
          "the audit did not record the /saves skip"
        ).toBe("in-save-folder")
        expect(
          audit!.deleted,
          "the audit counted a pack-tracked file under saves/ among the " +
            "files this pass deleted — the /saves guard must keep it out of " +
            "this list entirely, independent of whatever survives on disk"
        ).not.toContain(`/${rel}`)
      },
      async () => {
        if (name) {
          await deleteInstanceViaUi(page, name)
        }
      },
      'cleanup for "never deletes a pack-tracked file under saves/" also failed:'
    )
  })

  test("never touches a pack-tracked file under saves/ during a repair either", async ({
    authenticatedApp
  }) => {
    const { page, harness } = authenticatedApp

    let name: string | undefined
    await withCleanup(
      async () => {
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const data = path.join(root, "instance")

        // Repair targets the installed version's manifest, and no Modrinth
        // fixture ships `overrides/saves/**`, so the seeded path is in the old
        // packinfo only. It stays pristine (bytes match the recorded hash):
        // without the guard, a pristine dropped file is deleted, while a
        // damaged one would be kept anyway. Damaged saves under repair have
        // Rust tests (`repair_saves_folder_kept_even_when_damaged`).
        const rel = "saves/e2e-seeded-world/level.dat"
        const original = "seeded-by-modpackSaveGuard-repair"
        await fs.promises.mkdir(path.dirname(path.join(data, rel)), {
          recursive: true
        })
        await fs.promises.writeFile(path.join(data, rel), original)

        const raw = JSON.parse(
          await fs.promises.readFile(path.join(root, "packinfo.json"), "utf8")
        ) as { files: Record<string, { sha512: string; md5: string }> }
        raw.files[`/${rel}`] = {
          sha512: createHash("sha512").update(original).digest("hex"),
          md5: createHash("md5").update(original).digest("hex")
        }
        await fs.promises.writeFile(
          path.join(root, "packinfo.json"),
          JSON.stringify(raw)
        )

        await repairModpack(page, name)

        expect(
          await fs.promises.readFile(path.join(data, rel), "utf8"),
          "a repair touched a pack-tracked file under saves/ — with the " +
            "guard working this must stay byte-identical; a broken guard " +
            "would let decide_dropped's pristine-matches-old arm delete it"
        ).toBe(original)

        const audit = await readInstallAudit(root)
        expect(audit, "the repair wrote no install audit").not.toBeNull()
        expect(
          audit!.skipped.find((s) => s.file === `/${rel}`)?.reason,
          "the audit did not record the /saves skip during a repair"
        ).toBe("in-save-folder")
        expect(
          audit!.deleted,
          "the audit counted a pack-tracked file under saves/ among the " +
            "files this repair deleted — the /saves guard must keep it out " +
            "of this list entirely, independent of whatever survives on disk"
        ).not.toContain(`/${rel}`)
      },
      async () => {
        if (name) {
          await deleteInstanceViaUi(page, name)
        }
      },
      'cleanup for "never touches a pack-tracked file under saves/ ' +
        'during a repair either" also failed:'
    )
  })
})
