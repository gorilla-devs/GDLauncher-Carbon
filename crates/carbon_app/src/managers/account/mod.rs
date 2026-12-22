use crate::api::keys::settings::GET_SETTINGS;
use crate::api::{CoreModuleStatus, update_core_module_status};
use crate::domain::account::*;
use crate::{
    api::keys::account::*,
    managers::account::{api::GetProfileError, enroll::InvalidateCtx},
};
use anyhow::{Context, ensure};
use anyhow::{anyhow, bail};
use async_trait::async_trait;
use axum::extract;
use carbon_repos::db_error::DbError;
use carbon_repos::dbtypes::DbDateTime;
use carbon_repos::repos::account as account_repo;
use chrono::{DateTime, FixedOffset, Utc};
use gdl_account::{
    CancelGDLAccountDeletionError, ChangeDisplayNameError, DisplayNameHistoryEntry,
    GDLAccountStatus, GDLAccountTask, GDLUser, GetAccountError, GetPresignedUploadUrlResponse,
    InstanceShareError, PaginatedShares, QuotaInfo, RegisterAccountBody,
    RequestGDLAccountDeletionError, RequestNewEmailChangeError, RequestNewVerificationTokenError,
    ShareInfo, ShareMetadata, SharePreview, WaitForShareInstanceResponse,
};
use jwt::{Header, Token};
use reqwest::Client;
use reqwest_middleware::ClientBuilder;
use reqwest_retry::{RetryTransientMiddleware, policies::ExponentialBackoff};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::{
    collections::{BTreeMap, HashMap},
    mem,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use thiserror::Error;
use tokio::fs::File;
use tokio::select;
use tokio::sync::watch::Sender;
use tokio::sync::{Mutex, RwLock};
use tracing::{debug, error, info, trace, warn};

pub use self::enroll::{EnrollmentError, EnrollmentStatus, FailureCategory};
use self::{enroll::EnrollmentTask, skin::SkinManager};

use super::{AppInner, AppRef, ManagerRef};

pub mod api;
pub mod endpoints;
mod enroll;
mod finalize;
mod identity;
mod publication;
mod resume;
mod schedule;
pub use finalize::FinalizeEnrollmentOutcome;
pub use resume::ProfileVerificationOutcome;
pub mod gdl_account;
mod oauth_server;
pub mod protocol_handler;
pub mod skin;

/// Initial backoff duration for GDL token exchange retries.
const GDL_TOKEN_INITIAL_BACKOFF: Duration = Duration::from_secs(30);
/// Maximum backoff duration for GDL token exchange retries.
const GDL_TOKEN_MAX_BACKOFF: Duration = Duration::from_secs(300);
/// How long before a JWT's `exp` to stop treating it as usable. Covers the
/// request's own flight time plus modest client clock skew.
const TOKEN_EXPIRY_SKEW: Duration = Duration::from_secs(60);
/// How long to wait on a refresh started elsewhere before giving up. Generous:
/// a full refresh is several sequential network round-trips (MS, Xbox, MC).
const REFRESH_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
const REFRESH_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// How long Play waits for the active account's sign-in to be renewed before
/// it asks whether to start the game without one.
const LAUNCH_RENEWAL_WAIT: Duration = Duration::from_secs(10);
/// A sign-in with less than this left is renewed before a game starts on it:
/// the game keeps the sign-in it was started with.
const LAUNCH_RENEWAL_MARGIN: chrono::Duration = chrono::Duration::minutes(5);

pub(crate) struct AccountManager {
    publication: publication::Publication,
    identity: identity::Identity,
    active_enrollment: RwLock<Option<EnrollmentTask>>,
    /// Account refreshing will be disabled until this time has passed
    refreshloop_sleep: Mutex<Option<Instant>>,
    skin_manager: SkinManager,

    gdl_account_task: GDLAccountTask,
    /// Protocol handler for gdlauncher:// OAuth callbacks
    protocol_handler: protocol_handler::ProtocolHandler,
    /// Per-account backoff state for GDL token exchange retries.
    /// Key: account UUID, Value: (next_retry_at, current_backoff_duration)
    gdl_token_exchange_backoff: Mutex<HashMap<String, (Instant, Duration)>>,
}

impl AccountManager {
    pub fn new(client: reqwest_middleware::ClientWithMiddleware, gdl_base_api: String) -> Self {
        Self {
            publication: publication::Publication::default(),
            identity: identity::Identity::default(),
            active_enrollment: RwLock::new(None),
            refreshloop_sleep: Mutex::new(None),
            skin_manager: SkinManager {},

            gdl_account_task: GDLAccountTask::new(client, gdl_base_api),
            protocol_handler: protocol_handler::ProtocolHandler::new(),
            gdl_token_exchange_backoff: Mutex::new(HashMap::new()),
        }
    }
}

impl<'s> ManagerRef<'s, AccountManager> {
    pub async fn get_active_uuid(self) -> anyhow::Result<Option<String>> {
        Ok(self
            .app
            .settings_manager()
            .get_settings()
            .await?
            .active_account_uuid)
    }

    pub async fn set_active_uuid(self, uuid: Option<String>) -> anyhow::Result<()> {
        use carbon_repos::repos::app_configuration::AppConfigurationPatch;

        if let Some(uuid) = uuid.clone() {
            let account_entry = account_repo::get_account(&self.app.db, &uuid).await?;

            // Setting the active account to one not in the DB does not make sense.
            ensure!(
                account_entry.is_some(),
                SetActiveUuidError::AccountDoesNotExist(uuid)
            );
        }

        info!("Set active account to {uuid:?}");

        self.app
            .settings_manager()
            .set(AppConfigurationPatch {
                active_account_uuid: Some(uuid),
                ..Default::default()
            })
            .await?;

        self.app.invalidate(GET_ACTIVE_UUID, None);
        Ok(())
    }

    /// Exchange a Microsoft id_token for a GDL JWT and store it in the database.
    ///
    /// This should be called after enrollment or refresh completes.
    /// If the exchange fails (e.g., network error), it logs a warning but doesn't fail.
    /// The GDL token can be exchanged again later.
    pub async fn exchange_gdl_token(self, uuid: &str) -> anyhow::Result<String> {
        self.exchange_gdl_token_owned(uuid, None).await
    }

    async fn exchange_gdl_token_owned(
        self,
        uuid: &str,
        expected: Option<&publication::Ticket>,
    ) -> anyhow::Result<String> {
        let (ticket, id_token) = {
            let mut state = self.publication.gate.lock().await;
            if expected.is_some_and(|ticket| !state.owns(ticket)) {
                bail!("Account was replaced during token exchange");
            }
            let account = account_repo::get_account(&self.app.db, uuid)
                .await?
                .ok_or_else(|| anyhow!("Account not found"))?;
            let id = account
                .id_token
                .ok_or_else(|| anyhow!("No Microsoft ID token for GDL exchange"))?;
            (state.capture(uuid), id)
        };
        let response = self
            .gdl_account_task
            .exchange_token(&id_token)
            .await
            .context("GDL token exchange failed")?;
        ensure!(
            self.publication
                .publish_gdl_token(
                    &self.app.db,
                    &ticket,
                    &id_token,
                    &response.access_token,
                    |args| self.app.invalidate(GET_ACCOUNTS, args)
                )
                .await?,
            "Account credentials changed during token exchange"
        );
        let state = self.publication.gate.lock().await;
        if state.owns(&ticket) {
            self.gdl_token_exchange_backoff.lock().await.remove(uuid);
        }
        Ok(response.access_token)
    }

    /// Ensure we have a *usable* GDL auth token for the given account.
    ///
    /// The backend mints GDL tokens with the same `exp` as the Microsoft
    /// id_token they were exchanged from (~1h), so a stored token goes stale
    /// long before anything else about the account does. Presence is therefore
    /// not evidence of validity — every path here re-checks `exp`.
    ///
    /// Fast path: the stored token is still within its lifetime.
    /// Slow path: refresh the Microsoft tokens if the id_token is itself dead
    /// (the exchange endpoint would only answer 401 otherwise), then exchange.
    ///
    /// `force` skips the fast path, for when the backend has rejected a token
    /// that still looked locally valid.
    async fn ensure_gdl_auth_token(
        self,
        account: &account_repo::AccountRow,
        force: bool,
    ) -> anyhow::Result<String> {
        let uuid = &account.uuid;

        // Fast path — stored token still within its lifetime
        if !force {
            if let Some(token) = &account.gdl_token {
                if !is_jwt_expired(token) {
                    return Ok(token.clone());
                }
                debug!("Stored GDL token for {uuid} has expired, re-exchanging");
            }
        }

        // Check backoff
        {
            let backoff_map = self.manager.gdl_token_exchange_backoff.lock().await;
            if let Some((next_retry_at, _)) = backoff_map.get(uuid.as_str()) {
                let now = Instant::now();
                if now < *next_retry_at {
                    let remaining = next_retry_at.duration_since(now);
                    bail!(
                        "GDL token exchange rate-limited for account {uuid}, next retry in {}s",
                        remaining.as_secs()
                    );
                }
            }
        }

        // An expired id_token can only ever yield a 401 from the exchange
        // endpoint. Refreshing the Microsoft account re-mints the id_token and,
        // through the enrollment task, stores a freshly exchanged GDL token.
        let id_token_usable = account
            .id_token
            .as_deref()
            .is_some_and(|token| !is_jwt_expired(token));

        if !id_token_usable {
            debug!("MS id_token for {uuid} is missing or expired, refreshing Microsoft account");

            self.refresh_ms_tokens(uuid)
                .await
                .with_context(|| format!("cannot mint a GDL token for account {uuid}"))?;

            // The refresh stores a token exchanged from the new id_token; take
            // it rather than burning a second exchange on the same id_token.
            if let Some(token) = self
                .get_account_entries()
                .await?
                .into_iter()
                .find(|entry| &entry.uuid == uuid)
                .and_then(|entry| entry.gdl_token)
                .filter(|token| !is_jwt_expired(token))
            {
                self.manager
                    .gdl_token_exchange_backoff
                    .lock()
                    .await
                    .remove(uuid.as_str());

                return Ok(token);
            }
        }

        let ticket = self.publication.gate.lock().await.capture(uuid);
        // Attempt exchange
        match self.exchange_gdl_token(uuid).await {
            Ok(token) => {
                let state = self.publication.gate.lock().await;
                ensure!(state.owns(&ticket), "Account changed during token recovery");
                // Clear backoff on success
                self.manager
                    .gdl_token_exchange_backoff
                    .lock()
                    .await
                    .remove(uuid.as_str());
                Ok(token)
            }
            Err(e) => {
                let state = self.publication.gate.lock().await;
                if !state.owns(&ticket) {
                    return Err(e);
                }
                // Set/increase backoff
                let mut backoff_map = self.manager.gdl_token_exchange_backoff.lock().await;
                let new_backoff = match backoff_map.get(uuid.as_str()) {
                    Some((_, current)) => (*current * 2).min(GDL_TOKEN_MAX_BACKOFF),
                    None => GDL_TOKEN_INITIAL_BACKOFF,
                };
                backoff_map.insert(uuid.clone(), (Instant::now() + new_backoff, new_backoff));
                warn!(
                    "GDL token exchange failed for account {uuid}, backing off for {}s: {e}",
                    new_backoff.as_secs()
                );
                Err(e)
            }
        }
    }

    /// The GDL account email for `uuid`, or `None` if it can't be resolved.
    /// Best-effort: this only feeds ad personalization, so a failure here must
    /// never fail the caller.
    async fn gdl_account_email(self, uuid: &str) -> Option<String> {
        let account = self
            .get_account_entries()
            .await
            .ok()?
            .into_iter()
            .find(|account| account.uuid == uuid)?;

        match self.fetch_gdl_user(&account).await {
            Ok(user) => user.map(|user| user.email),
            Err(e) => {
                warn!("Could not resolve GDL account email for {uuid}: {e}");
                None
            }
        }
    }

    /// Fetch the GDL profile for an account, re-minting the token once if the
    /// backend rejects it.
    ///
    /// The local `exp` check in [`Self::ensure_gdl_auth_token`] cannot see
    /// server-side invalidation (a rotated signing key, a revoked token), so a
    /// 401 here is treated as "this token is dead" rather than surfaced to the
    /// user — otherwise the stored token wedges every future call and only
    /// deleting the database clears it.
    async fn fetch_gdl_user(
        self,
        account: &account_repo::AccountRow,
    ) -> anyhow::Result<Option<GDLUser>> {
        let token = self.ensure_gdl_auth_token(account, false).await?;

        match self.gdl_account_task.get_account(token).await {
            Err(GetAccountError::Unauthorized) => {
                warn!(
                    "Server rejected the GDL token for {}, re-exchanging and retrying",
                    account.uuid
                );

                // Re-read first: the call above may have refreshed the account,
                // and deciding off the stale snapshot would repeat that work.
                let account = account_repo::get_account(&self.app.db, &account.uuid)
                    .await?
                    .ok_or_else(|| anyhow!("Account not found: {}", account.uuid))?;

                let token = self.ensure_gdl_auth_token(&account, true).await?;

                Ok(self.gdl_account_task.get_account(token).await?)
            }
            other => Ok(other?),
        }
    }

    /// Drive a Microsoft token refresh to completion so the account ends up
    /// with a fresh `id_token` (and the `gdl_token` exchanged from it).
    ///
    /// The periodic refresh loop only fires within 12h of the *access* token
    /// expiring, which says nothing about the ~1h id_token, so GDL callers that
    /// need a live token have to ask for one directly.
    async fn refresh_ms_tokens(self, uuid: &str) -> anyhow::Result<()> {
        match self.refresh_account(uuid.to_string()).await {
            Ok(handler) => {
                handler.await??;
                Ok(())
            }
            Err(e) => {
                // Someone else is already refreshing this account; wait for
                // their result instead of racing a second enrollment.
                if let Some(RefreshAccountError::AlreadyRefreshing) = e.downcast_ref() {
                    return self.wait_for_refresh(uuid).await;
                }

                Err(e)
            }
        }
    }

    /// Wait for an in-flight refresh of `uuid` to drop out of the refresh map.
    async fn wait_for_refresh(self, uuid: &str) -> anyhow::Result<()> {
        let deadline = Instant::now() + REFRESH_WAIT_TIMEOUT;

        loop {
            if !self
                .publication
                .gate
                .lock()
                .await
                .refreshing
                .contains_key(uuid)
            {
                return Ok(());
            }

            if Instant::now() >= deadline {
                bail!("timed out waiting for an in-flight refresh of account {uuid}");
            }

            tokio::time::sleep(REFRESH_WAIT_POLL_INTERVAL).await;
        }
    }

    /// Re-exchange GDL tokens for all Microsoft accounts on startup.
    /// This ensures tokens are always valid even if the backend target changed
    /// (e.g. switching between prod and dev where JWT signing keys differ).
    ///
    /// Accounts whose stored id_token has expired are skipped: the exchange
    /// endpoint would reject it, and the refresh loop re-mints both tokens
    /// anyway. GDL callers recover on demand via `ensure_gdl_auth_token`.
    pub async fn refresh_all_gdl_tokens(self) -> anyhow::Result<()> {
        let accounts = self.get_account_entries().await?;

        let is_eligible = |account: &account_repo::AccountRow| {
            account
                .id_token
                .as_deref()
                .is_some_and(|token| !is_jwt_expired(token))
        };

        let eligible = accounts.iter().filter(|a| is_eligible(a)).count();
        debug!(
            "[startup-timing] refresh_all_gdl_tokens: {} eligible account(s) of {} total",
            eligible,
            accounts.len()
        );

        for account in accounts {
            if is_eligible(&account) {
                let t = std::time::Instant::now();
                info!("Refreshing GDL token for account {}", account.uuid);
                let result = self.exchange_gdl_token(&account.uuid).await;
                let elapsed = t.elapsed().as_secs_f64();
                match result {
                    Ok(_) => debug!(
                        "[startup-timing] exchange_gdl_token({}) ok in {:.2}s",
                        account.uuid, elapsed
                    ),
                    Err(e) => warn!(
                        "[startup-timing] exchange_gdl_token({}) failed in {:.2}s: {}",
                        account.uuid, elapsed, e
                    ),
                }
            }
        }

        Ok(())
    }

    /// Get the active account's details.
    ///
    /// Not exposed to the frontend on purpose. Will NOT be invalidated.
    pub async fn get_active_account(&self) -> anyhow::Result<Option<FullAccount>> {
        let Some(uuid) = self.get_active_uuid().await? else {
            return Ok(None);
        };

        let account = account_repo::get_account(&self.app.db, &uuid)
            .await?
            .ok_or_else(|| anyhow!("currenly active account could not be read from database"))?;

        Ok(Some(account.try_into()?))
    }

    /// The active account for starting a game, with whether its sign-in can
    /// be used. A sign-in that has run out, or is about to, is renewed first,
    /// since the background renewal can lag after sleep or a failed attempt.
    ///
    /// Joins a renewal already running and waits [`LAUNCH_RENEWAL_WAIT`] at
    /// most. An account with nothing to renew with is answered at once.
    pub async fn get_active_account_for_launch(
        self,
    ) -> anyhow::Result<Option<(FullAccount, LaunchSignIn)>> {
        self.active_account_for_launch_within(LAUNCH_RENEWAL_WAIT)
            .await
    }

    async fn active_account_for_launch_within(
        self,
        wait: Duration,
    ) -> anyhow::Result<Option<(FullAccount, LaunchSignIn)>> {
        let Some(account) = self.get_active_account().await? else {
            return Ok(None);
        };
        if !launch_renewal_due(&account.type_, Utc::now()) {
            return Ok(Some((account, LaunchSignIn::Usable)));
        }

        let uuid = account.uuid.clone();
        match tokio::time::timeout(wait, self.refresh_ms_tokens(&uuid)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => debug!("Could not renew the sign-in of {uuid} before a launch: {e:#}"),
            Err(_) => warn!(
                "The sign-in of {uuid} was not renewed within {}s of Play",
                wait.as_secs()
            ),
        }

        // Whatever the renewal did is in the saved account by now.
        let Some(account) = self.get_active_account().await? else {
            return Ok(None);
        };
        let sign_in = match AccountWithStatus::from(account.clone()).status {
            AccountStatus::Ok { .. } => LaunchSignIn::Usable,
            _ => LaunchSignIn::RanOut,
        };
        Ok(Some((account, sign_in)))
    }

    async fn get_account_entries(self) -> anyhow::Result<Vec<account_repo::AccountRow>> {
        Ok(account_repo::get_accounts_by_last_used(&self.app.db).await?)
    }

    pub async fn get_account_list(self) -> anyhow::Result<Vec<AccountWithStatus>> {
        let accounts = self.get_account_entries().await?;

        Ok(accounts
            .into_iter()
            .map(|account| {
                let account = FullAccount::try_from(account).unwrap();
                let account = AccountWithStatus::from(account);

                account
            })
            .collect())
    }

    async fn get_account(self, uuid: String) -> anyhow::Result<Option<AccountWithStatus>> {
        let account = account_repo::get_account(&self.app.db, &uuid).await?;

        let Some(account) = account else {
            return Ok(None);
        };
        let account = FullAccount::try_from(account)?;
        let account = AccountWithStatus::from(account);

        Ok(Some(account))
    }

    pub async fn get_account_status(self, uuid: String) -> anyhow::Result<Option<AccountStatus>> {
        let Some(mut account) = self.get_account(uuid).await? else {
            return Ok(None);
        };

        if let AccountType::Microsoft { .. } = &account.account.type_ {
            let refreshing = self
                .publication
                .gate
                .lock()
                .await
                .refreshing
                .contains_key(&account.account.uuid);

            if refreshing {
                account.status = AccountStatus::Refreshing;
            }
        }

        Ok(Some(account.status))
    }

    pub async fn wait_for_account_verification(self, uuid: String) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        info!("Waiting for account validation");

        self.gdl_account_task
            .wait_for_account_validation(auth_token)
            .await
    }

    pub async fn peek_gdl_account(self, uuid: String) -> anyhow::Result<Option<GDLUser>> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            ))?;

        self.fetch_gdl_user(&account).await
    }

    pub async fn request_gdl_account_deletion(
        self,
        uuid: String,
    ) -> Result<(), RequestGDLAccountDeletionError> {
        let account = self
            .get_account_entries()
            .await
            .map_err(|e| RequestGDLAccountDeletionError::RequestFailed(e))?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(RequestGDLAccountDeletionError::RequestFailed(
                anyhow::anyhow!(
                    "attempted to request a gdl account deletion for an account that does not exist"
                ),
            ))?;

        let auth_token = self
            .ensure_gdl_auth_token(&account, false)
            .await
            .map_err(RequestGDLAccountDeletionError::RequestFailed)?;

        let deletion = self.gdl_account_task.request_deletion(auth_token).await;

        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        deletion?;

        Ok(())
    }

    pub async fn cancel_gdl_account_deletion(
        self,
        uuid: String,
    ) -> Result<(), CancelGDLAccountDeletionError> {
        let account = self
            .get_account_entries()
            .await
            .map_err(CancelGDLAccountDeletionError::RequestFailed)?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(CancelGDLAccountDeletionError::RequestFailed(
                anyhow::anyhow!(
                    "attempted to cancel a gdl account deletion for an account that does not exist"
                ),
            ))?;

        let auth_token = self
            .ensure_gdl_auth_token(&account, false)
            .await
            .map_err(CancelGDLAccountDeletionError::RequestFailed)?;

        let result = self.gdl_account_task.cancel_deletion(auth_token).await;

        // Invalidate regardless of outcome: success = row cleared,
        // `NoScheduledDeletion` = our local copy is stale, server error
        // = a refetch can't hurt.
        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        result?;

        Ok(())
    }

    pub async fn register_gdl_account(
        self,
        uuid: String,
        body: RegisterAccountBody,
    ) -> anyhow::Result<GDLUser> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        let user = self
            .gdl_account_task
            .register_account(body, auth_token)
            .await
            .with_context(|| format!("failed to register account: {uuid}"))?;

        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        Ok(user)
    }

    pub async fn save_gdl_account(&self, uuid: Option<String>) -> anyhow::Result<()> {
        use carbon_repos::repos::app_configuration::AppConfigurationPatch;
        let selection = {
            let mut state = self.identity.state.lock().await;
            self.app
                .settings_manager()
                .set(AppConfigurationPatch {
                    gdl_account_uuid: Some(uuid.clone()),
                    ..Default::default()
                })
                .await?;
            state.select(uuid)
        };
        self.app.invalidate(GET_GDL_ACCOUNT, None);
        self.app.invalidate(GET_SETTINGS, None);
        self.publish_gdl_identity(selection).await;
        Ok(())
    }

    async fn publish_gdl_identity(&self, selection: identity::Selection) {
        self.identity
            .resolve_and_publish(
                selection,
                |selected| async move {
                    match selected.as_deref().filter(|id| !id.is_empty()) {
                        Some(uuid) => self.gdl_account_email(uuid).await,
                        None => None,
                    }
                },
                identity::stdout,
            )
            .await;
    }

    pub async fn publish_initial_gdl_identity(&self) -> anyhow::Result<()> {
        let selection = {
            let mut state = self.identity.state.lock().await;
            if state.initialized {
                return Ok(());
            }
            let uuid = self
                .app
                .settings_manager()
                .get_settings()
                .await?
                .gdl_account_uuid;
            state.select(uuid);
            state.selection.clone()
        };
        self.publish_gdl_identity(selection).await;
        Ok(())
    }

    // Optional background work should never start a sign-in or token refresh.
    async fn survey_token(self) -> anyhow::Result<Option<String>> {
        if !crate::api::settings::survey_invitations_enabled(&self.app.db).await? {
            return Ok(None);
        }
        let settings = self.app.settings_manager().get_settings().await?;
        let Some(uuid) = settings.gdl_account_uuid.filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        let token = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .and_then(|account| account.gdl_token)
            .filter(|token| !is_jwt_expired(token));
        Ok(token)
    }

    pub async fn confirm_survey_invitation(self, reservation: &str) -> anyhow::Result<()> {
        if let Some(token) = self.survey_token().await? {
            self.gdl_account_task
                .confirm_survey_invitation(&token, reservation)
                .await?;
        }
        Ok(())
    }

    pub async fn survey_definition(self, key: &str) -> anyhow::Result<Option<String>> {
        self.gdl_account_task.survey_definition(key).await
    }

    pub async fn submit_survey(
        self,
        submission: gdl_account::SurveySubmission,
    ) -> anyhow::Result<u16> {
        self.gdl_account_task.submit_survey(submission).await
    }

    pub async fn claim_survey_invitation(
        self,
    ) -> anyhow::Result<Option<gdl_account::SurveyInvitation>> {
        match self.survey_token().await? {
            Some(token) => self.gdl_account_task.claim_survey_invitation(&token).await,
            None => Ok(None),
        }
    }

    pub async fn get_gdl_account(self) -> anyhow::Result<GDLAccountStatus> {
        let saved_gdl_account_uuid = self
            .app
            .settings_manager()
            .get_settings()
            .await?
            .gdl_account_uuid;

        let Some(saved_gdl_account_uuid) = saved_gdl_account_uuid else {
            return Ok(GDLAccountStatus::Unset);
        };

        if saved_gdl_account_uuid.is_empty() {
            return Ok(GDLAccountStatus::Skipped);
        }

        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == saved_gdl_account_uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get a gdl account that does not exist"
            ))?;

        let Some(user) = self.fetch_gdl_user(&account).await? else {
            return Ok(GDLAccountStatus::Invalid);
        };

        Ok(GDLAccountStatus::Valid(user))
    }

    /// Get presigned download URL for a share (no auth required)
    pub async fn get_presigned_download_url(self, share_code: String) -> anyhow::Result<String> {
        self.gdl_account_task
            .get_presigned_download_url(share_code)
            .await
            .map_err(Into::into)
    }

    pub async fn get_presigned_upload_url(
        self,
        uuid: String,
        content_length: u64,
        sha256_checksum: String,
        title: Option<String>,
        expiration_days: Option<i32>,
        max_downloads: Option<i32>,
        metadata: ShareMetadata,
    ) -> anyhow::Result<GetPresignedUploadUrlResponse> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get a presigned url for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .get_presigned_upload_url(
                auth_token,
                content_length,
                sha256_checksum,
                title,
                expiration_days,
                max_downloads,
                metadata,
            )
            .await
            .map_err(Into::into)
    }

    pub async fn upload_share_instance(
        self,
        uuid: String,
        presigned_url: String,
        file: File,
        file_size: u64,
        sha256_checksum: String,
        progress_tx: tokio::sync::mpsc::Sender<i32>,
        cancel_token: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to upload a share instance for an account that does not exist"
            ))?;

        let _auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .upload_share_instance(
                presigned_url,
                file,
                file_size,
                sha256_checksum,
                progress_tx,
                cancel_token,
            )
            .await
    }

    pub async fn wait_for_share_instance(
        self,
        uuid: String,
        file_key: String,
    ) -> anyhow::Result<WaitForShareInstanceResponse> {
        // The endpoint is a long poll. A window expiry (UPLOAD_TIMEOUT or a
        // bare 408) is not a failure, so re-poll until the overall deadline.
        // The token is re-resolved each cycle in case it expires mid-wait.
        const WAIT_DEADLINE: Duration = Duration::from_secs(10 * 60);
        let deadline = Instant::now() + WAIT_DEADLINE;

        loop {
            let account = self
                .get_account_entries()
                .await?
                .into_iter()
                .find(|account| account.uuid == uuid)
                .ok_or(anyhow::anyhow!(
                    "attempted to wait for a share instance for an account that does not exist"
                ))?;

            let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

            match self
                .gdl_account_task
                .wait_for_share_instance(file_key.clone(), auth_token)
                .await
            {
                Ok(response) => return Ok(response),
                Err(InstanceShareError::UploadTimeout) if Instant::now() < deadline => {
                    info!("share wait poll window expired for file_key={file_key}, re-polling");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(err) => return Err(err.into()),
            }
        }
    }

    /// Get paginated list of user's shares
    pub async fn get_user_shares(
        self,
        uuid: String,
        limit: Option<i64>,
        offset: Option<i64>,
    ) -> anyhow::Result<PaginatedShares> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get shares for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .get_user_shares(auth_token, limit, offset)
            .await
            .map_err(Into::into)
    }

    /// Delete a share by its code
    pub async fn delete_share(self, uuid: String, share_code: String) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to delete a share for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .delete_share(auth_token, share_code)
            .await
            .map_err(Into::into)
    }

    /// Update a share's metadata (title and/or max_downloads)
    pub async fn update_share(
        self,
        uuid: String,
        share_code: String,
        title: Option<String>,
        max_downloads: Option<Option<i32>>,
    ) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to update a share for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .update_share(
                auth_token,
                share_code,
                gdl_account::UpdateShareBody {
                    title,
                    max_downloads,
                },
            )
            .await
            .map_err(Into::into)
    }

    /// Report a share. Forwards to enderium's
    /// `POST /v1/instance-share/share/{code}/report`.
    pub async fn report_share(
        self,
        uuid: String,
        share_code: String,
        report_type: String,
        reason: Option<String>,
    ) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to report a share for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .report_share(
                auth_token,
                share_code,
                gdl_account::ReportShareBody {
                    report_type,
                    reason,
                },
            )
            .await
            .map_err(Into::into)
    }

    /// Regenerate a share code (invalidates the old code)
    pub async fn regenerate_share_code(
        self,
        uuid: String,
        share_code: String,
    ) -> anyhow::Result<gdl_account::RegenerateShareCodeResponse> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to regenerate a share code for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .regenerate_share_code(auth_token, share_code)
            .await
            .map_err(Into::into)
    }

    /// Get user's quota information for instance sharing
    pub async fn get_quota(self, uuid: String) -> anyhow::Result<QuotaInfo> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get quota for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .get_quota(auth_token)
            .await
            .map_err(Into::into)
    }

    /// Validate if a share code exists and is not expired (no auth required)
    pub async fn validate_share_code(self, share_code: String) -> anyhow::Result<bool> {
        self.gdl_account_task
            .validate_share_code(share_code)
            .await
            .map_err(Into::into)
    }

    /// Get share preview info (no auth required)
    pub async fn get_share_preview(self, share_code: String) -> anyhow::Result<SharePreview> {
        self.gdl_account_task
            .get_share_preview(share_code)
            .await
            .map_err(Into::into)
    }

    /// Upload a background image for a share
    pub async fn upload_share_background(
        self,
        uuid: String,
        share_code: String,
        image_data: Vec<u8>,
    ) -> anyhow::Result<String> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to upload background for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .upload_share_background(auth_token, share_code, image_data)
            .await
            .map_err(Into::into)
    }

    pub async fn request_new_verification_token(
        self,
        uuid: String,
    ) -> Result<(), RequestNewVerificationTokenError> {
        let account = self
            .get_account_entries()
            .await
            .map_err(|e| RequestNewVerificationTokenError::RequestFailed(e))?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(RequestNewVerificationTokenError::RequestFailed(
                anyhow::anyhow!("attempted to get an account that does not exist"),
            ))?;

        let auth_token = self
            .ensure_gdl_auth_token(&account, false)
            .await
            .map_err(RequestNewVerificationTokenError::RequestFailed)?;

        let request = self
            .gdl_account_task
            .request_new_verification_token(auth_token)
            .await;

        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        request?;

        Ok(())
    }

    pub async fn request_email_change(
        self,
        uuid: String,
        email: String,
    ) -> Result<(), RequestNewEmailChangeError> {
        let account = self
            .get_account_entries()
            .await
            .map_err(|e| RequestNewEmailChangeError::RequestFailed(e))?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(RequestNewEmailChangeError::RequestFailed(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            )))?;

        let auth_token = self
            .ensure_gdl_auth_token(&account, false)
            .await
            .map_err(RequestNewEmailChangeError::RequestFailed)?;

        let request = self
            .gdl_account_task
            .request_email_change(auth_token, email)
            .await;

        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        request?;

        Ok(())
    }

    pub async fn remove_gdl_account(self) -> anyhow::Result<()> {
        use carbon_repos::repos::app_configuration::AppConfigurationPatch;
        let mut state = self.identity.state.lock().await;
        self.app
            .settings_manager()
            .set(AppConfigurationPatch {
                gdl_account_uuid: Some(None),
                gdl_account_status: Some(None),
                ..Default::default()
            })
            .await?;
        let selection = state.select(None);
        identity::stdout(identity::Event {
            selection,
            email: None,
        });
        self.app.invalidate(GET_GDL_ACCOUNT, None);
        self.app.invalidate(GET_SETTINGS, None);
        Ok(())
    }

    pub async fn change_display_name(
        self,
        uuid: String,
        display_name: String,
    ) -> Result<(), ChangeDisplayNameError> {
        let account = self
            .get_account_entries()
            .await
            .map_err(|e| ChangeDisplayNameError::RequestFailed(e))?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(ChangeDisplayNameError::RequestFailed(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            )))?;

        let auth_token = self
            .ensure_gdl_auth_token(&account, false)
            .await
            .map_err(ChangeDisplayNameError::RequestFailed)?;

        self.gdl_account_task
            .change_display_name(auth_token, display_name)
            .await?;

        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        Ok(())
    }

    pub async fn get_display_name_history(
        self,
        friend_code: String,
    ) -> anyhow::Result<Vec<DisplayNameHistoryEntry>> {
        self.gdl_account_task
            .get_display_name_history(friend_code)
            .await
    }

    pub async fn clear_display_name_history(self, uuid: String) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        self.gdl_account_task
            .clear_display_name_history(auth_token)
            .await?;

        Ok(())
    }

    pub async fn upload_profile_icon(self, uuid: String, icon_path: String) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to get an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        let request = self
            .gdl_account_task
            .upload_profile_icon(auth_token, icon_path)
            .await;

        // Invalidate caches so UI refreshes with new avatar
        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        request?;

        Ok(())
    }

    pub async fn delete_profile_icon(self, uuid: String) -> anyhow::Result<()> {
        let account = self
            .get_account_entries()
            .await?
            .into_iter()
            .find(|account| account.uuid == uuid)
            .ok_or(anyhow::anyhow!(
                "attempted to delete profile icon for an account that does not exist"
            ))?;

        let auth_token = self.ensure_gdl_auth_token(&account, false).await?;

        let request = self.gdl_account_task.delete_profile_icon(auth_token).await;

        // Invalidate caches so UI refreshes with generated avatar
        self.app
            .invalidate(PEEK_GDL_ACCOUNT, Some(uuid.clone().into()));
        self.app.invalidate(GET_GDL_ACCOUNT, None);

        request?;

        Ok(())
    }

    pub async fn check_username_available(
        self,
        access_token: String,
        username: String,
    ) -> anyhow::Result<api::UsernameAvailability> {
        api::check_username_available(&self.app.reqwest_client, &access_token, &username).await
    }

    pub async fn create_minecraft_profile(
        self,
        access_token: String,
        username: String,
    ) -> anyhow::Result<()> {
        let result =
            api::create_profile(&self.app.reqwest_client, &access_token, &username).await?;

        match result {
            Ok(_) => Ok(()),
            Err(api::CreateProfileError::InvalidUsername) => {
                bail!("InvalidUsername")
            }
            Err(api::CreateProfileError::NameNotAvailable) => {
                bail!("NameNotAvailable")
            }
        }
    }

    /// Lock order: enrollment (if present), then the account gate, then
    /// identity, settings and the database. No provider call runs under the gate.
    async fn publish_enrolled_account(
        self,
        account: FullAccount,
    ) -> anyhow::Result<publication::Ticket> {
        self.publication
            .publish_enrollment(
                &self.app.db,
                account,
                |uuid| async move {
                    self.set_active_uuid(Some(uuid.clone())).await?;
                    self.gdl_token_exchange_backoff.lock().await.remove(&uuid);
                    Ok(())
                },
                |args| self.app.invalidate(GET_ACCOUNTS, args),
            )
            .await
    }

    pub async fn refresh_account(
        self,
        uuid: String,
    ) -> anyhow::Result<tokio::task::JoinHandle<Result<(), futures::future::Aborted>>> {
        self.start_refresh(uuid, false).await
    }

    async fn start_refresh(
        self,
        uuid: String,
        automatic: bool,
    ) -> anyhow::Result<tokio::task::JoinHandle<Result<(), futures::future::Aborted>>> {
        struct Invalidator {
            app: AppRef,
            ticket: publication::Ticket,
            operation: String,
        }
        #[async_trait]
        impl InvalidateCtx for Invalidator {
            async fn invalidate(&self) {
                let app = self.app.upgrade();
                let manager = app.account_manager();
                match manager
                    .publication
                    .complete_refresh(&app.db, &self.ticket, &self.operation, |args| {
                        app.invalidate(GET_ACCOUNTS, args)
                    })
                    .await
                {
                    Ok(true) => {
                        let state = manager.publication.gate.lock().await;
                        if state.owns(&self.ticket) {
                            manager
                                .gdl_token_exchange_backoff
                                .lock()
                                .await
                                .remove(&self.ticket.uuid);
                        }
                    }
                    Ok(false) => {}
                    Err(e) => error!(error=?e,"Failed to publish account refresh"),
                }
            }
        }
        self.publication
            .admit_refresh(
                &self.app.db,
                &uuid,
                automatic,
                Instant::now(),
                |refresh_token, ticket, operation| {
                    EnrollmentTask::refresh(
                        self.app.reqwest_client.clone(),
                        refresh_token,
                        Invalidator {
                            app: AppRef(Arc::downgrade(self.app)),
                            ticket,
                            operation,
                        },
                        self.gdl_account_task.clone(),
                    )
                },
                |args| self.app.invalidate(GET_ACCOUNTS, args),
            )
            .await
    }

    pub async fn delete_account(self, uuid: String) -> anyhow::Result<()> {
        let mut state = self.publication.gate.lock().await;
        let settings = self.app.settings_manager().get_settings().await?;

        let active_account = settings.active_account_uuid;
        let active_gdl_account = settings.gdl_account_uuid;

        if let Some(active_account) = active_account {
            if active_account == uuid {
                let next_account = account_repo::get_next_active_account(&self.app.db, &uuid)
                    .await?
                    .map(|row| row.uuid);

                self.set_active_uuid(next_account).await?;
            }
        }

        let accounts = self.get_account_entries().await?;

        match (active_gdl_account, accounts.len()) {
            (Some(gdl_account), _) if gdl_account == uuid => {
                self.remove_gdl_account().await?;
            }
            (_, 1) => {
                self.remove_gdl_account().await?;
            }
            _ => {}
        }

        // `rows_affected == 0` means the account did not exist.
        let rows_affected = state.delete(&self.app.db, &uuid).await?;

        if rows_affected == 0 {
            bail!(DeleteAccountError::AccountDoesNotExist(uuid))
        }

        info!("Deleted account {uuid}");

        // Awaited, so the backups are clean before the removal is reported.
        let db_path = self.app.settings_manager().runtime_path.join("gdl_conf.db");
        remove_from_backups(db_path, uuid.clone()).await;

        // Clean up backoff state for deleted account
        self.manager
            .gdl_token_exchange_backoff
            .lock()
            .await
            .remove(&uuid);

        self.app.invalidate(GET_ACCOUNTS, None);

        Ok(())
    }

    pub async fn begin_enrollment(self) -> anyhow::Result<()> {
        let mut enrollment_lock = self.active_enrollment.write().await;

        // Automatically cancel any existing enrollment
        if enrollment_lock.is_some() {
            info!("Auto-canceling previous enrollment before starting new device code enrollment");
            enrollment_lock.take();
        }

        let retry_policy = ExponentialBackoff::builder().build_with_max_retries(10);
        let reqwest_client = Client::builder().build()?;
        let client = ClientBuilder::new(reqwest_client)
            .with(RetryTransientMiddleware::new_with_policy(retry_policy))
            .build();

        struct Invalidator(AppRef);

        #[async_trait]
        impl InvalidateCtx for Invalidator {
            async fn invalidate(&self) {
                self.0.upgrade().invalidate(ENROLL_GET_STATUS, None);
            }
        }

        info!("Beginning account enrollment (device code)");

        let active_enrollment =
            EnrollmentTask::begin(client, Invalidator(AppRef(Arc::downgrade(self.app))));

        *enrollment_lock = Some(active_enrollment);
        self.app.invalidate(ENROLL_GET_STATUS, None);
        Ok(())
    }

    pub async fn begin_enrollment_browser(self, open_browser: bool) -> anyhow::Result<()> {
        let mut enrollment_lock = self.active_enrollment.write().await;

        // Automatically cancel any existing enrollment
        if enrollment_lock.is_some() {
            info!("Auto-canceling previous enrollment before starting new browser enrollment");
            enrollment_lock.take();
        }

        let retry_policy = ExponentialBackoff::builder().build_with_max_retries(10);
        let reqwest_client = Client::builder().build()?;
        let client = ClientBuilder::new(reqwest_client)
            .with(RetryTransientMiddleware::new_with_policy(retry_policy))
            .build();

        struct Invalidator(AppRef);

        #[async_trait]
        impl InvalidateCtx for Invalidator {
            async fn invalidate(&self) {
                self.0.upgrade().invalidate(ENROLL_GET_STATUS, None);
            }
        }

        info!("Beginning account enrollment (browser)");

        let active_enrollment = EnrollmentTask::begin_browser(
            client,
            Invalidator(AppRef(Arc::downgrade(self.app))),
            open_browser,
        );

        *enrollment_lock = Some(active_enrollment);
        self.app.invalidate(ENROLL_GET_STATUS, None);
        Ok(())
    }

    pub async fn cancel_enrollment(self) -> anyhow::Result<()> {
        let enrollment = self.active_enrollment.write().await.take();
        self.app.invalidate(ENROLL_GET_STATUS, None);

        info!("Canceling account enrollment");

        match enrollment {
            Some(_) => Ok(()),
            None => bail!(CancelEnrollmentStatusError::NotActive),
        }
    }

    /// Handle an OAuth callback from the custom protocol (gdlauncher://oauth/callback)
    ///
    /// This stores the callback for consumption by an active enrollment task.
    /// The frontend should call this when Electron's 'open-url' event fires.
    pub async fn handle_protocol_callback(self, protocol_url: String) -> anyhow::Result<()> {
        info!("Received protocol callback");

        // Parse and store the callback
        self.protocol_handler.handle_callback(&protocol_url).await?;

        info!("Protocol callback stored successfully");
        Ok(())
    }

    /// Check if there's a pending protocol OAuth callback
    pub async fn has_protocol_callback(self) -> bool {
        self.protocol_handler.has_pending_code().await
    }

    /// Retrieve and consume a pending protocol OAuth callback
    ///
    /// Returns None if no callback is pending
    pub async fn take_protocol_callback(self) -> Option<protocol_handler::ProtocolOAuthCallback> {
        self.protocol_handler.take_pending_code().await
    }

    pub async fn get_enrollment_status<T>(
        self,
        f: impl FnOnce(&str, &EnrollmentStatus) -> T,
    ) -> Option<T> {
        match &*self.active_enrollment.read().await {
            None => None,
            Some(enrollment) => Some(f(&enrollment.id, &*enrollment.status.read().await)),
        }
    }

    pub async fn finalize_enrollment(
        self,
        expected: String,
    ) -> anyhow::Result<FinalizeEnrollmentOutcome> {
        let ticket = finalize::finalize(
            &self.active_enrollment,
            &expected,
            |account| self.publish_enrolled_account(account.into()),
            || self.app.invalidate(ENROLL_GET_STATUS, None),
        )
        .await?;
        let Some(ticket) = ticket else {
            return Ok(FinalizeEnrollmentOutcome::Obsolete);
        };
        if let Err(e) = self
            .exchange_gdl_token_owned(&ticket.uuid, Some(&ticket))
            .await
        {
            warn!("Failed to exchange GDL token during enrollment: {}", e);
        }
        Ok(FinalizeEnrollmentOutcome::Complete)
    }

    pub async fn resume_enrollment(
        self,
        expected: String,
    ) -> anyhow::Result<ProfileVerificationOutcome> {
        // Spawned so it finishes if the RPC caller disconnects; Cancel still
        // stops it through the enrollment.
        let app = self.app.clone();
        tokio::spawn(async move {
            let manager = app.account_manager();
            let published = std::sync::Mutex::new(None);
            let outcome = resume::resume(
                &manager.active_enrollment,
                &expected,
                |token| async move { api::get_profile(&manager.app.reqwest_client, &token).await },
                |account| async {
                    let ticket = manager.publish_enrolled_account(account.into()).await?;
                    *published.lock().unwrap() = Some(ticket);
                    Ok(())
                },
                || app.invalidate(ENROLL_GET_STATUS, None),
            )
            .await?;
            // The optional GDL exchange runs outside the account gate;
            // exchange_gdl_token checks the account again itself.
            let ticket = published.into_inner().unwrap();
            if let Some(ticket) = ticket {
                if let Err(e) = manager
                    .exchange_gdl_token_owned(&ticket.uuid, Some(&ticket))
                    .await
                {
                    warn!(
                        "Failed to exchange GDL token after profile verification: {}",
                        e
                    );
                }
            }
            Ok(outcome)
        })
        .await?
    }

    /// Attempt to immediately update account information, expiring the account on failure.
    ///
    /// This function will reset the ongoing refresh countdown to avoid possible
    /// rate limiting.
    ///
    /// # Parameters
    /// lock_refresh - stop any new background account refreshes and wait 30 seconds
    ///                before performing more.
    #[tracing::instrument(skip(self, lock_refresh))]
    pub async fn refresh_account_status(
        self,
        uuid: String,
        lock_refresh: bool,
    ) -> anyhow::Result<()> {
        debug!("Checking account status");

        let mut refresh_lock = match lock_refresh {
            true => Some(self.refreshloop_sleep.lock().await),
            false => None,
        };

        let (ticket, account) = {
            let mut state = self.publication.gate.lock().await;
            let account = self
                .get_account(uuid.clone())
                .await?
                .ok_or_else(|| ValidateAccountError::AccountMissing(uuid.clone()))?;
            (state.capture(&uuid), account)
        };

        let access_token = match account.status {
            AccountStatus::Ok {
                access_token: Some(access_token),
                ..
            } => access_token,
            _ => {
                debug!(?account.status, "Account is not ok, ignoring");
                return Ok(());
            }
        };

        let profile = api::get_profile(&self.app.reqwest_client, &access_token).await;

        if let Some(refresh_lock) = &mut refresh_lock {
            **refresh_lock = Some(Instant::now() + Duration::from_secs(30));
        }

        drop(refresh_lock);
        let state = self.publication.gate.lock().await;
        if !state.owns(&ticket) {
            return Ok(());
        }
        let current = account_repo::get_account(&self.app.db, &uuid).await?;
        if current.as_ref().and_then(|row| row.access_token.as_deref())
            != Some(access_token.as_str())
        {
            return Ok(());
        }

        let profile = match profile {
            Ok(Ok(x)) => x,
            Ok(Err(GetProfileError::AuthTokenInvalid)) => {
                info!("Auth token was invalid");
                // the account was expired prematurely
                let now = DbDateTime(Utc::now().into());
                account_repo::expire_account_token_now(&self.app.db, &uuid, now).await?;

                self.app.invalidate(GET_ACCOUNTS, None);
                return Ok(());
            }
            Ok(Err(GetProfileError::GameProfileMissing)) => {
                info!("Game profile is missing");
                bail!(GetProfileError::GameProfileMissing)
            }
            Err(e) => bail!(e),
        };

        let skin_changed = account.account.skin_id.as_ref().map(|s| s as &str)
            != profile.skin.as_ref().map(|skin| &skin.id as &str);

        let new_skin_id = profile.skin.map(|skin| skin.id);
        account_repo::update_account_profile(
            &self.app.db,
            &uuid,
            &profile.username,
            new_skin_id.as_deref(),
        )
        .await?;

        if skin_changed {
            self.app.invalidate(GET_HEAD, Some(uuid.clone().into()));
        }

        self.app.invalidate(GET_ACCOUNTS, None);
        debug!("Account is valid");

        Ok(())
    }

    pub fn skin_manager(self) -> ManagerRef<'s, SkinManager> {
        ManagerRef {
            app: self.app,
            manager: &self.manager.skin_manager,
        }
    }
}

