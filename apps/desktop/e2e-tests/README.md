# E2E tests

Playwright drives the **packaged** launcher, so a build must exist before the
suite can run.

```bash
GDL_E2E=1 pnpm build:linux-x64      # or build:win-x64 / build:mac-universal
pnpm test:e2e
```

`GDL_E2E` adds the `e2e` cargo feature, which is what makes
`--gdl_e2e_auth_base` and `--gdl_e2e_entitlement_key` do anything. Without it
the same command builds the shipping artifact, which ignores both flags. No
published artifact carries the feature.

## What the mock replaces

`mock-idp/` implements the whole chain enrollment walks (Microsoft device
code, Xbox Live, XSTS and Minecraft services), so no test ever contacts a real
identity provider. It also answers `POST /v1/auth/token` on the GDL side,
because enderium validates the Microsoft `id_token` against Microsoft's live
JWKS and would always reject a locally minted one.

The entitlement response is signed with an RSA keypair generated fresh at
startup; the public half is written to the scratch runtime directory and passed
to the launcher, which is why `McEntitlement`'s offline signature check passes.

## Two modes

**proxy**: selected when both `TEST_BASE_API` and `E2E_INTERNAL_AUTH_TOKEN`
are set. A test user is provisioned from enderium, and every GDL call except
the token exchange is forwarded to the real backend. This is what CI runs.

**standalone**: the default without those variables. The GDL token is minted
locally and a small set of `/v1/*` routes are stubbed. Anything unstubbed
answers `501` naming the route. Tests needing real backend behaviour skip with
a stated reason.

`GDL_E2E_ELECTRON_ARGS` adds Chromium switches to every launch, split on
whitespace, for one machine's run (for example `--disable-gpu`). CI does not
set it.

## Adding a test

```ts
import { expect, test } from "./fixtures/index.js"

test("something", async ({ authenticatedApp }) => {
  const { page } = authenticatedApp
  // page is on /library
})
```

`authenticatedApp` is worker-scoped: one login is shared by every test the
worker runs, so return to `/library` in `afterEach` and do not assume a
pristine app. Use `freshApp` when a test needs untouched state; it pays for
its own launch.

New anchors go in `helpers/selectors.ts`, never inline in a spec.

Importing a value from a `.spec.ts` file re-registers that file's tests, so
shared constants live in helper modules (`helpers/resolutionFixtures.ts`,
`helpers/modpackFixtures.ts`).

## Install verification

`helpers/installVerify.ts` checks a completed install on disk, independent of
anything the app's UI reports. `instanceInstall.spec.ts` and
`loaderInstall.spec.ts` call it after every install in the matrix.

- **Client jar**: exists, and its full SHA-1 matches `downloads.client.sha1`
  from the cached version JSON.
- **Asset objects**: every object the index lists must exist. Content is
  hashed for a fixed sample of 20 objects per index (`sampleKeys`,
  `HASH_SAMPLE_SIZE`), picked by striding across the sorted names, so two runs
  over the same index hash the same objects. A corrupted object outside the
  sample is not caught.
- **Processor-generated libraries** (see the loader suite): existence only.
  The loader JSON carries no expected hash for most of them.

The asset layout is never guessed from the version id. `verifyAssetIndex`
reads the index's own `"virtual"` field, as the app's `get_assets_dir` and
`reconstruct_assets` do: virtual indexes live under
`assets/virtual/<indexId>/<name>`, the rest under
`assets/objects/<hash prefix>/<hash>`. Only the 1.6.x line (index id
`legacy`) is virtual; 1.7.10 already uses the modern layout. `1.6.4` is pinned
in `versionMatrix.ts` so a real install covers the virtual branch.

## Instance install suite

`instanceInstall.spec.ts` installs a matrix of real Minecraft versions end to
end (create the instance, wait for the install, assert it is ready to play)
through the UI, against the real Mojang CDN.

### The version matrix

`globalSetup.ts` resolves the matrix once per run, before any worker starts,
and passes it to every worker through `E2E_VERSION_MATRIX`. It has two
sources:

