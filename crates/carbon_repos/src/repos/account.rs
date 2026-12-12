//! Repository queries for the `Account` table.
//!
//! Each `FullAccountType` variant (`Offline`, `Microsoft`) gets its own static,
//! checked query instead of going through `DynamicQuery`.

use crate::dbtypes::DbDateTime;
use crate::queries;
use chrono::{DateTime, FixedOffset};

#[derive(carbon_macro::FromRow, Debug, Clone, PartialEq)]
pub struct AccountRow {
    pub uuid: String,
    pub username: String,
    pub access_token: Option<String>,
    pub token_expires: Option<DateTime<FixedOffset>>,
    pub ms_refresh_token: Option<String>,
    pub id_token: Option<String>,
    pub gdl_token: Option<String>,
    pub last_used: DateTime<FixedOffset>,
    pub skin_id: Option<String>,
}

queries! {
    fn get_account(uuid: &str) -> Option<AccountRow> =
        "SELECT uuid, username, accessToken, tokenExpires, msRefreshToken, idToken, gdlToken, lastUsed, skinId FROM Account WHERE uuid = :uuid";
    fn get_accounts_by_last_used() -> Vec<AccountRow> =
        "SELECT uuid, username, accessToken, tokenExpires, msRefreshToken, idToken, gdlToken, lastUsed, skinId FROM Account ORDER BY lastUsed DESC";
    fn get_next_active_account(excluded_uuid: &str) -> Option<AccountRow> =
        "SELECT uuid, username, accessToken, tokenExpires, msRefreshToken, idToken, gdlToken, lastUsed, skinId FROM Account WHERE uuid <> :excluded_uuid ORDER BY lastUsed DESC LIMIT 1";

    // Offline account: only uuid, username and lastUsed matter. skinId mirrors
    // `insert_account_microsoft` and is always `None` for now. `tokenExpires`
    // is a literal `NULL`, since the datetime lint requires every datetime
    // column listed.
    fn insert_account_offline(uuid: &str, username: &str, last_used: DbDateTime, skin_id: Option<&str>) -> usize =
        "INSERT INTO Account (uuid, username, lastUsed, tokenExpires, skinId) VALUES (:uuid, :username, :last_used, NULL, :skin_id)";
    fn insert_account_microsoft(
        uuid: &str,
        username: &str,
        last_used: DbDateTime,
        access_token: &str,
        token_expires: Option<DbDateTime>,
        ms_refresh_token: Option<&str>,
        id_token: Option<&str>,
        gdl_token: Option<&str>,
        skin_id: Option<&str>
    ) -> usize =
        "INSERT INTO Account (uuid, username, lastUsed, accessToken, tokenExpires, msRefreshToken, idToken, gdlToken, skinId)
         VALUES (:uuid, :username, :last_used, :access_token, :token_expires, :ms_refresh_token, :id_token, :gdl_token, :skin_id)";

    // Updating an existing account never touches `lastUsed` (see the call
    // site).
    fn update_account_offline(uuid: &str, username: &str) -> usize =
        "UPDATE Account SET username = :username, accessToken = NULL, msRefreshToken = NULL, tokenExpires = NULL WHERE uuid = :uuid";
    fn update_account_microsoft(
        uuid: &str,
        username: &str,
        access_token: &str,
        token_expires: Option<DbDateTime>,
        ms_refresh_token: Option<&str>,
        id_token: Option<&str>,
        gdl_token: Option<&str>,
        skin_id: Option<&str>
    ) -> usize =
        "UPDATE Account SET username = :username, accessToken = :access_token, msRefreshToken = :ms_refresh_token,
         tokenExpires = :token_expires, idToken = :id_token, gdlToken = :gdl_token, skinId = :skin_id WHERE uuid = :uuid";

    // Refreshes only the credentials still in place. Profile data and
    // lastUsed may have changed meanwhile and are kept.
    fn refresh_account_credentials(uuid: &str, expected_refresh: Option<&str>, access_token: &str, token_expires: DbDateTime, refresh_token: Option<&str>, id_token: Option<&str>, gdl_token: Option<&str>) -> usize =
        "UPDATE Account SET accessToken = :access_token, tokenExpires = :token_expires, msRefreshToken = :refresh_token, idToken = :id_token, gdlToken = :gdl_token WHERE uuid = :uuid AND msRefreshToken IS :expected_refresh";
    fn reject_account_credentials(uuid: &str, expected_refresh: Option<&str>) -> usize =
        "UPDATE Account SET msRefreshToken = NULL, idToken = NULL, gdlToken = NULL WHERE uuid = :uuid AND msRefreshToken IS :expected_refresh";
    fn set_account_gdl_token_owned(uuid: &str, expected_id: &str, token: &str) -> usize =
        "UPDATE Account SET gdlToken = :token WHERE uuid = :uuid AND idToken = :expected_id";

    fn set_account_gdl_token(uuid: &str, token: Option<&str>) -> usize =
        "UPDATE Account SET gdlToken = :token WHERE uuid = :uuid";
    fn expire_account_token_now(uuid: &str, now: DbDateTime) -> usize =
        "UPDATE Account SET tokenExpires = :now WHERE uuid = :uuid";
    fn update_account_profile(uuid: &str, username: &str, skin_id: Option<&str>) -> usize =
        "UPDATE Account SET username = :username, skinId = :skin_id WHERE uuid = :uuid";
    fn delete_account(uuid: &str) -> usize =
        "DELETE FROM Account WHERE uuid = :uuid";
}

/// Every checkable query in this module.
pub fn all_queries() -> Vec<crate::registry::QueryCheck> {
    QUERIES.to_vec()
}
