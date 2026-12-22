use std::fmt::Display;

macro_rules! keys {
    {$($group:ident { $($name:ident = $value:literal;)* })*} => {
        $(pub mod $group {
            pub const GROUP_PREFIX: &'static str = concat!(stringify!($group), ".");

            $(
                pub const $name: $crate::api::keys::Key = $crate::api::keys::Key {
                    local: $value,
                    full: concat!(stringify!($group), ".", $value),
                    span_key: concat!("api::", stringify!($group), ".", $value)
                };
            )*
        })*
    }
}

/// Api endpoint keys
#[derive(Copy, Clone)]
pub struct Key {
    /// local keypoath `mykey`
    pub local: &'static str,
    /// full keypath `mygroup.mykey`
    pub full: &'static str,
    /// span key `api::mygroup.mykey`
    pub span_key: &'static str,
}

impl Display for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.full)
    }
}

keys! {
    account {
        GET_ACTIVE_UUID                             = "getActiveUuid";
        SET_ACTIVE_UUID                             = "setActiveUuid";
        GET_ACCOUNTS                                = "getAccounts";
        DELETE_ACCOUNT                              = "deleteAccount";
        ENROLL_BEGIN                                = "enroll.begin";
        ENROLL_BEGIN_BROWSER                        = "enroll.beginBrowser";
        ENROLL_PROTOCOL_CALLBACK                    = "enroll.protocolCallback";
        ENROLL_CANCEL                               = "enroll.cancel";
        ENROLL_GET_STATUS                           = "enroll.getStatus";
        ENROLL_FINALIZE                             = "enroll.finalize";
        ENROLL_RESUME                               = "enroll.resume";
        REFRESH_ACCOUNT                             = "refreshAccount";
        GET_HEAD                                    = "getHead";

        PEEK_GDL_ACCOUNT                            = "peekGdlAccount";
        GET_GDL_ACCOUNT                             = "getGdlAccount";
        REGISTER_GDL_ACCOUNT                        = "registerGdlAccount";
        REQUEST_NEW_VERIFICATION_TOKEN              = "requestNewVerificationToken";
        REQUEST_EMAIL_CHANGE                        = "requestEmailChange";
        REMOVE_GDL_ACCOUNT                          = "removeGdlAccount";
        SAVE_GDL_ACCOUNT                            = "saveGdlAccount";
        REQUEST_GDL_ACCOUNT_DELETION                = "requestGdlAccountDeletion";
        CANCEL_GDL_ACCOUNT_DELETION                 = "cancelGdlAccountDeletion";
        CHANGE_GDL_ACCOUNT_DISPLAY_NAME             = "changeGdlAccountDisplayName";
        UPLOAD_PROFILE_ICON                         = "uploadProfileIcon";
        DELETE_PROFILE_ICON                         = "deleteProfileIcon";
        CHECK_USERNAME_AVAILABLE                    = "checkUsernameAvailable";
        CREATE_PROFILE                              = "createProfile";
        GET_DISPLAY_NAME_HISTORY                    = "getDisplayNameHistory";
        CONFIRM_SURVEY_INVITATION                   = "confirmSurveyInvitation";
        SURVEY_DEFINITION                           = "surveyDefinition";
        SUBMIT_SURVEY                               = "submitSurvey";
        CLAIM_SURVEY_INVITATION                     = "claimSurveyInvitation";
        CLEAR_DISPLAY_NAME_HISTORY                  = "clearDisplayNameHistory";
    }

    java {
        GET_AVAILABLE_JAVAS                         = "getAvailableJavas";
        GET_MANAGED_VENDORS                         = "getManagedVendors";
        GET_MANAGED_OS                              = "getManagedOS";
        GET_MANAGED_ARCH                            = "getManagedArch";
        GET_MANAGED_CATALOG                         = "getManagedCatalog";
        GET_MANAGED_JAVA_INSTALLS                   = "getManagedJavaInstalls";
        GET_MANAGED_JAVA_UPDATES                    = "getManagedJavaUpdates";
        GET_JAVA_ADVISORY_MATCHES                   = "getJavaAdvisoryMatches";
        GET_DISMISSED_JAVA_ADVISORIES               = "getDismissedJavaAdvisories";
        DISMISS_JAVA_ADVISORIES                     = "dismissJavaAdvisories";
        UPDATE_MANAGED_JAVA                         = "updateManagedJava";
        GET_MINECRAFT_JAVA_MAJORS                   = "getMinecraftJavaMajors";
        SETUP_MANAGED_JAVA                          = "setupManagedJava";
        GET_SETUP_MANAGED_JAVA_PROGRESS             = "getSetupManagedJavaProgress";
        GET_JAVA_PROFILES                           = "getJavaProfiles";
        UPDATE_JAVA_PROFILE                         = "updateJavaProfile";
        CREATE_JAVA_PROFILE                         = "createJavaProfile";
        DELETE_JAVA_PROFILE                         = "deleteJavaProfile";
        VALIDATE_CUSTOM_JAVA_PATH                   = "validateCustomJavaPath";
        CREATE_CUSTOM_JAVA_VERSION                  = "createCustomJavaVersion";
        DELETE_JAVA_VERSION                         = "deleteJavaVersion";
        SYSTEM_JAVA_PROFILE_ASSIGNMENTS             = "systemJavaProfileAssignments";
        GET_JAVA_OVERVIEW                           = "getJavaOverview";
        SET_MAJOR_DEFAULT                           = "setMajorDefault";
        UNPIN_MANAGED_JAVA                          = "unpinManagedJava";
        ADD_JAVA_FROM_FILE                          = "addJavaFromFile";
        REMOVE_UNUSED_JAVAS                         = "removeUnusedJavas";
        SWITCH_JAVA_TO_FIXED                        = "switchJavaToFixed";
    }

    mc {
        GET_MINECRAFT_VERSIONS                      = "getMinecraftVersions";
        GET_FORGE_VERSIONS                          = "getForgeVersions";
        GET_NEOFORGE_VERSIONS                       = "getNeoforgeVersions";
        GET_FABRIC_VERSIONS                         = "getFabricVersions";
        GET_QUILT_VERSIONS                          = "getQuiltVersions";
    }

    instance {
        DEFAULT_GROUP                               = "getDefaultGroup";
        GET_GROUPS                                  = "getGroups";
        GET_ALL_INSTANCES                           = "getAllInstances";
        CREATE_INSTANCE                             = "createInstance";
        CHANGE_MODPACK                              = "changeModpack";
        CANCEL_MODPACK_CHANGE_CHECK                 = "cancelModpackChangeCheck";
        REPAIR_MODPACK                              = "repairModpack";
        GET_REPAIR_PREVIEW                          = "getRepairPreview";
        GET_DATAPACK_WORLDS                        = "getDatapackWorlds";
        GET_WORLDS                                  = "getWorlds";
        GET_WORLD_COPY                              = "getWorldCopy";
        GET_WORLD_MAP                               = "getWorldMap";
        COPY_DATAPACK                             = "copyDatapack";
        GET_PENDING_SETUP                          = "getPendingSetup";
        CANCEL_PENDING_SETUP                       = "cancelPendingSetup";
        USE_PACK_VERSIONS                          = "usePackVersions";
        INSTALL_TURN                               = "getInstallTurn";
        GET_GAME_CRASHES                           = "getGameCrashes";
        GET_HOOK_RUNS                              = "getHookRuns";
        ACKNOWLEDGE_HOOK_RUN                       = "acknowledgeHookRun";
        TEST_HOOK                                  = "testHook";
        STOP_HOOK_TEST                             = "stopHookTest";
        ACKNOWLEDGE_GAME_CRASH                     = "acknowledgeGameCrash";
        LEAVE_QUEUE                                = "leaveQueue";
        KEPT_FILE_LOCATION                         = "keptFileLocation";
        GET_KEPT_PACK_FILES                        = "getKeptPackFiles";
        CHECK_PACK_ORIGIN                           = "checkPackOrigin";
        LOAD_ICON_URL                               = "loadIconUrl";
        DELETE_GROUP                                = "deleteGroup";
        DELETE_GROUP_WITH_INSTANCES                 = "deleteGroupWithInstances";
        RENAME_GROUP                                = "renameGroup";
        DELETE_INSTANCE                             = "deleteInstance";
        DELETE_INSTANCE_FAILED                      = "deleteInstanceFailed";
        MOVE_GROUP                                  = "moveGroup";
        MOVE_INSTANCE                               = "moveInstance";
        CREATE_FOLDER_FROM_INSTANCES                = "createFolderFromInstances";
        ARRANGE_LIBRARY                             = "arrangeLibrary";
        ARRANGE_GROUP                               = "arrangeGroup";
        DUPLICATE_INSTANCE                          = "duplicateInstance";
        UPDATE_INSTANCE                             = "updateInstance";
        SET_FAVORITE                                = "setFavorite";
        INSTANCE_DETAILS                            = "getInstanceDetails";
        GET_JAVA_MISMATCHES                         = "getJavaMismatches";
        INSTANCE_MODS                               = "getInstanceMods";
        PRIORITIZE_INSTANCE_CACHE                   = "prioritizeInstanceCache";
        PREPARE_INSTANCE                            = "prepareInstance";
        LAUNCH_INSTANCE                             = "launchInstance";
        FIX_JAVA_AND_LAUNCH                         = "fixJavaAndLaunch";
        FIX_JAVA_MISMATCH                           = "fixJavaMismatch";
        FIX_JAVA_MISMATCH_AND_LAUNCH                = "fixJavaMismatchAndLaunch";
        KILL_INSTANCE                               = "killInstance";
        GET_LOGS                                    = "getLogs";
        SEARCH_LOGS                                 = "searchLogs";
        DELETE_LOG                                  = "deleteLog";
        OPEN_LOG_IN_FOLDER                          = "openLogInFolder";
        OPEN_INSTANCE_FOLDER                        = "openInstanceFolder";
        OPEN_WORLD_FOLDER                           = "openWorldFolder";
        ENABLE_MOD                                  = "enableMod";
        DISABLE_MOD                                 = "disableMod";
        DELETE_MOD                                  = "deleteMod";
        DELETE_MODS                                 = "deleteMods";
        INSTALL_MOD                                 = "installMod";
        INSTALL_LATEST_MOD                          = "installLatestMod";
        INSTALL_WORLD_DATAPACK                      = "installWorldDatapack";
        DELETE_WORLD_DATAPACK                       = "deleteWorldDatapack";
        RENAME_WORLD                                = "renameWorld";
        DUPLICATE_WORLD                             = "duplicateWorld";
        CANCEL_WORLD_COPY                           = "cancelWorldCopy";
        UPDATE_WORLD_DATAPACK                       = "updateWorldDatapack";
        UPDATE_DATAPACK_EVERYWHERE                  = "updateDatapackEverywhere";
        CHECK_SHADER_REQUIREMENTS                   = "checkShaderRequirements";
        ENSURE_SHADER_LOADER                       = "ensureShaderLoader";
        VERIFY_SHADER_LOADER                       = "verifyShaderLoader";
        INSTALL_FABRIC_LOADER_DEFAULT               = "installFabricLoaderDefault";
        UPDATE_MOD                                  = "updateMod";
        FIND_MOD_UPDATE                             = "findModUpdate";
        GET_MOD_SOURCES                             = "getModSources";
        IMPORT_INSTANCE_SHARE_CODE                  = "importInstanceShareCode";
        VALIDATE_SHARE_CODE                         = "validateShareCode";
        GET_SHARE_PREVIEW                           = "getSharePreview";
        GET_SHARE_ENTRIES                           = "getShareEntries";
        GET_IMPORTABLE_ENTITIES                     = "getImportableEntities";
        GET_IMPORT_ENTITY_DEFAULT_PATH              = "getImportEntityDefaultPath";
        SET_IMPORT_SCAN_TARGET                      = "setImportScanTarget";
        CANCEL_IMPORT_SCAN                          = "cancelImportScan";
        GET_IMPORT_SCAN_STATUS                      = "getImportScanStatus";
        IMPORT_INSTANCE                             = "importInstance";
        EXPLORE                                     = "explore";
        EXPORT                                      = "export";
        WAIT_FOR_SHARE_INSTANCE                     = "waitForShareInstance";
        GET_USER_SHARES                             = "getUserShares";
        GET_USER_QUOTA                              = "getUserQuota";
        DELETE_SHARE                                = "deleteShare";
        UPDATE_SHARE                                = "updateShare";
        REPORT_SHARE                                = "reportShare";
        REGENERATE_SHARE_CODE                       = "regenerateShareCode";
        GET_MODPACK_INFO                            = "getModpackInfo";
    }

    vtask {
        GET_TASKS                                   = "getTasks";
        GET_TASK                                    = "getTask";
        GET_TASK_OUTCOME                            = "getTaskOutcome";
        DISMISS_TASK                                = "dismissTask";
        GET_TASK_WARNINGS                           = "getTaskWarnings";
        ACKNOWLEDGE_TASK_WARNINGS                   = "acknowledgeTaskWarnings";
    }

    settings {
        GET_SETTINGS                                = "getSettings";
        SET_SETTINGS                                = "setSettings";
        ALLOW_DELETE_FOR_GOOD                       = "allowDeleteForGood";
        GET_TERMS_OF_SERVICE_BODY                   = "getTermsOfServiceBody";
        GET_PRIVACY_STATEMENT_BODY                  = "getPrivacyStatementBody";
        // First launch
        IS_FIRST_LAUNCH                             = "isFirstLaunch";
        COMPLETE_FIRST_LAUNCH                       = "completeFirstLaunch";
        // Changelog
        SHOULD_SHOW_CHANGELOG                       = "shouldShowChangelog";
        MARK_CHANGELOG_SEEN                         = "markChangelogSeen";
        // Beta prompt
        SHOULD_SHOW_BETA_PROMPT                     = "shouldShowBetaPrompt";
        DISMISS_BETA_PROMPT_PERMANENTLY             = "dismissBetaPromptPermanently";
        REMIND_BETA_PROMPT_LATER                    = "remindBetaPromptLater";
        // Onboarding tips
        GET_SEEN_ONBOARDING_TIPS                    = "getSeenOnboardingTips";
        MARK_ONBOARDING_TIP_SEEN                    = "markOnboardingTipSeen";
        RESET_ONBOARDING_TIPS                       = "resetOnboardingTips";
        // Search sidebar
        GET_SURVEY_INVITATIONS                      = "getSurveyInvitations";
        SET_SURVEY_INVITATIONS                      = "setSurveyInvitations";
        GET_SEARCH_SIDEBAR_DOCKED                   = "getSearchSidebarDocked";
        SET_SEARCH_SIDEBAR_DOCKED                   = "setSearchSidebarDocked";
        // Memory warning dismissal
        GET_MEMORY_WARNING_DISMISSED                = "getMemoryWarningDismissed";
        SET_MEMORY_WARNING_DISMISSED                = "setMemoryWarningDismissed";
        // World deletion confirmation dismissal
        GET_WORLD_DELETION_WARNING_DISMISSED        = "getWorldDeletionWarningDismissed";
        SET_WORLD_DELETION_WARNING_DISMISSED        = "setWorldDeletionWarningDismissed";
        // Cache cleanup
        GET_DB_SIZE                                 = "getDbSize";
        GET_CACHE_SIZES                             = "getCacheSizes";
        CLEANUP_CACHES                              = "cleanupCaches";
        GET_CACHE_CLEANUP_BLOCKERS                  = "getCacheCleanupBlockers";
    }

    themes {
        LIST                                        = "list";
        GET_THEME                                   = "getTheme";
        INSTALL                                     = "install";
        REMOVE                                      = "remove";
        GET_SEASON                                  = "getSeason";
        CHECK_SEASON                                = "checkSeason";
        ACK_SEASON_NOTICE                           = "ackSeasonNotice";
        SEASON_SWITCH_BACK                          = "seasonSwitchBack";
        INSPECT                                     = "inspect";
        OPEN_FOLDER                                 = "openFolder";
        GET_PREFERENCES                             = "getPreferences";
        SET_PREFERENCES                             = "setPreferences";
    }

    metrics {
        SEND_EVENT                                  = "sendEvent";
        SEND_PAGEVIEW                               = "sendPageview";
    }

    systeminfo {
        GET_TOTAL_RAM                               = "getTotalRAM";
        GET_USED_RAM                                = "getUsedRAM";
        GET_AVAILABLE_RAM                           = "getAvailableRAM";
    }

    server {
        GET_DEFAULT_GROUP                           = "getDefaultGroup";
        GET_GROUPS                                  = "getGroups";
        GET_ALL_SERVERS                             = "getAllServers";
        CREATE_SERVER                               = "createServer";
        CREATE_SERVER_FROM_MODPACK                  = "createServerFromModpack";
        DELETE_SERVER                               = "deleteServer";
        REINSTALL_SERVER                            = "reinstallServer";
        ACCEPT_EULA                                 = "acceptEula";
        START_SERVER                                = "startServer";
        STOP_SERVER                                 = "stopServer";
        KILL_SERVER                                 = "killServer";
        GET_SERVER_STOP_PROGRESS                    = "getServerStopProgress";
        STOP_RECOVERED_SERVER                       = "stopRecoveredServer";
        CLEAR_SERVER_MARKER                         = "clearServerMarker";
        SEND_CONSOLE_COMMAND                        = "sendConsoleCommand";
        GET_SERVER_DETAILS                          = "getServerDetails";
        GET_SERVER_METRICS                          = "getServerMetrics";
        SET_FAVORITE                                = "setFavorite";
        UPDATE_SERVER                               = "updateServer";
        SET_SERVER_ICON                             = "setServerIcon";
        MOVE_SERVER                                 = "moveServer";
        MOVE_SERVER_GROUP                           = "moveServerGroup";
        CREATE_FOLDER_FROM_SERVERS                  = "createFolderFromServers";
        ARRANGE_SERVER_LIBRARY                      = "arrangeServerLibrary";
        RENAME_SERVER_GROUP                         = "renameServerGroup";
        DELETE_SERVER_GROUP                         = "deleteServerGroup";
        GET_SERVER_PROPERTIES                       = "getServerProperties";
        UPDATE_SERVER_PROPERTIES                    = "updateServerProperties";
        GET_WHITELIST                               = "getWhitelist";
        ADD_TO_WHITELIST                            = "addToWhitelist";
        REMOVE_FROM_WHITELIST                       = "removeFromWhitelist";
        SET_WHITELIST_ENABLED                       = "setWhitelistEnabled";
        GET_OPS                                     = "getOps";
        ADD_OP                                      = "addOp";
        REMOVE_OP                                   = "removeOp";
        GET_BANNED_PLAYERS                          = "getBannedPlayers";
        BAN_PLAYER                                  = "banPlayer";
        UNBAN_PLAYER                                = "unbanPlayer";
        GET_BANNED_IPS                              = "getBannedIps";
        BAN_IP                                      = "banIp";
        UNBAN_IP                                    = "unbanIp";
        GET_LEGACY_DATAPACKS = "getLegacyDatapacks";
        RECOVER_LEGACY_DATAPACK = "recoverLegacyDatapack";
        GET_SERVER_ADDONS                           = "getServerAddons";
        ENABLE_SERVER_ADDON                         = "enableServerAddon";
        DELETE_SERVER_ADDON                         = "deleteServerAddon";
        DELETE_SERVER_ADDONS                        = "deleteServerAddons";
        INSTALL_SERVER_MOD                          = "installServerMod";
        INSTALL_LATEST_SERVER_MOD                   = "installLatestServerMod";
        OPEN_SERVER_FOLDER                          = "openServerFolder";
        PRIORITIZE_SERVER_CACHE                     = "prioritizeServerCache";
        GET_RESTORED_SERVERS                        = "getRestoredServers";
        ACKNOWLEDGE_RESTORED_SERVERS                = "acknowledgeRestoredServers";
    }

    modplatforms {
        CURSEFORGE_SEARCH                           = "curseforge.search";
        CURSEFORGE_GET_MOD                          = "curseforge.getMod";
        CURSEFORGE_GET_MODS                         = "curseforge.getMods";
        CURSEFORGE_GET_MOD_DESCRIPTION              = "curseforge.getModDescription";
        CURSEFORGE_GET_MOD_FILE                     = "curseforge.getModFile";
        CURSEFORGE_GET_MOD_FILES                    = "curseforge.getModFiles";
        CURSEFORGE_GET_FILES                        = "curseforge.getFiles";
        CURSEFORGE_GET_MOD_FILE_CHANGELOG           = "curseforge.getModFileChangelog";
        MODRINTH_SEARCH                             = "modrinth.search";
        MODRINTH_GET_PROJECT                        = "modrinth.getProject";
        MODRINTH_GET_PROJECTS                       = "modrinth.getProjects";
        MODRINTH_GET_PROJECT_VERSIONS               = "modrinth.getProjectVersions";
        MODRINTH_GET_VERSION                        = "modrinth.getVersion";
        MODRINTH_GET_VERSIONS                       = "modrinth.getVersions";
        MODRINTH_GET_PROJECT_TEAM                   = "modrinth.getProjectTeam";
        MODRINTH_GET_TEAM                           = "modrinth.getTeam";

        UNIFIED_SEARCH                              = "unifiedSearch";
        UNIFIED_GET_PROJECT                         = "unifiedGetProject";
        UNIFIED_GET_PROJECTS_BY_IDS                 = "unifiedGetProjectsByIds";
        UNIFIED_GET_PROJECT_VERSIONS                = "unifiedGetProjectVersions";
        UNIFIED_SEARCH_PROJECT_TYPE                 = "unifiedSearchProjectType";
        GET_UNIFIED_CATEGORIES                      = "getUnifiedCategories";
        GET_UNIFIED_MODLOADERS                      = "getUnifiedModloaders";
    }
}