pub struct AccountRefreshService;

impl AccountRefreshService {
    pub async fn start(app: Weak<AppInner>) {
        // account status check
        let app1 = app.clone();
        tokio::spawn(async move {
            let mut last_check_times = HashMap::<String, Instant>::new();

            while let Some(app) = app1.upgrade() {
                let account_manager = app.account_manager();

                // wait for all additional refreshing delays to complete to avoid rate limiting
                loop {
                    let mut sleep_until = account_manager.refreshloop_sleep.lock().await;

                    match &mut *sleep_until {
                        Some(time) => {
                            if *time < Instant::now() {
                                *sleep_until = None;
                                break;
                            }

                            tokio::time::sleep_until((*time).into()).await;
                        }
                        None => break,
                    }
                }

                // TODO: there's not really a way to handle an error in here
                if let Ok(accounts) = account_manager.get_account_entries().await {
                    // discard deleted accounts
                    last_check_times = last_check_times
                        .into_iter()
                        .filter(|(uuid, _)| {
                            accounts.iter().any(|account| {
                                &account.uuid == uuid
                                // any account that may have been removed and re-added as an offline account
                                // since last refresh
                                && account.access_token.is_some()
                            })
                        })
                        .collect();

                    // add any new accounts
                    for account in accounts {
                        if !last_check_times.contains_key(&account.uuid)
                            && account.access_token.is_some()
                        {
                            last_check_times.insert(account.uuid, Instant::now());
                        }
                    }

                    let least_recently_checked = last_check_times
                        .iter()
                        .min_by(|(_, a), (_, b)| a.cmp(b))
                        .map(|(uuid, _)| uuid);

                    if let Some(uuid) = least_recently_checked {
                        debug!("Checking least recently checked account {uuid} validity");

                        let r = account_manager
                            .refresh_account_status(uuid.clone(), false)
                            .await;

                        if let Err(e) = r {
                            error!({ error = ?e }, "Failed to check account status for {uuid}");
                        }

                        last_check_times.insert(uuid.clone(), Instant::now());
                    }
                }

                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });

        let notifier = Arc::new(tokio::sync::Notify::new());
        let notifier_clone = notifier.clone();

        tokio::spawn(async move {
            let mut first_check_done = false;

            while let Some(app) = app.upgrade() {
                let account_manager = app.account_manager();

                let current_account = account_manager.get_active_uuid().await.unwrap_or_default();
                let saved_gdl_account_uuid = app
                    .settings_manager()
                    .get_settings()
                    .await
                    .map(|settings| settings.gdl_account_uuid)
                    .unwrap_or_default();

                // TODO: there's not really a way to handle an error in here
                if let Ok(accounts) = account_manager.get_account_entries().await {
                    // Sort accounts by priority. Currently priority is
                    // 1. GDL account (if any)
                    // 2. Currently selected account (if any and different from GDL account)
                    // 3. All other accounts

                    let mut accounts = accounts.into_iter().collect::<Vec<_>>();
                    account_manager
                        .publication
                        .gate
                        .lock()
                        .await
                        .schedule
                        .order(
                            &mut accounts,
                            saved_gdl_account_uuid.as_deref(),
                            current_account.as_deref(),
                            Instant::now(),
                        );

                    for account in accounts {
                        trace!(
                            "Considering checking account: {} {}",
                            account.uuid, account.username
                        );

                        let uuid = account.uuid.clone();
                        // ignore badly formed account entries since we can't handle them
                        let Ok(account) = FullAccount::try_from(account) else {
                            tracing::error!(
                                "Badly formed account entry for uuid {uuid}. Cannot check refresh status."
                            );
                            continue;
                        };
                        let token_expires = match account.type_ {
                            FullAccountType::Microsoft { token_expires, .. } => Some(token_expires),
                            _ => None,
                        };

                        let now = Utc::now();
                        let token_expiration_threshold = token_expires
                            .map(|token_expires| token_expires - chrono::Duration::hours(12));

                        let should_refresh = match token_expiration_threshold {
                            Some(token_expiration_threshold) => token_expiration_threshold < now,
                            None => true,
                        };

                        if should_refresh {
                            debug!(
                                "Attempting to refresh access token for expired account {}",
                                &account.uuid
                            );
                            let handler = match account_manager
                                .start_refresh(account.uuid.clone(), true)
                                .await
                            {
                                Ok(handler) => handler,
                                Err(e) => {
                                    // Waiting out a retry delay or having no
                                    // refresh token is expected every sweep.
                                    if matches!(
                                        e.downcast_ref(),
                                        Some(
                                            RefreshAccountError::Backoff
                                                | RefreshAccountError::NoRefreshToken
                                        )
                                    ) {
                                        debug!(
                                            "Not refreshing access token for {}: {e}",
                                            &account.uuid
                                        );
                                    } else {
                                        error!(
                                            "Failed to refresh access token for {}: {e:#}",
                                            &account.uuid
                                        );
                                    }
                                    notifier_clone.notify_one();
                                    first_check_done = true;
                                    continue;
                                }
                            };

                            // This works because GDL account is guaranteed to be first in the list
                            // and if there is no gdl account, the currently selected account is guaranteed
                            // to be first
                            if !first_check_done {
                                let _ = handler.await;

                                notifier_clone.notify_one();
                                first_check_done = true;
                            }

                            break;
                        }
                    }
                }

                notifier_clone.notify_one();

                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });

        // Wait until The first refresh is complete, or 5 seconds have passed (for safety)
        select! {
            // tokio::sync::Notify is not cancellation safe, but in this case we don't care
            // because if it's cancelled, we'll just continue
            _ = notifier.notified() => {
                update_core_module_status(CoreModuleStatus::AccountRefreshComplete);

                info!("Initial refresh complete");
            }
            _ = tokio::time::sleep(Duration::from_secs(10)) => {
                error!("Failed to wait for initial refresh to complete");
            }
        }
    }
}

/// Whether a game can be started on an account's saved sign-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchSignIn {
    Usable,
    /// It has run out and could not be renewed: the game would start, and
    /// servers would turn the player away.
    RanOut,
}

/// Play's refusal to start a game on a sign-in that has run out and could not
/// be renewed. The interface asks whether to start it anyway.
#[derive(Error, Debug)]
#[error("The Microsoft sign-in of the active account has expired and could not be renewed")]
pub struct SignInExpiredError {
    pub instance_id: i32,
}

impl crate::error::FeErrorCode for SignInExpiredError {
    fn error_code(&self) -> &'static str {
        "ACCOUNT_SIGN_IN_EXPIRED"
    }