- **Pinned** (`versionMatrix.ts`'s `PINNED_VERSIONS`): versions on each side of
  a real format boundary (legacy and modern asset index, pre/post-1.13
  flattening, LWJGL 2 and 3), plus the manifest's newest release, resolved at
  run time.
- **Random**: a seeded draw of further releases, so coverage of older versions
  accumulates across runs.

Two env vars control the draw:

- `E2E_VERSION_SEED`: the mulberry32 seed. Unset picks one from the clock and
  prints it; set it to reproduce a draw.
- `E2E_VERSION_RANDOM_COUNT`: how many random versions to add to the pinned
  set. Defaults to 2.

Every run prints the resolved matrix and its seed up front:

```
  e2e version matrix
  seed: 469278827   (replay with E2E_VERSION_SEED=469278827)
    - 26.2 (pinned)
    - 1.20.1 (pinned)
    - 1.16.5 (pinned)
    - 1.12.2 (pinned)
    - 1.7.10 (pinned)
    - 1.6.4 (pinned)
    - 1.8.5 (random)
    - 1.10.2 (random)
```

To replay a failed run, take the seed from that banner (it is also in the
failing test's title) and re-run with `E2E_VERSION_SEED=<seed>`.

A failure in a random entry may predate the commit under test: finding such
breakage is what the random draw is for. Treat it as a bug report on that
version, not as a reason to re-roll the seed.

### Inspecting the matrix without running it

`playwright test --list` fails while `instanceInstall.spec.ts` is present:
list mode skips `globalSetup`, so `E2E_VERSION_MATRIX` is unset and the spec
throws at collection rather than fall back to a smaller matrix. Run
`globalSetup.ts` directly instead:

```bash
pnpm exec tsx e2e-tests/globalSetup.ts
# or, to inspect a specific seed:
E2E_VERSION_SEED=469278827 pnpm exec tsx e2e-tests/globalSetup.ts
```

This prints the banner above and exits.

### Timeouts

- **15 minutes** per test (`playwright.config.ts`'s `timeout`).
- **11 minutes** for `waitForInstallComplete`'s install wait, after its 90 s
  start wait, which leaves room for the modal, the assertions and cleanup, so
  a stuck install fails with its own message.
- **60 seconds** per action (`actionTimeout`), so a missing anchor fails in a
  minute.

### Why later installs in the same run are fast

Every matrix entry in a worker shares one app and one runtime path, and
`deleteInstanceViaUi` only removes the instance's own folder, never
`assets/`, `libraries/` or `managed_javas/`. The first install is cold (about
20 s and 830 MB); later ones take a few seconds, since assets are
content-addressed and largely shared between versions, libraries overlap
within an era, and Java runtimes are cached per major version. This is the
same cache a real user's launcher builds up.

### The suite never launches the game

Matrix tests stop at "installed and ready to play". The mock entitlement is
rejected by real Minecraft, so a launch would assert on a failure. A real
launch would need an entitled Microsoft account from CI secrets as a separate
harness mode. (`gameLaunch.spec.ts` checks process start and startup logs with
its own harness.)

### Diagnosing a failed install

The cause is usually in the core's log, not the DOM.
`fixtures/electronApp.ts`'s `attachCoreLogOnFailure` attaches the core's
session log from `<runtimePath>/__gdl_logs__` to the Playwright report when a
test fails; `instanceInstall.spec.ts` calls it from `test.afterEach`, since a
worker-scoped fixture never sees a test's result. Release builds (which the
`-e2e` variants are) write that log; a local debug build attaches nothing.

## Loader install suite

`loaderInstall.spec.ts` installs five loader and Minecraft combinations end to
end, against real loader builds from meta.gdl.gg.

| Loader   | Minecraft version                                           | Why it's in the matrix                                                                              |
| -------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Forge    | 1.20.1 (pinned)                                             | Runs install processors.                                                                            |
| Forge    | 1.12.2 (pinned)                                             | Pre-flattening Forge: its loader JSON declares zero processors, asserted as zero.                   |
| NeoForge | newest supported (resolved live off the app's own manifest) | Runs processors like modern Forge.                                                                  |
| Fabric   | 1.20.1 (pinned)                                             | No install processors; `PartialVersionInfoCache` is never populated, unlike 1.12.2's recorded zero. |
| Quilt    | 1.20.1 (pinned)                                             | Same as Fabric.                                                                                     |

Client jar and asset checks run for all five; the processor check only for
the entries that populate a `PartialVersionInfoCache` row.

### Loader versions come from the app's dropdown

The vanilla matrix uses Mojang's manifest while the app's Minecraft dropdown
uses meta.gdl.gg, so a version missing from the dropdown is a real finding.
Loader builds have no second source: meta.gdl.gg is the only one. So
`loaderInstall.spec.ts` captures the `mc.get<Loader>Versions` response the
dropdown's own click triggers (`fetchLoaderManifest`) and picks from it with
`pickSeededOption` and `deriveLoaderVersionSeed`.

### The processor-artifact check

Forge and NeoForge run install processors that write patched jars into
`libraries/` at paths derived from the loader JSON's `processors`/`data`.
Clearing the Minecraft cache deletes them, and a normal launch does not
regenerate them, so the failure shows up at launch as a missing dependency.
`loaderInstall.spec.ts` reads the cached loader JSON
(`PartialVersionInfoCache`), derives the required files with
`helpers/processorOutputs.ts` and checks each one with
`verifyLibrariesPresent`.

Each matrix entry declares `expectsProcessorArtifacts`: Forge 1.20.1 and
NeoForge expect more than zero, Forge 1.12.2 expects zero. A bare
`if (required.length > 0)` would let a derivation bug that returns nothing
pass unnoticed.

### The golden-file cross-check

`helpers/processorOutputs.ts` is a TypeScript port of `processor_outputs.rs`'s
`required_files`. To keep the two in step, the Rust test
`required_files_matches_committed_golden` and
`helpers/processorOutputsGolden.test.ts` both check against the same committed
files, `crates/carbon_app/fixtures/processor_outputs_golden/{input,output}.json`.
A change to `required_files` either fails the Rust test or regenerates the
golden and fails the TypeScript test until the port matches.

To regenerate the golden after an intended `required_files` change:

```bash
set -a && . ./.env && set +a
UPDATE_GOLDEN_PROCESSOR_OUTPUTS=1 cargo test -p carbon_app --features e2e required_files_matches_committed_golden
```

Review the diff to `output.json` before committing it.

This covers only `required_files`'s mapping over the one fixture, not
`libraries_path` resolution or how the `PartialVersionInfoCache` row is looked
up.

## Mod tests

`modInstall.spec.ts` installs a mod from each platform, `modLifecycle.spec.ts`
disables, enables, deletes and updates one, and `modResolution.spec.ts` checks
which build the app picks. All of them verify on disk.

### The warm `installedInstance` fixture

`fixtures/installedInstance.ts` is worker-scoped: it installs one Fabric
1.20.1 instance (`gdl-e2e-mods-fabric`) per worker, and every mod test in the
worker reuses it. Fabric installs fastest and every target mod supports it;
1.20.1 matches the loader matrix.

The fixture hands out `instanceName` and `modsDir`, resolved from the
instance's real shortpath (`resolveModsDir`). `mods/` does not exist yet when
the fixture hands it out: the app creates it on the first mod install, and the
fixture does not create it either, so a bug that stops `mods/` being created
still shows. `helpers/modVerify.ts` reports a missing `mods/` as a problem
rather than throwing.

### What mod verification checks

`helpers/modVerify.ts` is pure Node and checks, independent of the app:

- **Presence** (`verifyModInstalled`): the file exists under `modsDir`, enabled
  or disabled.
- **Size and sha1**, optional and exact, against whichever variant is found.
- **Enabled state** (`verifyModEnabled`): which variant is present.

A disabled mod is the same file renamed in place with `.disabled` appended to
its full name (`enable_mod`). Both variants present at once is reported as its
own problem; `enable_mod` refuses to rename onto an existing file, so it
should never happen.

### Install suite

`modInstall.spec.ts` installs one real mod from each platform:

- **Modrinth: Fabric API** (`P7dR8mSH`), maintained by FabricMC and needed by
  most Fabric mods, so it is unlikely to stop publishing 1.20.1 builds.
- **CurseForge: Sodium** (`394468`), a different mod on purpose, so neither
  test can pass on the other's leftover file.

Filenames, sizes and sha1s are never hardcoded: both tests read them from the
app's `instance.getInstanceMods` response after the install
(`openInstanceAddons`) and match by platform project id. These are the only
tests that download a mod file from the platforms' CDNs.

### Lifecycle suite

`modLifecycle.spec.ts` uses Fabric API on Modrinth for all four tests.
`enable_mod` and `delete_mod` do not branch on the platform, so one project is
enough.

The update test needs an installed file older than the newest, so it installs
a specific build from the addon page's **Versions** tab: each row passes a
`fileId`, which goes through `instance.installMod` instead of
`instance.installLatestMod` (`installAddonVersion`, `openAddonVersions`).
`pickOlderVersion` sorts by `datePublished` and picks the second-newest.

The Versions list is virtualized, so `installAddonVersion` first calls
`scrollVersionRowIntoView`, which scrolls the list's scroll parent a viewport
at a time, loading further pages, until the row mounts. It gives up after 40
steps or once the real bottom is reached, and says which happened.

`openAddonVersions` is Modrinth-only. CurseForge's `getModFiles` is paginated,
so a CurseForge update test needs its own version reader.

### The mod resolution suite (`modResolution.spec.ts`)

Four tests check which build the app fetches when installing without a chosen
version and when updating, against **Cloth Config API** (Modrinth `9s6osm5g`,
CurseForge `348521`): a `mod` project, so the loader filter applies, with no
dependencies at 1.20.1 and a 1.20.1 line that is stable-only on both loaders.

**Install path** (both platforms): the same project is installed into two
instances on the same Minecraft version but different loaders,
`installedInstance` (Fabric) and `forgeInstance` (Forge), and the two must
resolve to different builds. If the loader filter were dropped, both would
get the same newest build; the project publishes separate builds per loader.

**Update path** (Modrinth on Fabric only, since reaching an older build needs
the Versions tab): "updates to the newest compatible build and then reports no
further update" and "install-latest and update converge on the same build".

`fixtures/forgeInstance.ts` mirrors `installedInstance.ts` but installs Forge
on the same Minecraft version, so the two fixtures differ only in loader.

#### Three separate oracles

Each assertion answers one of three questions, each from its own source:

1. **Ordering** (which build is newest, or which build an update should move
   to): `helpers/resolutionCapture.ts`'s `scoped` list, the app's own
   version response already filtered to the instance's Minecraft version and
   loader. `newestInstallCandidate` and `newestUpdateCandidate` read only
   `scoped`.
2. **Compatibility** (is the installed build compatible with the instance):
   `unfiltered`. For Modrinth, a direct fetch of every version the project has
   published (`GET /v2/project/:id/version`), checked on both Minecraft version
   and loader. For CurseForge, a loader-unfiltered `getModFiles` request made
   through the addon page's "Override Filters" control; it is still scoped to
   the game version, so only the loader is checked there.
3. **Loader**: parsed from the downloaded jar's own manifest, never from a
   platform API.

A `scoped` entry is compatible by construction, so a compatibility check
against it can never fail. Compatibility assertions read `unfiltered` only,
ordering assertions `scoped` only; check `versions.scoped` and
`versions.unfiltered` in `modResolution.spec.ts` when changing it.

Install and update pick "latest" differently.
`install_latest_modrinth_mod`/`install_latest_curseforge_mod` take the newest
release, and a beta or alpha only when the project has nothing more stable
(`newestInstallCandidate`). `find_mod_update` sorts newest first and walks the
allowed channels (`AppConfiguration.mod_channels`) in order; with the default
`'stable:true,beta:true,alpha:true'` the stable pass runs first, and it never
goes below the installed file's channel (`newestUpdateCandidate`). Both prefer
the newest stable build, so for Cloth Config they must agree; if "install-latest
and update converge" fails, triage it as a product issue first.

`toCandidatesFromCurseforgeResponse` compares the response's
`pagination.totalCount` with the entries received and throws if they differ,
so a truncated page cannot pass as "newest". `install_latest_curseforge_mod`
asks for `page_size: 200`, so a project with more matching files is a real
limit of the app.

#### Known gaps

- Channel preferences are untested: nothing in the UI sets
  `AppConfiguration.mod_channels`, so only the default is exercised.
- On multi-loader instances `find_mod_update` filters CurseForge by the first
  modloader only (its API takes one) and Modrinth by the whole list. No test
  uses a multi-loader instance.
- The core's own requests to the platforms are invisible to the renderer. The
  request-scoping checks (`scopedRequestUrl`) only prove the frontend's rspc
  call carried the right filters; the jar-parsed loader check and the
  cross-instance comparison are what would catch a filter dropped in the core.

## Modpack tests

Nine spec files cover the modpack lifecycle end to end, all verifying on disk
against the pack's `.mrpack` index, `packinfo.json`, the install audit or a
twin instance.

| File                                | Tests | What it proves                                                                                                                                                                        | Wall-clock |
| ----------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `modpackInstall.spec.ts`            | 2     | A first install from each platform lays every declared file and override on disk and writes a correct `packinfo.json`.                                                                | ~1.2 min   |
| `modpackLifecycle.spec.ts`          | 1     | An upgrade _and_ a downgrade against a **dirtied** instance preserve user and game data while correctly replacing, deleting and creating pack files.                                  | ~1.5 min   |
| `modpackSaveGuard.spec.ts`          | 2     | `PlanReason::InSaveFolder` stops a version change _and_ a repair from touching a pack-tracked file under `saves/`.                                                                    | ~1.1 min   |
| `modpackLock.spec.ts`               | 4     | A fresh install starts locked; unlocking flips the flag and unblocks Addons; unpairing drops the association entirely.                                                                | ~4 min     |
| `modpackReinstall.spec.ts`          | 2     | Repair restores a _deleted_ pack file **and** repairs a _damaged_ one the same way, and is refused while the game is running.                                                         | ~1.6 min   |
| `modpackRepairPreview.spec.ts`      | 2     | The repair preview's counts and per-file verdicts match what a real repair then does, for a deleted/truncated/edited file and a disabled pack mod, both left disabled and re-enabled. | ~1.1 min   |
| `modpackCurseforgeVersion.spec.ts`  | 1     | A **CurseForge** version change lands the instance byte-identical to a fresh install of the same target file.                                                                         | ~1.2 min   |
| `modpackChangeVersionGuard.spec.ts` | 1     | A version change started mid-game is **refused, not deferred**: `change_modpack` has the same `LaunchState` guard as `repair_modpack`.                                                | ~1.1 min   |
| `modpackInterruptedStaging.spec.ts` | 2     | A download killed by a core crash resumes on the next launch; a lost packinfo promotion strands the new files as untouchable.                                                         | ~2.1 min   |

Four of these own their harness instead of using `authenticatedApp`:
`modpackLifecycle`, `modpackReinstall`'s second test and
`modpackChangeVersionGuard` leave a real JVM running and must be free to kill
it, and `modpackInterruptedStaging`'s first test kills the core itself. They
copy `gameLaunch.spec.ts`'s `startHarness`/`stopHarness` try/finally rather
than importing it.

### The fixture packs

**Modrinth `remarkably` (`MNW3LUwK`), Fabric 1.20.1**, three pinned version
ids:

| id         | name          | mods | mod bytes | overrides      |
| ---------- | ------------- | ---- | --------- | -------------- |
| `eGIPjEwN` | 1.15.11 (NEW) | 25   | 28.4 MiB  | 9 (8 config)   |
| `8QjqOzvP` | 1.15.9 (MID)  | 24   | 28.1 MiB  | 9 (8 config)   |
| `PVccZjDs` | 1.13 (OLD)    | 27   | 25.6 MiB  | 12 (11 config) |

MID → NEW is +4 / −5 / =20, a small bump; MID → OLD is +16 / −13 / =11, a
large jump.

It stays under 30 MiB per version and ships only Sodium and Iris (plain
OpenGL), so the real launch in `modpackLifecycle.spec.ts` works on CI; packs
with VulkanMod, Distant Horizons or OptiFine would break it. 1.20.1 + Fabric
matches `fixtures/installedInstance.ts`, so the Minecraft files are already
cached. Modrinth version ids never change, so the deltas stay fixed. If one
404s, re-pin all three and re-measure.

**CurseForge: `boosted-fps` (`520990`), file `4713831`**, only installed,
never upgraded. `openModpackPage` clicks the first search result, and
`"boosted fps"` alone ranks another pack first, so `MODPACK_CF_QUERY` uses the
pack's subtitle.

Before re-pinning, note two facts about `remarkably`. No mod changes bytes
between MID and NEW (the bump only adds and removes), so
`modpackLifecycle.spec.ts`'s `deleteReturning` case uses `/options.txt`, the
only spare pristine non-mod file (`/config/lithium.properties` is the
`editTarget`); a launch that rewrites `options.txt` makes the test fail by
name. And the pack ships `overrides/options.txt`, so "the game really ran" is
shown by a new file under `instance/logs/` instead.

### The three artifacts, and which helper reads each

Each has a pure-Node reader with its own unit tests:

- **`<root>/packinfo.json`**: which files the pack owns and their hashes at
  install time, written by `packinfo::scan_dir` from the staging tree and read
  by `process_modpack_staging` on the next version change.
  `helpers/packinfo.ts`'s `classifyPackinfo` computes the same
  pristine/modified/missing split that code computes, so a test can predict a
  version change's decisions. The file sits at the instance root, its keys are
  relative to `<root>/instance` with a leading slash, and a trailing
  `.disabled` is stripped from keys, so a disabled pack mod is tracked under
  its enabled name.
- **`<root>/.install_audit/audit.txt`**: every decision the pass made, per
  file (replaced, deleted, created, kept or refused, and why), so a test can
  prove why a file survived. Recreated on every pass. `helpers/installAudit.ts`
  parses it; `null` (no audit, the pass never ran) differs from an audit with
  every section empty.
- **`<root>/.setup/`**: present only while an install or version change runs;
  its absence is the assertion in `modpackReinstall.spec.ts`'s
  refused-while-running test.

`helpers/instanceTree.ts`'s `snapshotTree` maps every path in the instance
data folder to `{size, sha256}`, so "nothing else changed" is a set
difference. It neither follows nor records symlinks.

### The apply-staging decision table

`process_modpack_staging` decides in two independent passes:

1. a loop over `packinfo.files`, which can _skip_, _delete_ or _replace_ an
   already-known file, and
2. a walk over what landed in the staging folder, which moves a staged file
   into any path that is currently **empty**. It only visits staged entries,
   so a user's own untracked file is never reached.

On a fresh install only pass 2 runs: `process_modpack` writes its scan to
`tmp-packinfo.json` and renames it to `packinfo.json` after the staging apply,
so there is no packinfo yet. A sabotage of the staging walk therefore breaks
the install itself; gate it on `instance_root.join("packinfo.json").exists()`
to affect only later passes.

| On-disk state of a pack file               | Pass 1                  | Pass 2               | Net result               |
| ------------------------------------------ | ----------------------- | -------------------- | ------------------------ |
| Untouched, target version ships it         | replace                 | path occupied        | updated                  |
| Untouched, target version drops it         | delete                  | nothing staged       | removed                  |
| Untouched, under `/saves`                  | skip `in-save-folder`   | nothing staged       | **kept**                 |
| Edited by user                             | skip `modified-by-user` | path occupied        | **kept as edited**       |
| Truncated by user                          | skip `modified-by-user` | path occupied        | **corruption preserved** |
| Deleted by user, staged copy exists        | skip `deleted-by-user`  | path empty → created | **reinstated**           |
| Deleted by user, nothing staged            | skip `deleted-by-user`  | nothing staged       | stays deleted            |
| Not in packinfo at all (a user's own file) | never visited           | never staged         | untouched                |

What gets staged decides the last three rows. `prepare_modpack_from_mrpack`
skips downloading any `files[]` entry whose sha512 matches the old packinfo,
so an unchanged mod gets no staged copy and a deleted one cannot be recreated.
Overrides are always re-extracted. That is why `modpackReinstall.spec.ts`
takes its targets from the overrides: on a same-version reinstall every
declared mod matches and is skipped.

### The twin-instance oracle for CurseForge

The Modrinth tests compare against the version's `.mrpack` index. That does
not work for CurseForge: `packinfo.json` hashes the staging copy, so it cannot
catch wrong bytes staged in the first place, and CurseForge downloads need an
`x-api-key` that standalone mode lacks.

`modpackCurseforgeVersion.spec.ts` installs the target file fresh, snapshots
it and deletes it, then builds a second instance at the older file and
changes its version to the same target. The fresh install comes from the
install path, outside the version-change path under test, and the two must
match byte for byte.

The twin is removed before the subject is created: `next_folder` de-duplicates
an instance's shortpath but not its display name, and two rows with the same
name break `newestTileName`, `byInstanceName` and `readInstanceByName`.

### Why the interrupted apply is reconstructed, not raced

`modpackInterruptedStaging.spec.ts`'s first test kills the core during the
download, which takes seconds. The apply phase is too short to hit reliably,
and only `_STATUS_:` lines reach this suite's stdout capture, so there is
nothing to time against.

The second test reproduces the result instead. `process_modpack` promotes
`tmp-packinfo.json` to `packinfo.json` after the apply, so a crash during the
apply leaves the old packinfo describing files already at the new version.
The test completes a version change and then restores the packinfo saved
beforehand.

It runs on CurseForge because it needs files whose bytes differ between the
two versions; `remarkably` has none, while `boosted-fps` `4595849` →
`4713831` has six.

### Why `modpackSaveGuard` seeds state

`SkipReplaceReason::InSaveFolder` only applies to a path already in packinfo
that starts with `/saves`. No fixture pack ships `overrides/saves/**`, so the
test seeds that state, in its own file so `modpackLifecycle.spec.ts` stays
plain user behaviour.

`packinfo.json` is `{"_version":"1","files":{…}}` (`PackInfoWrapper` is
`#[serde(tag = "_version")]`), so the test edits `raw.files` in place; writing
a fresh `{files}` object would drop the tag and break the next read.

### A real launch marks pack configs as modified

Sodium and Iris rewrite their configs on first run, and the pack ships both as
overrides, so after a launch they classify as `modified by user` for the next
version change. That is correct (keep, don't replace), but a test that
launches the game must run `classifyPackinfo` after the launch and before any
change, and pick its edit target from the pristine list at run time.

### Search timeouts

`SEARCH_RESULTS_TIMEOUT` (`helpers/mods.ts`) and `MODPACK_SEARCH_TIMEOUT`
(`helpers/modpacks.ts`) are both 90 s. A cold Modrinth search takes about 30 s
and later hits for the same query are instant; measure before lowering
either. Modrinth also caches its own 5xx, so a fast repeat can be a cached
failure that no timeout fixes.

## Persistence tests

`persistence.spec.ts` checks that what the launcher writes survives a real
restart: the core exits and a fresh one reads the same runtime path back.

### `relaunchApp` waits for the core to exit

`fixtures/electronApp.ts`'s `relaunchApp` closes the app and launches a fresh
one on the same runtime path, but only after the old core process has
exited. `window-all-closed` kills the core without waiting for it, so
`app.close()` resolving only proves Electron is gone, and a new core started
while the old one holds the database could look like corruption.

`relaunchApp` reads the core's pid from `globalThis.__gdlCoreProcessId` and
polls `process.kill(pid, 0)`. Only `ESRCH` counts as gone; any other error,
`EPERM` included, counts as alive. The wait is bounded at 15 s, above the
core's own graceful shutdown, and throws naming the pid. SQLite's
`busy_timeout` absorbs a brief overlap but not a core that is still running.

### Both channels

Four things are written during setup and checked after one real relaunch,
through the app's UI or API and on disk:

1. **An instance** (name and Minecraft version): `instance.getInstanceDetails`;
   on disk, the `Instance` row and the instance's `instance.json`.
2. **An app setting** (`reducedMotion`, "Potato mode" in Settings > General):
   the switch's `checked` state; on disk, `AppConfiguration.reducedMotion`.
3. **An installed mod**, enabled: `instance.getInstanceMods`; on disk,
   `verifyModInstalled` and `verifyModEnabled` against the jar.
4. **A disabled mod**: the same, with `enabled: false`. The `.disabled` suffix
   is the fact itself and nothing can rebuild it.

The UI alone could pass on in-memory state never written; disk alone could
pass when the app never reads its data back. Both must match the value
captured before the restart.

### Mod state in the database is a cache

The launcher rebuilds an installed mod's state from the jar on every start: a
local scan (`cache_local`) restores the file facts, and a background lookup
(`cache_modplatform`) asks Modrinth for the platform association of any mod
missing it. Deleting `ModFileCache`, `ModrinthModCache` or `ModMetadata` rows
before a restart changes nothing visible. So check (3) covers that rebuild
surviving a restart, not any SQLite row.

Not covered: what an offline start shows for a mod's platform association,
since that lookup needs the network.

## Database recovery tests

`dbRecovery.spec.ts` plants a damaged or newer `gdl_conf.db` with
`helpers/dbSeed.ts`, launches the packaged app on it, and checks both that the
core emitted the expected `_STATUS_:<EVENT>` line (the `DbStatus` output in
`db_bootstrap.rs`) and that the main process showed the matching recovery
screen (`fatalError` or `backwardsMigrationError` in `preload/loading.ts`).

Each status the core can emit has a test: `DB_CORRUPT`, `BACKWARDS_MIGRATION`,
`DB_DIVERGED`, `DB_DOWNGRADE_FAILED`, `DB_DOWNGRADED` and
`DB_MIGRATION_FAILED`. A healthy unseeded launch is the negative control:
`getCoreModule().type` is `"success"` and none of those events appear.

Three tests press real buttons: Restart (a new main process for this harness
must appear), "Reset database" (the confirmation replaces the case and the
seeded file is gone, kept in the recovery folder), and "Restore the copy from
<date>" after the core has written a real backup before an update.

In the per-state tests "Restore the copy" is asserted absent. It shows only
when a refusal line (`BACKWARDS_MIGRATION`, `DB_DIVERGED` or
`DB_DOWNGRADE_FAILED`) names a backup the core can open, as
`|<absolute path>|<taken at, ms>` after the event: a dated per-channel
`gdl_conf.backup-<channel>.db` that this build opens without undo scripts
(`backup.rs`'s `newest_usable`). The pre-downgrade snapshot is never offered.
`seedDatabase` removes any backup and restore record
(`gdl_conf.restored.json`) left by an earlier run. With an offer,
`BACKWARDS_MIGRATION` shows the fatal screen with Restore instead of its own
screen; the desktop unit tests (`loading.test.ts`,
`databaseRestoreBackup.test.ts`) cover those cases.

`DB_DOWNGRADED` needs a breaking tail: an all-additive tail is overlaid with
only a log line and no `_STATUS_:` event. `Downgraded` is reported once a
breaking migration's stored `down_sql` runs and the schema matches this
build's reference byte for byte, so the seed replays `baseline.sql` and adds
one reversible breaking migration one version ahead.

Fatal database exits go through `logger::flush_and_exit`, which drops the log
writer's guard first so the line naming the failure reaches the attached core
log.

## Mocked accounts and live download dependencies

The standalone harness mocks account endpoints and keeps its own runtime
across restart checks. `persistence.spec.ts` still installs a Minecraft and
loader instance and installs Modrinth mods, so outages of the live game,
loader and mod services can fail it while the mocked account flow is fine.

The `dbRecovery.spec.ts` tests seed a database (or leave it fresh) and check
startup before login. They install nothing and never call `completeLogin`;
their launch options send the startup terms fetch and the updater check to the
local mock.

## Suite wall-clock

`playwright.config.ts` sets `workers: 1` always, so local and CI runs behave
the same.

A full standalone run on Linux takes about 17 minutes. `login.spec.ts`'s
"reached the real backend for the user profile" needs `TEST_BASE_API` and
`E2E_INTERNAL_AUTH_TOKEN` and runs only in proxy mode (CI's).

Isolated per-file times, each paying for its own Minecraft install:

| File                                | Tests | Isolated |
| ----------------------------------- | ----- | -------- |
| `modpackInstall.spec.ts`            | 2     | ~1.2 min |
| `modpackLifecycle.spec.ts`          | 1     | ~1.5 min |
| `modpackSaveGuard.spec.ts`          | 2     | ~1.1 min |
| `modpackLock.spec.ts`               | 4     | ~4 min   |
| `modpackReinstall.spec.ts`          | 2     | ~1.6 min |
| `modpackRepairPreview.spec.ts`      | 2     | ~1.1 min |
| `modpackCurseforgeVersion.spec.ts`  | 1     | ~1.2 min |
| `modpackChangeVersionGuard.spec.ts` | 1     | ~1.1 min |
| `modpackInterruptedStaging.spec.ts` | 2     | ~2.1 min |
| `persistence.spec.ts`               | 1     | ~66s     |
| `dbRecovery.spec.ts`                | 9     | ~46–48s  |
| `modResolution.spec.ts`             | 4     | ~9 min   |

They add up to more than a full run, which installs each fixture instance and
the shared Minecraft files once per worker. `modResolution.spec.ts` alone is
mostly its two loader installs.

- Unit stage (`pnpm test:unit`): turbo rebuilds `@gd/config`, `@gd/i18n` and
  `@gd/ui`, then runs the desktop, ui and website vitest projects and the
  node:test suites under `scripts/` and `apps/website/scripts/`, in about a
  minute. `pnpm test:all` also runs `pnpm test:account-contract` first.

`.github/workflows/all_os.yml` runs the suite on `ubuntu-22.04`,
`windows-2022` and `macos-14` in parallel, each with an 80-minute job timeout,
so a PR waits for one OS's run, not three. Each distinct search query pays
Modrinth's cold path once, and specs that launch the game add the most time.

`retries: 0` is set on purpose: the suite installs real content from live
platforms so a platform break shows up, and an occasional red run caused by a
platform outage, cleared by a re-run, comes with that.

## Troubleshooting

- **Login hangs on "Continue" with a red toast covering the button**: the
  packaged build's `app-update.yml` points its update check at
  `http://localhost:9000/`. Anything listening there (a local ClickHouse
  container, for example) answers with something `electron-updater` treats as
  an error, and the error toast can cover the welcome screen's continue
  button. Edit the build artifact (not source; it is regenerated by the next
  `pnpm build:*-e2e`) at
  `release/<platform>-unpacked/resources/app-update.yml` (or
  `.../GDLauncher.app/Contents/Resources/app-update.yml` on macOS) and point
  `url:` at an address that never answers, such as `http://192.0.2.1:9999/`,
  so the check times out instead.
- **`apps/desktop/package.json`'s `"version"` changes from `0.0.0`**:
  `electron-builder` sets it to the release version during
  `pnpm build:*-e2e`. Revert it before staging anything; it must never be
  committed.

## Known gaps

- A run killed between provisioning and teardown leaves an orphan row on
  api-test. The deletion sweep only claims rows deleted over seven days ago, so
  it will not collect them.
- Skin fetches still reach `textures.minecraft.net` and fail for the synthetic
  profile. Harmless; they only log.
- The browser-OAuth enrollment path is not covered; the suite uses device code.
- Mod update channel preferences and multi-loader update fetches are untested
  (see the mod resolution suite's known gaps).
- **Modpack export and import are uncovered**, including `.gdlpack`, GDL's own
  format, which has a real importer (`importer/gdlpack.rs`) and export path.
- **Server packs are uncovered.** `ServerPackDownloadButton` shows on
  CurseForge version rows and nothing clicks it.
- **The modpack update check looks unused.**
  `check_curseforge_modpack_updates` and `check_modrinth_modpack_updates` run
  per instance on refresh (spawned in the instance manager, errors discarded)
  and write `modpack_update_curseforge` / `modpack_update_modrinth`, which
  neither the API nor the frontend reads. That is two live platform requests
  per modpack instance whose result nothing uses; there is no UI to test.
- **Interrupting the apply phase is uncovered**; only its result is
  reconstructed (see above). Killing the core between `staging-packinfo.json`
  appearing and `modpack-complete` being written would need a test-only hook
  in product code.
- **Further addon topics are not started**: dependency resolution inside a
  modpack instance, disk/DB consistency for pack-owned mods, and metadata
  caching.
- **Symlinks under an instance are invisible to `snapshotTree`**, so a
  "nothing else changed" check would ignore one. No fixture pack ships a
  symlink.
