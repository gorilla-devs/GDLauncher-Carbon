import {
  Button,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
  Input,
  Skeleton,
  Switch,
  toast
} from "@gd/ui"
import { wideLogoUrl } from "@/utils/logos"
import { Trans, useTransContext } from "@gd/i18n"
import { rspc } from "@/utils/rspcClient"
import useSettingsGeneralData from "./settings.general.data"
import { Show, createEffect } from "solid-js"
import { createStore } from "solid-js/store"
import {
  FELauncherActionOnGameLaunch,
  FEReleaseChannel,
  FESettings
} from "@gd/core_module/bindings"
import Row from "./components/Row"
import RightHandSide from "./components/RightHandSide"
import PageTitle from "./components/PageTitle"
import Title from "./components/Title"
import RowsContainer from "./components/RowsContainer"
import { useModal } from "@/managers/ModalsManager"
import {
  chooseReleaseChannel,
  manualCheckForUpdates,
  isCheckingForUpdates
} from "@/utils/updater"
import { formatBytes } from "@/utils/formatBytes"
import { createRestart } from "@/utils/restartApp"
import { confirmShutdownStops } from "@/utils/shutdownQuestion"
import { createResolutionDraft } from "./resolutionDraft"

const General = () => {
  const routeData = useSettingsGeneralData()
  const [t] = useTransContext()
  const modalsContext = useModal()
  const { restarting, restart } = createRestart(
    // A restart stops local servers and cancels installs, so it asks first.
    async () => {
      if (await confirmShutdownStops("restart")) await window.relaunch()
    },
    (error) => {
      console.error("Restart failed", error)
      toast.error(t("settings:_trn_restart_failed"))
    }
  )

  const [settings, setSettings] = createStore<FESettings>(
    // @ts-ignore
    routeData?.data?.data || {}
  )

  const settingsMutation = rspc.createMutation(() => ({
    mutationKey: ["settings.setSettings"]
  }))
  const { queryClient } = rspc.useContext()
  const resolution = createResolutionDraft({
    read: () => routeData.data.data?.gameResolution,
    save: (value) =>
      settingsMutation.mutateAsync({ gameResolution: { Set: value } }),
    refresh: async (owns) => {
      await queryClient.cancelQueries({
        queryKey: ["settings.getSettings"],
        exact: true
      })
      if (!owns()) return undefined
      const result = await routeData.data.refetch({ cancelRefetch: true })
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the query's own error unchanged
      if (!result.isSuccess || !result.data) throw result.error
      return result.data.gameResolution
    }
  })

  // Per-scope cache sizes — gdlauncher (db + temp + logs) and minecraft
  // (assets + libraries + natives). Walks dirs once on the backend; the
  // CacheCleanup modal shares this query so the walk runs once per visit.
  const cacheSizes = rspc.createQuery(() => ({
    queryKey: ["settings.getCacheSizes"]
  }))

  const worldDeletionWarningDismissed = rspc.createQuery(() => ({
    queryKey: ["settings.getWorldDeletionWarningDismissed"]
  }))

  const worldDeletionWarningMutation = rspc.createMutation(() => ({
    mutationKey: ["settings.setWorldDeletionWarningDismissed"]
  }))

  createEffect(() => {
    if (routeData.data.data) setSettings(routeData.data.data)
  })

  const templateGameResolution = () => {
    return [
      "Standard:854x480",
      "Standard:1046x588",
      "Standard:1208x679",
      "Standard:1479x831"
    ]
  }

  const getResolutionLabel = (key: string) => {
    switch (key) {
      case "default":
        return "Default"
      case "Standard:854x480":
        return "854 x 480 (100%)"
      case "Standard:1046x588":
        return "1046 x 588 (150%)"
      case "Standard:1208x679":
        return "1208 x 679 (200%)"
      case "Standard:1479x831":
        return "1479 x 831 (300%)"
      case "custom":
        return "Custom"
      default:
        return key
    }
  }

  const gameResolutionDropdownKey = () => {
    const value = resolution.draft()
    if (!value) return "default"

    if (value.type === "Standard") {
      const gameResolution = value.value.join("x")
      return `Standard:${gameResolution}`
    }

    return "custom"
  }

  return (
    <>
      <PageTitle>
        <Trans key="settings:_trn_general" />
      </PageTitle>
      <RowsContainer>
        <Row>
          <Title
            description={<Trans key="settings:_trn_release_channel_text" />}
          >
            <Trans key="settings:_trn_release_channel_title" />
          </Title>
          <RightHandSide>
            <Select
              value={settings.releaseChannel}
              onChange={(value) => {
                if (value) {
                  const channel = value as FEReleaseChannel
                  void chooseReleaseChannel(channel, () =>
                    settingsMutation.mutate({
                      releaseChannel: {
                        Set: channel
                      }
                    })
                  )
                }
              }}
              options={["stable", "beta", "alpha"]}
              itemComponent={(props) => (
                <SelectItem item={props.item}>
                  {props.item.rawValue === "stable" &&
                    t("settings:_trn_release_channel_stable")}
                  {props.item.rawValue === "beta" &&
                    t("settings:_trn_release_channel_beta")}
                  {props.item.rawValue === "alpha" &&
                    t("settings:_trn_release_channel_alpha")}
                </SelectItem>
              )}
            >
              <SelectTrigger>
                <SelectValue<string>>
                  {(state) => {
                    const val = state.selectedOption()
                    return val === "stable"
                      ? t("settings:_trn_release_channel_stable")
                      : val === "beta"
                        ? t("settings:_trn_release_channel_beta")
                        : val === "alpha"
                          ? t("settings:_trn_release_channel_alpha")
                          : ""
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent />
            </Select>
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={
              <Trans key="settings:_trn_concurrent_downloads_text" />
            }
          >
            <Trans key="settings:_trn_concurrent_downloads_title" />
          </Title>
          <RightHandSide>
            <Select
              value={(settings.concurrentDownloads || 1).toString()}
              onChange={(value) => {
                if (value) {
                  settingsMutation.mutate({
                    concurrentDownloads: {
                      Set: parseInt(value, 10)
                    }
                  })
                }
              }}
              options={Array.from({ length: 20 }, (_, i) => (i + 1).toString())}
              itemComponent={(props) => (
                <SelectItem item={props.item}>{props.item.rawValue}</SelectItem>
              )}
            >
              <SelectTrigger>
                <SelectValue<string>>
                  {(state) => state.selectedOption()}
                </SelectValue>
              </SelectTrigger>
              <SelectContent />
            </Select>
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={<Trans key="settings:_trn_game_resolution_text" />}
          >
            <Trans key="settings:_trn_game_resolution_title" />
          </Title>
          <RightHandSide>
            <div class="flex flex-col items-end gap-4">
              <Select
                value={gameResolutionDropdownKey()}
                placeholder={t("settings:_trn_resolution_presets")}
                onChange={(key) => {
                  if (!key) return

                  let value: {
                    type: "Standard" | "Custom"
                    value: [number, number]
                  } | null = null

                  if (key === "custom") {
                    value = {
                      type: "Custom",
                      value: [854, 480]
                    }
                  } else if (key === "default") {
                    value = null
                  } else {
                    const [width, height] = key
                      .toString()
                      .split(":")[1]
                      .split("x")
                    value = {
                      type: "Standard",
                      value: [parseInt(width, 10), parseInt(height, 10)]
                    }
                  }

                  resolution.publish(value)
                }}
                options={["default", ...templateGameResolution(), "custom"]}
                itemComponent={(props) => (
                  <SelectItem item={props.item}>
                    {getResolutionLabel(props.item.rawValue)}
                  </SelectItem>
                )}
              >
                <SelectTrigger>
                  <SelectValue<string>>
                    {(state) =>
                      getResolutionLabel(state.selectedOption() || "")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent />
              </Select>
              <Show when={resolution.draft()?.type === "Custom"}>
                <div class="flex flex-col gap-4">
                  <div class="flex items-center justify-end gap-4">
                    <div>
                      <Trans key="settings:_trn_width" />
                    </div>
                    <Input
                      class="w-24"
                      type="number"
                      value={resolution.draft()?.value[0]}
                      onChange={(e) => {
                        resolution.coordinate(0, e.currentTarget.value)
                      }}
                    />
                  </div>
                  <div class="flex items-center justify-end gap-4">
                    <div>
                      <Trans key="settings:_trn_height" />
                    </div>
                    <Input
                      class="w-24"
                      type="number"
                      value={resolution.draft()?.value[1]}
                      onChange={(e) => {
                        resolution.coordinate(1, e.currentTarget.value)
                      }}
                    />
                  </div>
                </div>
              </Show>
              <Show when={resolution.error()}>
                <Button disabled={resolution.busy()} onClick={resolution.retry}>
                  <Trans key="general:_trn_retry" />
                </Button>
              </Show>
            </div>
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={<Trans key="settings:_trn_discord_integration_text" />}
          >
            <Trans key="settings:_trn_discord_integration_title" />
          </Title>
          <RightHandSide>
            <Switch
              checked={settings.discordIntegration}
              onChange={(e) => {
                settingsMutation.mutate({
                  discordIntegration: {
                    Set: e.currentTarget.checked
                  }
                })
              }}
            />
          </RightHandSide>
        </Row>
        <Row id="launcher_action_on_game_launch">
          <Title
            description={
              <Trans key="settings:_trn_launcher_action_on_game_launch_text" />
            }
          >
            <Trans key="settings:_trn_launcher_action_on_game_launch_title" />
          </Title>
          <RightHandSide>
            <Select
              value={settings.launcherActionOnGameLaunch}
              onChange={(value) => {
                if (!value) return

                const action = value as FELauncherActionOnGameLaunch

                settingsMutation.mutate({
                  launcherActionOnGameLaunch: {
                    Set: action
                  }
                })
              }}
              options={[
                "none",
                "minimizeWindow",
                "closeWindow",
                "hideWindow",
                "quitApp"
              ]}
              itemComponent={(props) => (
                <SelectItem item={props.item}>
                  <span
                    data-testid="settings-launch-action-option"
                    data-action={props.item.rawValue}
                  >
                    {props.item.rawValue === "none" &&
                      t("settings:_trn_launcher_action_on_game_launch_none")}
                    {props.item.rawValue === "minimizeWindow" &&
                      t(
                        "settings:_trn_launcher_action_on_game_launch_minimize_window"
                      )}
                    {props.item.rawValue === "closeWindow" &&
                      t(
                        "settings:_trn_launcher_action_on_game_launch_close_window"
                      )}
                    {props.item.rawValue === "hideWindow" &&
                      t(
                        "settings:_trn_launcher_action_on_game_launch_hide_window"
                      )}
                    {props.item.rawValue === "quitApp" &&
                      t(
                        "settings:_trn_launcher_action_on_game_launch_quit_app"
                      )}
                  </span>
                </SelectItem>
              )}
            >
              <SelectTrigger data-testid="settings-launch-action-select">
                <SelectValue<string>>
                  {(state) => {
                    const val = state.selectedOption()
                    return val === "none"
                      ? t("settings:_trn_launcher_action_on_game_launch_none")
                      : val === "minimizeWindow"
                        ? t(
                            "settings:_trn_launcher_action_on_game_launch_minimize_window"
                          )
                        : val === "closeWindow"
                          ? t(
                              "settings:_trn_launcher_action_on_game_launch_close_window"
                            )
                          : val === "hideWindow"
                            ? t(
                                "settings:_trn_launcher_action_on_game_launch_hide_window"
                              )
                            : val === "quitApp"
                              ? t(
                                  "settings:_trn_launcher_action_on_game_launch_quit_app"
                                )
                              : ""
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent />
            </Select>
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={
              <Trans key="settings:_trn_show_window_close_warning_text" />
            }
          >
            <Trans key="settings:_trn_show_window_close_warning_title" />
          </Title>
          <RightHandSide>
            <Switch
              checked={settings.showAppCloseWarning}
              onChange={(e) => {
                settingsMutation.mutate({
                  showAppCloseWarning: {
                    Set: e.currentTarget.checked
                  }
                })
              }}
            />
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={
              <Trans key="settings:_trn_deletion_through_recycle_bin_text" />
            }
          >
            <Trans key="settings:_trn_deletion_through_recycle_bin_title" />
          </Title>
          <RightHandSide>
            <Switch
              checked={settings.deletionThroughRecycleBin}
              onChange={(e) => {
                settingsMutation.mutate({
                  deletionThroughRecycleBin: {
                    Set: e.currentTarget.checked
                  }
                })
              }}
            />
          </RightHandSide>
        </Row>
        <Row>
          <Title
            description={
              <Trans key="settings:_trn_show_world_deletion_warning_text" />
            }
          >
            <Trans key="settings:_trn_show_world_deletion_warning_title" />
          </Title>
          <RightHandSide>
            {/* The anchor lives on this wrapping div rather than as a prop on
                Switch: Switch spreads all its props onto the native
                `<input type="checkbox">` it renders, but that input is
                zero-size (`w-0 h-0`) — the visible, clickable surface is the
                enclosing `<label>`. Same pattern as the mod-row toggle
                (pages/Library/shared/addons/components/columns/enabledColumn.tsx). */}
            <div data-testid="settings-world-deletion-warning">
              <Switch
                checked={!worldDeletionWarningDismissed.data}
                onChange={(e) => {
                  worldDeletionWarningMutation.mutate(!e.currentTarget.checked)
                }}
              />
            </div>
          </RightHandSide>
        </Row>
        <Row>
          <Title description={<Trans key="settings:_trn_potato_mode_text" />}>
            <Trans key="settings:_trn_potato_mode_title" />
          </Title>
          <RightHandSide>
            {/* The anchor lives on this wrapping div rather than as a prop on
                Switch: Switch spreads all its props onto the native
                `<input type="checkbox">` it renders, but that input is
                zero-size (`w-0 h-0`) — the visible, clickable surface is the
                enclosing `<label>`. Same pattern as the mod-row toggle
                (pages/Library/shared/addons/components/columns/enabledColumn.tsx). */}
            <div data-testid="settings-reduced-motion-toggle">
              <Switch
                checked={settings.reducedMotion}
                onChange={(e) => {
                  settingsMutation.mutate({
                    reducedMotion: {
                      Set: e.currentTarget.checked
                    }
                  })
                }}
              />
            </div>
          </RightHandSide>
        </Row>
        <Row>
          <Title>
            <Trans key="settings:_trn_rerun_onboarding" />
          </Title>
          <RightHandSide>
            <Button
              size="small"
              onClick={() => {
                modalsContext?.openModal({ name: "onBoarding" })
              }}
            >
              <div class="i-hugeicons:refresh text-lg" />
              <Trans key="settings:_trn_rerun_onboarding" />
            </Button>
          </RightHandSide>
        </Row>
        <Row>
          <Title description={<Trans key="settings:_trn_cache_storage_text" />}>
            <Trans key="settings:_trn_cache_storage_title" />
          </Title>
          <RightHandSide>
            <div class="flex flex-col items-center gap-2">
              <Button
                data-testid="settings-cache-cleanup-open"
                type="secondary"
                size="small"
                rounded={false}
                class="min-w-44"
                onClick={() => {
                  modalsContext?.openModal({ name: "cacheCleanup" })
                }}
              >
                <div class="i-hugeicons:delete-02 h-4 w-4" />
                <Trans key="settings:_trn_cache_storage_clean_up" />
              </Button>
              <Show
                when={cacheSizes.data !== undefined}
                fallback={<Skeleton class="h-3 w-16" />}
              >
                <div class="text-lightSlate-400 text-xs tabular-nums">
                  {formatBytes(
                    cacheSizes.data!.gdlauncher + cacheSizes.data!.minecraft
                  )}
                </div>
              </Show>
            </div>
          </RightHandSide>
        </Row>
        <Row
          hooks="settings.about"
          class="bg-darkSlate-900 rounded-xl px-6 py-4"
        >
          <img
            src={wideLogoUrl}
            class="h-14 cursor-pointer transition-opacity duration-200 ease-spring hover:opacity-80"
            onClick={() => {
              modalsContext?.openModal({
                name: "changelogs"
              })
            }}
          />
          <RightHandSide>
            <div>
              <div class="flex flex-col items-center justify-end gap-4 2xl:flex-row">
                <Button
                  type="secondary"
                  disabled={isCheckingForUpdates()}
                  onClick={() => {
                    manualCheckForUpdates(settings.releaseChannel)
                  }}
                >
                  <div class="flex items-center gap-2">
                    <div class="i-hugeicons:installing-updates-01 h-5 w-5" />
                    <div>
                      <Trans key="settings:_trn_check_for_updates" />
                    </div>
                  </div>
                </Button>
                <Button
                  type="secondary"
                  // A restart that does not finish asks first; it only fails
                  // if even stopping it at once did not work.
                  disabled={restarting()}
                  onClick={restart}
                >
                  <div class="flex items-center gap-2">
                    <div class="i-hugeicons:arrow-reload-horizontal h-5 w-5" />
                    <div>
                      <Trans key="settings:_trn_restart_app" />
                    </div>
                  </div>
                </Button>
                {/* <Button type="secondary">
                  <div class="flex items-center gap-2">
                    <div class="i-hugeicons:delete-02 h-5 w-5" />
                    <div>
                      <Trans key="settings:_trn_reset_all_data" />
                    </div>
                  </div>
                </Button> */}
              </div>
              <div class="text-darkSlate-300 text-4 mt-4">
                {"v"} {__APP_VERSION__}
              </div>
            </div>
          </RightHandSide>
        </Row>
      </RowsContainer>
    </>
  )
}

export default General