    fn error_data(&self) -> Option<serde_json::Value> {
        Some(serde_json::json!({ "instance_id": self.instance_id }))
    }
}

/// Whether an account's sign-in is to be renewed before a game starts on it:
/// one that has run out or has less than [`LAUNCH_RENEWAL_MARGIN`] left, and
/// one that lacks what a later renewal needs.
fn launch_renewal_due(account: &FullAccountType, now: DateTime<Utc>) -> bool {
    match account {
        FullAccountType::Offline => false,
        FullAccountType::Microsoft {
            token_expires,
            refresh_token,
            id_token,
            ..
        } => {
            refresh_token.is_none()
                || id_token.is_none()
                || now + LAUNCH_RENEWAL_MARGIN >= DateTime::<Utc>::from(*token_expires)
        }
    }
}

#[derive(Error, Debug)]
pub enum GetActiveAccountError {
    #[error("account selected but not present")]
    AccountNotPresent,
}

#[derive(Error, Debug)]
pub enum GetAccountStatusError {
    #[error("getting account status: microsoft account token expiry date is unset (invalid state)")]
    TokenExpiryUnset,

    #[error("getting account status: microsoft account token is unset")]
    TokenUnset,
}

#[derive(Error, Debug)]
pub enum BeginEnrollmentStatusError {
    #[error("enrollment already active")]
    InProgress,
}

