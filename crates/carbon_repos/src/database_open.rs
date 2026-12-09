//! How a build opens its database. Start reading here.
//!
//! Production opens the database through [`MigrationSet::open_database`] and
//! nothing else. It runs six steps, in this order, each one call:
//!
//! ```text
//! db_bootstrap::migrate_db          (app: connect, permissions, WAL, close)
//!   └─ MigrationSet::open_database  (this file: the sequence, top to bottom)
//!        1. plan      compat.rs      what will this build do with this database? (reads only)
//!        2. announce  callback       "UpdatingData" when the format is about to change
//!        3. back up   backup.rs      one copy per channel, only before a forward change
//!        4. convert   compat.rs      2.0.40 history (existing convert_legacy_history)
//!        5. open      compat.rs      the existing runner: forward, overlay, or undo scripts
//!        6. record    backup.rs      this build is now the last opener
//!           or offer  backup.rs      on a refusal: the newest backup this build can open
//! ```
//!
//! The rules behind each step live where the step points: what a database
//! means for this build in [`MigrationSet::plan`], when a backup is taken in
//! [`back_up_before`], which backup can be offered in [`newest_usable`]. A
//! backup that cannot be written never stops the open, and nothing here ever
//! restores one: the offer is handed back for the user to accept. A restore
//! is done by the Electron main process, which leaves `gdl_conf.restored.json`
//! ([`RESTORED_MARKER`](crate::backup::RESTORED_MARKER)) beside the database;
//! `carbon_app`'s `db_bootstrap` acts on that marker after a clean open.

use crate::backup::{
    BackupOutcome, Opener, UsableBackup, back_up_before, newest_usable, record_last_opener,
};
use crate::compat::{MigrationSet, OpenPlan, OpenVerdict};
use crate::db_error::DbResult;
use rusqlite::Connection;
use std::path::Path;
use std::time::SystemTime;

/// A step worth telling the user about while it runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenStep {
    UpdatingData,
}

pub struct OpenRequest<'a> {
    pub db_path: &'a Path,
    pub this_build: Opener,
    pub now: SystemTime,
    pub announce: &'a mut dyn FnMut(OpenStep),
}

#[derive(Debug, PartialEq, Eq)]
pub struct OpenReport {
    pub plan: OpenPlan,
    pub verdict: OpenVerdict,
    pub backup: BackupOutcome,
    /// Set only when `verdict` is a refusal a backup can answer
    /// (BackwardsMigration, Diverged, DowngradeFailed) and one is usable.
    pub offer: Option<UsableBackup>,
}

impl MigrationSet {
    /// The one way production opens the database. See the module comment for the order.
    pub fn open_database(
        &self,
        conn: &mut Connection,
        request: OpenRequest<'_>,
    ) -> DbResult<OpenReport> {
        let OpenRequest {
            db_path,
            this_build,
            now,
            announce,
        } = request;

        // 1. plan
        let plan = self.plan(conn)?;
        // 2. announce
        if plan.rewrites_schema() {
            announce(OpenStep::UpdatingData);
        }
        // 3. back up
        let backup = back_up_before(&plan, conn, db_path, &this_build, now);
        // An update with no room for its backup does not begin: begun, it ran
        // out of room part way and left a database neither build opens.
        if plan.changes_format_forward()
            && matches!(&backup, BackupOutcome::Failed(failure) if failure.is_disk_full())
        {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
                Some("no room for the backup before the update".into()),
            )
            .into());
        }
        // 4. convert
        if plan == OpenPlan::Legacy {
            self.convert_legacy_history(conn)?;
        }
        // 5. open
        let verdict = self.open(conn, db_path)?;
        // 6. record, or offer
        let offer = if verdict.opened() {
            record_last_opener(conn, &this_build);
            None
        } else {
            newest_usable(self, db_path)
        };

        Ok(OpenReport {
            plan,
            verdict,
            backup,
            offer,
        })
    }
}