#[derive(Error, Debug)]
pub enum CancelEnrollmentStatusError {
    #[error("no active enrollment")]
    NotActive,
}

#[derive(Error, Debug)]
pub enum RefreshAccountError {
    #[error("automatic refresh is waiting for its retry deadline")]
    Backoff,
    #[error("already refreshing")]
    AlreadyRefreshing,

    #[error("account does not exist")]
    NoAccount,

    #[error("no refresh token")]
    NoRefreshToken,

    #[error("loading account from db: {0}")]
    DbLoad(#[from] FullAccountLoadError),

    #[error("query error")]
    Query(#[from] DbError),
}

#[derive(Error, Debug)]
pub enum FinalizeEnrollmentError {
    #[error("no active enrollment")]
    NotActive,

    #[error("enrollment is not complete")]
    NotComplete,
}

#[derive(Error, Debug)]
pub enum ResumeEnrollmentError {
    #[error("enrollment was cancelled or replaced")]
    Obsolete,
    #[error("no active enrollment")]
    NotActive,

    #[error("enrollment is not in profile creation state")]
    NotInProfileCreationState,
}

#[derive(Error, Debug)]
pub enum DeleteAccountError {
    #[error("attempted to delete account that is not in the account list: {0}")]
    AccountDoesNotExist(String),
}

#[derive(Error, Debug)]
pub enum SetActiveUuidError {
    #[error(
        "attempted to set the active account to one that does not exist in the account list: {0}"
    )]
    AccountDoesNotExist(String),
}

#[derive(Error, Debug)]
pub enum ValidateAccountError {
    #[error("attempted to validate an account that was not present in the account list: {0}")]
    AccountMissing(String),
}

#[derive(Debug, Clone)]
pub struct FullAccount {
    pub username: String,
    pub uuid: String,
    pub type_: FullAccountType,
    pub last_used: DateTime<FixedOffset>,
}

#[derive(Debug, Clone)]
pub enum FullAccountType {
    Offline,
    Microsoft {
        access_token: String,
        refresh_token: Option<String>,
        id_token: Option<String>,
        gdl_token: Option<String>,
        email: Option<String>,
        token_expires: DateTime<Utc>,
        skin_id: Option<String>,
    },
}

#[derive(Clone, Serialize, Deserialize)]
struct Claims {
    email: Option<String>,
}

fn extract_email(token: Option<&String>) -> Option<String> {
    token.and_then(|token| {
        let claims: Result<Token<Header, Claims, _>, _> = jwt::Token::parse_unverified(&*token);
        claims.ok().and_then(|claims| claims.claims().email.clone())
    })
}

#[derive(Clone, Serialize, Deserialize)]
struct ExpiryClaims {
    exp: Option<u64>,
}

/// Whether `token` is past its `exp`, treating anything expiring within
/// [`TOKEN_EXPIRY_SKEW`] as already dead so a token can't lapse in flight
/// between this check and the request that uses it.
///
/// A token whose `exp` is unreadable counts as expired: a redundant exchange
/// is cheap, whereas trusting an unverifiable token risks a 401 that no
/// later call can recover from.
fn is_jwt_expired(token: &str) -> bool {
    let parsed: Result<Token<Header, ExpiryClaims, _>, _> = jwt::Token::parse_unverified(token);

    let Ok(parsed) = parsed else {
        return true;
    };

    let Some(exp) = parsed.claims().exp else {
        return true;
    };

    let now = Utc::now().timestamp();
    let deadline = now.saturating_add(TOKEN_EXPIRY_SKEW.as_secs() as i64);

    (exp as i64) <= deadline
}

/*impl From<FullAccount> for db::account::Data {
    fn from(value: FullAccount) -> Self {
        let (access_token, refresh_token, token_expires) = match value.type_ {
            FullAccountType::Offline => (None, None, None),
            FullAccountType::Microsoft {
                access_token,
                refresh_token,
                token_expires,
            } => (Some(access_token), refresh_token, Some(token_expires)),
        };

        Self {
            username: value.username,
            uuid: value.uuid,
            access_token,
            ms_refresh_token: refresh_token,
            token_expires,
            last_used: value.last_used,
        }
    }
}*/

impl TryFrom<account_repo::AccountRow> for FullAccount {
    type Error = FullAccountLoadError;

    fn try_from(value: account_repo::AccountRow) -> Result<Self, Self::Error> {
        Ok(Self {
            type_: match value.access_token {
                Some(access_token) => FullAccountType::Microsoft {
                    email: extract_email(value.id_token.as_ref()),
                    access_token,
                    refresh_token: value.ms_refresh_token,
                    id_token: value.id_token,
                    gdl_token: value.gdl_token,
                    token_expires: value
                        .token_expires
                        .map(|time| time.with_timezone(&Utc))
                        .ok_or_else(|| {
                            FullAccountLoadError::MissingExpiration(value.uuid.clone())
                        })?,
                    skin_id: value.skin_id,
                },
                None => FullAccountType::Offline,
            },
            last_used: value.last_used,
            uuid: value.uuid,
            username: value.username,
        })
    }
}

impl From<FullAccount> for AccountWithStatus {
    fn from(value: FullAccount) -> Self {
        Self {
            account: Account {
                username: value.username,
                uuid: value.uuid,
                last_used: value.last_used.into(),
                type_: match value.type_.clone() {
                    FullAccountType::Microsoft { email, .. } => AccountType::Microsoft { email },
                    FullAccountType::Offline => AccountType::Offline,
                },
                skin_id: match &value.type_ {
                    FullAccountType::Microsoft { skin_id, .. } => skin_id.clone(),
                    _ => None,
                },
            },
            status: match value.type_ {
                // An account is invalid only when it lacks the tokens needed to refresh
                // and launch. `email` is optional display metadata extracted from the
                // id_token (not all MSA id_tokens carry the claim) and never gates validity.
                FullAccountType::Microsoft {
                    refresh_token: None,
                    ..
                }
                | FullAccountType::Microsoft { id_token: None, .. } => AccountStatus::Invalid,
                FullAccountType::Microsoft {
                    access_token,
                    token_expires,
                    refresh_token: Some(_),
                    id_token: Some(_),
                    ..
                } => match Utc::now() > DateTime::<Utc>::from(token_expires) {
                    true => AccountStatus::Expired,
                    false => AccountStatus::Ok {
                        access_token: Some(access_token),
                    },
                },
                FullAccountType::Offline => AccountStatus::Ok { access_token: None },
            },
        }
    }
}

impl From<api::FullAccount> for FullAccount {
    fn from(value: api::FullAccount) -> Self {
        Self {
            username: value.mc.profile.username,
            uuid: value.mc.profile.uuid,
            type_: FullAccountType::Microsoft {
                access_token: value.mc.auth.access_token,
                refresh_token: Some(value.ms.refresh_token),
                id_token: Some(value.ms.id_token.clone()),
                gdl_token: value.gdl_token, // From parallel exchange during refresh
                email: extract_email(Some(&value.ms.id_token)),
                token_expires: DateTime::<Utc>::from(value.mc.auth.expires_at),
                skin_id: value.mc.profile.skin.map(|skin| skin.id),
            },
            last_used: Utc::now().into(),
        }
    }
}

#[derive(Error, Debug)]
pub enum FullAccountLoadError {
    #[error(
        "attempted to parse microsoft account DB entry(uuid {0}), but was missing refresh token expiration timestamp"
    )]
    MissingExpiration(String),
}

/// Removes the account `uuid` from the backups beside the database at
/// `db_path`, so restoring one never signs it back in. Never fails: the
/// account is already gone from the database, and a failure here is logged.
async fn remove_from_backups(db_path: std::path::PathBuf, uuid: String) {
    use carbon_repos::backup::{Scrubbed, remove_account};

    let removed = uuid.clone();
    let files = tokio::task::spawn_blocking(move || remove_account(&db_path, &removed)).await;
    match files {
        Ok(files) => {
            for (path, outcome) in files {
                match outcome {
                    Scrubbed::Unchanged => {}
                    Scrubbed::Rewritten => {
                        info!("Removed account {uuid} from the backup {}", path.display())
                    }
                    Scrubbed::Deleted => info!(
                        "Deleted the backup {}, which could not be rewritten without account {uuid}",
                        path.display()
                    ),
                }
            }
        }
        Err(error) => error!("Could not remove account {uuid} from the backups: {error}"),
    }
}

#[cfg(test)]
mod gdl_token_tests {
    use super::*;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    /// Build an unsigned JWT with the given `exp` claim. `is_jwt_expired`
    /// parses unverified, so the signature only needs to be well-formed.
    fn jwt_with_exp(exp: i64) -> String {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","kid":"gdl-v1"}"#);
        let claims = URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp}}}"#));
        format!("{header}.{claims}.c2ln")
    }

    #[test]
    fn fresh_token_is_not_expired() {
        let exp = Utc::now().timestamp() + 3600;
        assert!(!is_jwt_expired(&jwt_with_exp(exp)));
    }

    /// The bug: a GDL token inherits the Microsoft id_token's `exp` (~1h), so
    /// one stored more than an hour ago is dead and can only produce a 401.
    #[test]
    fn hour_old_token_is_expired() {
        let exp = Utc::now().timestamp() - 1;
        assert!(is_jwt_expired(&jwt_with_exp(exp)));
    }

    #[test]
    fn token_expiring_within_skew_is_expired() {
        let exp = Utc::now().timestamp() + (TOKEN_EXPIRY_SKEW.as_secs() as i64) - 5;
        assert!(is_jwt_expired(&jwt_with_exp(exp)));
    }

    #[test]
    fn token_without_exp_claim_is_expired() {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(r#"{"sub":"abc"}"#);
        assert!(is_jwt_expired(&format!("{header}.{claims}.c2ln")));
    }

    #[test]
    fn unparseable_token_is_expired() {
        assert!(is_jwt_expired("not-a-jwt"));
        assert!(is_jwt_expired(""));
    }

    /// The reported bug: an account whose stored GDL token has aged out (they
    /// only live ~1h, inheriting the MS id_token's `exp`) must never have that
    /// token handed back. Doing so sends it to `/v1/users/user`, which answers
    /// 401 — and since nothing re-minted it, every later call did the same,
    /// leaving "Failed to Check Account" until the database was deleted.
    ///
    /// Both tokens are expired here, so no exchange can succeed offline: the
    /// point is strictly that the dead token is not returned.
    #[tokio::test]
    async fn expired_stored_token_is_never_returned() {
        let app = crate::setup_managers_for_test().await;
        let expired = jwt_with_exp(Utc::now().timestamp() - 3600);

        account_repo::insert_account_microsoft(
            &app.db,
            "test-uuid",
            "test-user",
            DbDateTime(Utc::now().into()),
            "unused-access-token",
            None,
            None,
            Some(&expired),
            Some(&expired),
            None,
        )
        .await
        .unwrap();

        let account = account_repo::get_account(&app.db, "test-uuid")
            .await
            .unwrap()
            .unwrap();

        let result = app
            .account_manager()
            .ensure_gdl_auth_token(&account, false)
            .await;

        match result {
            Ok(token) => panic!("handed back a token for an expired account: {token}"),
            Err(_) => {}
        }
    }
}

#[cfg(test)]
mod launch_sign_in_tests {
    use super::*;

    const UUID: &str = "launch-account";

    fn microsoft(left: chrono::Duration, refresh_token: Option<&str>) -> FullAccountType {
        FullAccountType::Microsoft {
            access_token: "dummy-access".into(),
            refresh_token: refresh_token.map(str::to_owned),
            id_token: Some("dummy-id".into()),
            gdl_token: None,
            email: None,
            token_expires: Utc::now() + left,
            skin_id: None,
        }
    }

    /// The active account of a new app, with `left` of its sign-in to go.
    async fn app_with(type_: FullAccountType) -> crate::TestEnv {
        let app = crate::setup_managers_for_test().await;
        save(&app, type_).await;
        app.account_manager()
            .set_active_uuid(Some(UUID.into()))
            .await
            .unwrap();
        app
    }

    async fn save(app: &crate::managers::App, type_: FullAccountType) {
        let account = FullAccount {
            uuid: UUID.into(),
            username: "Example".into(),
            last_used: Utc::now().into(),
            type_,
        };
        app.account_manager()
            .publication
            .save(&app.db, account, |_| {})
            .await
            .unwrap();
    }

    /// A renewal of the account that is already running, as the background
    /// starts one. It never ends by itself.
    async fn renewal_running(app: &crate::managers::App) {
        let manager = app.account_manager();
        let mut state = manager.publication.gate.lock().await;
        state.refreshing.insert(
            UUID.into(),
            EnrollmentTask::inert(enroll::EnrollmentStatus::RefreshingMSAuth),
        );
    }

    async fn renewals_running(app: &crate::managers::App) -> usize {
        let manager = app.account_manager();
        let state = manager.publication.gate.lock().await;
        state.refreshing.len()
    }

    async fn sign_in(app: &crate::managers::App, wait: Duration) -> LaunchSignIn {
        app.account_manager()
            .active_account_for_launch_within(wait)
            .await
            .unwrap()
            .expect("the active account")
            .1
    }

    #[test]
    fn a_sign_in_is_renewed_before_a_launch_only_when_it_is_about_to_run_out() {
        let now = Utc::now();
        let due = |type_: FullAccountType| launch_renewal_due(&type_, now);

        assert!(!due(FullAccountType::Offline));
        assert!(!due(microsoft(chrono::Duration::hours(13), Some("r"))));
        // Under 12 hours left, the background renewal handles it.
        assert!(!due(microsoft(chrono::Duration::hours(2), Some("r"))));
        assert!(!due(microsoft(chrono::Duration::minutes(6), Some("r"))));
        assert!(due(microsoft(chrono::Duration::minutes(4), Some("r"))));
        assert!(due(microsoft(chrono::Duration::hours(-1), Some("r"))));
        // Nothing to renew with: answered as run out.
        assert!(due(microsoft(chrono::Duration::hours(13), None)));
    }

    #[tokio::test]
    async fn a_sign_in_that_is_still_good_starts_the_game_without_a_renewal() {
        let app = app_with(microsoft(chrono::Duration::hours(13), Some("r"))).await;

        let started = Instant::now();
        assert_eq!(
            sign_in(&app, Duration::from_secs(30)).await,
            LaunchSignIn::Usable
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(renewals_running(&app).await, 0);
    }

    #[tokio::test]
    async fn an_account_that_must_sign_in_again_is_answered_at_once() {
        let app = app_with(microsoft(chrono::Duration::hours(-1), None)).await;

        let started = Instant::now();
        assert_eq!(
            sign_in(&app, Duration::from_secs(30)).await,
            LaunchSignIn::RanOut
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(renewals_running(&app).await, 0);
    }

    #[tokio::test]
    async fn play_waits_for_a_renewal_already_running_and_starts_on_what_it_saved() {
        let app = app_with(microsoft(chrono::Duration::hours(-1), Some("r"))).await;
        renewal_running(&app).await;

        let renewing = app.app.clone();
        let renewal = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            save(
                &renewing,
                microsoft(chrono::Duration::hours(24), Some("r2")),
            )
            .await;
            let manager = renewing.account_manager();
            manager
                .publication
                .gate
                .lock()
                .await
                .refreshing
                .remove(UUID);
        });

        let started = Instant::now();
        let (account, sign_in) = app
            .account_manager()
            .active_account_for_launch_within(Duration::from_secs(30))
            .await
            .unwrap()
            .unwrap();
        renewal.await.unwrap();

        assert_eq!(sign_in, LaunchSignIn::Usable);
        assert!(started.elapsed() >= Duration::from_millis(600));
        assert!(started.elapsed() < Duration::from_secs(10));
        // The account handed to the game is the renewed one.
        assert!(matches!(
            account.type_,
            FullAccountType::Microsoft { refresh_token: Some(token), .. } if token == "r2"
        ));
        // No second renewal was started next to the running one.
        assert_eq!(renewals_running(&app).await, 0);
    }

    #[tokio::test]
    async fn play_stops_waiting_for_a_renewal_that_takes_too_long() {
        let app = app_with(microsoft(chrono::Duration::hours(-1), Some("r"))).await;
        renewal_running(&app).await;

        let started = Instant::now();
        assert_eq!(
            sign_in(&app, Duration::from_millis(700)).await,
            LaunchSignIn::RanOut
        );
        assert!(started.elapsed() >= Duration::from_millis(700));
        assert!(started.elapsed() < Duration::from_secs(10));
        // The renewal is left running.
        assert_eq!(renewals_running(&app).await, 1);
    }

    #[tokio::test]
    async fn a_sign_in_with_minutes_left_starts_the_game_when_its_renewal_fails() {
        let app = app_with(microsoft(chrono::Duration::minutes(3), Some("r"))).await;
        renewal_running(&app).await;

        assert_eq!(
            sign_in(&app, Duration::from_millis(300)).await,
            LaunchSignIn::Usable
        );
    }

    #[tokio::test]
    async fn an_offline_account_is_never_renewed() {
        let app = app_with(FullAccountType::Offline).await;

        assert_eq!(
            sign_in(&app, Duration::from_secs(30)).await,
            LaunchSignIn::Usable
        );
        assert_eq!(renewals_running(&app).await, 0);
    }

    #[test]
    fn the_refusal_carries_what_the_dialog_needs_to_start_the_game_anyway() {
        use crate::error::FeErrorCode;
        let refusal = SignInExpiredError { instance_id: 7 };
        assert_eq!(refusal.error_code(), "ACCOUNT_SIGN_IN_EXPIRED");
        assert_eq!(
            refusal.error_data(),
            Some(serde_json::json!({ "instance_id": 7 }))
        );
    }
}

#[cfg(test)]
mod removal_tests {
    use super::*;
    use carbon_repos::backup::{Channel, backup_path};

    const REMOVED: &str = "removed-account";
    const KEPT: &str = "kept-account";

    fn token(kind: &str, uuid: &str) -> String {
        format!("{kind}-token-of-{uuid}-marker")
    }

    async fn save(app: &crate::managers::App, uuid: &str) {
        let account = FullAccount {
            uuid: uuid.into(),
            username: uuid.into(),
            last_used: Utc::now().into(),
            type_: FullAccountType::Microsoft {
                access_token: token("access", uuid),
                refresh_token: Some(token("refresh", uuid)),
                id_token: Some(token("id", uuid)),
                gdl_token: Some(token("gdl", uuid)),
                email: None,
                token_expires: Utc::now() + chrono::Duration::hours(13),
                skin_id: None,
            },
        };
        app.account_manager()
            .publication
            .save(&app.db, account, |_| {})
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn removing_an_account_removes_it_from_the_backups() {
        let app = crate::setup_managers_for_test().await;
        save(&app, REMOVED).await;
        save(&app, KEPT).await;
        let db_path = app.settings_manager().runtime_path.join("gdl_conf.db");
        let backup = backup_path(&db_path, Channel::Stable);
        {
            let live = rusqlite::Connection::open(&db_path).unwrap();
            carbon_repos::slim_copy::write_slim_copy(&live, &backup, std::time::SystemTime::now())
                .unwrap();
        }
        let bytes = std::fs::read(&backup).unwrap();
        let holds = |bytes: &[u8], value: &str| {
            bytes
                .windows(value.len())
                .any(|window| window == value.as_bytes())
        };
        assert!(holds(&bytes, &token("refresh", REMOVED)));

        app.account_manager()
            .delete_account(REMOVED.into())
            .await
            .unwrap();

        let copy = rusqlite::Connection::open_with_flags(
            &backup,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let accounts: Vec<String> = copy
            .prepare("SELECT uuid FROM Account ORDER BY uuid")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(accounts, vec![KEPT.to_string()]);
        let bytes = std::fs::read(&backup).unwrap();
        for kind in ["access", "refresh", "id", "gdl"] {
            assert!(!holds(&bytes, &token(kind, REMOVED)), "{kind}");
            assert!(holds(&bytes, &token(kind, KEPT)), "{kind}");
        }
    }
}
