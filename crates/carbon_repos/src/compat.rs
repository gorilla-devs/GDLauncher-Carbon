//! Bidirectional migrations. Each applied migration records its checksum, kind
//! and `down_sql` with its `up`. A binary behind the database runs on it as is
//! when every extra migration is additive; otherwise it runs the stored downs
//! in reverse on a slim copy and checks the result against its own schema.

use crate::db_error::{DbError, DbResult};
use crate::schema_dump::{dump_schema, executable_statements};
use crate::slim_copy::write_slim_copy;
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The fresh-install baseline: the normalized schema dump of the full chain,
/// written by `new_migration`. `tests/schema_snapshot.rs` compares it as text,
/// and [`MigrationSet::install_baseline`] runs it as DDL.
const BASELINE_DUMP: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/baseline/baseline.sql"
));

/// Row data the historical migrations write, replayed after `baseline.sql` on a
/// fresh install so the result matches the chain, rows included. Only
/// `20260223000000_add_servers` seeds a row: the default `ServerGroup`.
const HISTORICAL_SEED_DATA: &[&str] =
    &["INSERT INTO \"ServerGroup\" (\"name\", \"groupIndex\") VALUES ('Default', 0);"];

/// Whether an older binary can run on a schema with this migration applied
/// (`Additive`) or must undo it first (`Breaking`).
///
/// `Additive` means the migration only adds objects an older binary ignores and
/// no constraint that could reject that binary's writes. The generator derives
/// the kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MigrationKind {
    Additive,
    Breaking,
}

impl MigrationKind {
    /// The `kind` column's stored text form.
    pub fn as_str(self) -> &'static str {
        match self {
            MigrationKind::Additive => "additive",
            MigrationKind::Breaking => "breaking",
        }
    }

    /// Parses the stored `kind` text back into the enum.
    pub fn parse(s: &str) -> Option<MigrationKind> {
        match s {
            "additive" => Some(MigrationKind::Additive),
            "breaking" => Some(MigrationKind::Breaking),
            _ => None,
        }
    }
}

/// One migration's definition as the binary carries it: the up and down SQL,
/// kind and lossiness.
#[derive(Clone, Copy, Debug)]
pub struct MigrationDef {
    /// The migration directory name (e.g. `20240120134904_init`), stored in the
    /// `name` column.
    pub name: &'static str,
    /// The `up` SQL, applied forward and hashed into the checksum.
    pub up_sql: &'static str,
    /// The `down` SQL, run when an older binary steps back past this migration.
    /// `None` for the historical migrations, which are never undone.
    pub down_sql: Option<&'static str>,
    /// Whether an older binary may overlay this migration or must down-run it.
    pub kind: MigrationKind,
    /// Lossiness declaration stored in `data_down`: `full`, `partial:<fields>`,
    /// or `none`.
    pub data_down: &'static str,
}

/// The binary's ordered migration list. `version` is the 1-based index into
/// `migrations`; the on-disk `user_version` counts the same sequence.
pub struct MigrationSet {
    pub migrations: Vec<MigrationDef>,
}

/// What the runner decided after inspecting the database, consumed by the
/// bootstrap which turns it into `_STATUS_:` lines. Every fatal outcome is a
/// [`RefusalKind`]; `Proceed` and `Downgraded` continue startup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenVerdict {
    /// Startup continues against the existing (possibly overlaid) schema.
    Proceed,
    /// A breaking down-run succeeded and the schema is back at the binary's own
    /// version; startup continues. Bootstrap emits `_STATUS_:DB_DOWNGRADED`.
    Downgraded,
    /// Startup must abort; see [`RefusalKind`].
    Refuse(RefusalKind),
}

impl OpenVerdict {
    /// True when startup continues on the database.
    pub fn opened(&self) -> bool {
        matches!(self, OpenVerdict::Proceed | OpenVerdict::Downgraded)
    }
}

/// Why the runner refused to proceed. Each maps to a distinct fatal status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefusalKind {
    /// `user_version` is ahead but the metadata to step back is missing: a
    /// database from before migrations carried their undo scripts.
    BackwardsMigration,
    /// A recorded migration's checksum disagrees with this binary's for the same
    /// version: divergent history (a stable hotfix against a different beta at the
    /// same number).
    Diverged { version: i32 },
    /// A breaking down-run could not restore the binary's own schema, or the
    /// copy it takes first could not be written and no undo script ran. The
    /// database is left untouched (rolled back), so the snapshot taken before
    /// it is removed: restoring it would change nothing.
    DowngradeFailed,
}

/// What this build will do with a database, found without changing it.
/// [`MigrationSet::plan`] is the one place this is decided; [`MigrationSet::open`]
/// carries it out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenPlan {
    /// Empty `sqlite_master`: install the baseline.
    Fresh,
    /// A `_prisma_migrations` table: convert the history, then go forward.
    Legacy,
    /// `user_version` below this build's count: apply the pending migrations.
    Forward { from: i32 },
    /// `user_version` equal to this build's count.
    Current,
    /// Every migration ahead is additive: run on the newer schema untouched.
    AheadAdditive,
    /// A migration ahead is breaking: run the stored undo scripts.
    AheadBreaking,
    /// A version ahead has no metadata row: refuse as a backwards migration.
    MissingMetadata,
    /// A recorded checksum disagrees with this build's: refuse.
    Diverged { version: i32 },
}

impl OpenPlan {
    /// True when executing the plan rewrites the schema going forward.
    pub fn changes_format_forward(&self) -> bool {
        matches!(self, OpenPlan::Legacy | OpenPlan::Forward { .. })
    }

    /// True when executing the plan rewrites the schema, going forward or back
    /// through undo scripts: the moment worth telling the user about.
    pub fn rewrites_schema(&self) -> bool {
        self.changes_format_forward() || *self == OpenPlan::AheadBreaking
    }

    /// True when the build opens the database without undo scripts and without refusing.
    pub fn opens_without_undo(&self) -> bool {
        matches!(
            self,
            OpenPlan::Legacy
                | OpenPlan::Forward { .. }
                | OpenPlan::Current
                | OpenPlan::AheadAdditive
        )
    }
}

const CREATE_MIGRATIONS_TABLE: &str = "CREATE TABLE IF NOT EXISTS _migrations (\
    version INTEGER PRIMARY KEY, \
    name TEXT NOT NULL, \
    checksum TEXT NOT NULL, \
    kind TEXT NOT NULL, \
    down_sql TEXT, \
    data_down TEXT NOT NULL DEFAULT 'full', \
    applied_at INTEGER NOT NULL)";

/// The checksum Prisma recorded for `20240120134904_init` on databases created
/// by 2.0.0-beta builds before that script was edited (`concurrentDownloads
/// DEFAULT 8` became 10, plus whitespace). Prisma never re-checks applied
/// scripts, and migration 2 redefines `AppConfiguration`, so their schema is
/// current. Accepted as an alias for that one migration; the schema check
/// still decides.
const PRE_EDIT_INIT: (&str, &str) = (
    "20240120134904_init",
    "51757b54d124de3e2cbcd9859ac0428a08a319b82626ec6887c2e34f30eee8ee",
);

const MIGRATION_ROW_COLUMNS: &str = "_migrations (version, name, checksum, kind, down_sql, data_down, applied_at) \
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)";

impl MigrationSet {
    /// The number of migrations this binary carries: the `user_version` of a
    /// fully upgraded database.
    pub fn count(&self) -> i32 {
        self.migrations.len() as i32
    }

    /// sha256 (hex) of a migration's `up` SQL. Detects a divergent history at
    /// the same version number.
    pub fn checksum(&self, version: i32) -> String {
        sha256_hex(self.migrations[(version - 1) as usize].up_sql.as_bytes())
    }

    /// Forward-only application for tests and tooling that start at or below the
    /// binary's version. Creates the metadata table, backfills rows for migrations
    /// already applied, then applies each pending migration with its row and
    /// `user_version` bump in one transaction.
    pub fn to_latest(&self, conn: &mut Connection) -> DbResult<()> {
        ensure_migrations_table(conn)?;
        // Table redefinitions in the historical migrations require FKs OFF on
        // the migration connection.
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        let count = self.count();
        let user_version = read_user_version(conn)?;
        self.backfill_applied(conn, user_version.min(count))?;
        self.apply_pending(conn, user_version, count)?;
        Ok(())
    }

    /// The production open path. Returns the verdict the bootstrap turns into a
    /// status line.
    ///
    /// - Empty `sqlite_master`: run the committed baseline, `Proceed`.
    /// - `user_version <= count`: backfill and apply pending migrations, `Proceed`.
    /// - `user_version > count`, every extra migration additive: touch nothing,
    ///   `Proceed`.
    /// - `user_version > count`, any extra breaking: snapshot, then run the stored
    ///   downs in reverse in one checked transaction: `Downgraded` (snapshot kept)
    ///   or `Refuse(DowngradeFailed)` (snapshot removed).
    /// - Metadata missing above `count`: `Refuse(BackwardsMigration)`.
    /// - A recorded checksum disagrees at or below `count`: `Refuse(Diverged)`.
    pub fn open(&self, conn: &mut Connection, db_path: &Path) -> DbResult<OpenVerdict> {
        let plan = self.plan(conn)?;
        // The baseline needs the empty file untouched, so the metadata table
        // is only created for a database that already has a schema.
        if plan != OpenPlan::Fresh {
            ensure_migrations_table(conn)?;
            conn.pragma_update(None, "foreign_keys", "OFF")?;
        }
        self.follow(conn, db_path, plan)
    }

    /// Decides what [`open`](Self::open) will do with this database. Reads
    /// only: a database without a `_migrations` table is read as one with no
    /// recorded rows.
    pub fn plan(&self, conn: &Connection) -> DbResult<OpenPlan> {
        // An empty `sqlite_master` (unlike `user_version = 0` with tables) was
        // never touched by any binary, so the baseline replaces the chain.
        if sqlite_master_is_empty(conn)? {
            return Ok(OpenPlan::Fresh);
        }
        if table_exists(conn, "_prisma_migrations")? {
            return Ok(OpenPlan::Legacy);
        }
        self.plan_recorded(conn)
    }

    /// The plan for a database with a schema, from `user_version` and the
    /// `_migrations` rows alone.
    fn plan_recorded(&self, conn: &Connection) -> DbResult<OpenPlan> {
        let count = self.count();
        let user_version = read_user_version(conn)?;
        let recorded = table_exists(conn, "_migrations")?;

        // Divergence is checked first: a forked history at a known version
        // taints the whole database.
        // CENSUS-RULE: compat.diverged-checksum
        if recorded {
            if let Some(version) = self.first_divergent(conn, user_version.min(count))? {
                return Ok(OpenPlan::Diverged { version });
            }
        }

        if user_version < count {
            return Ok(OpenPlan::Forward { from: user_version });
        }
        if user_version == count {
            return Ok(OpenPlan::Current);
        }

        match recorded_range(conn, count, user_version)? {
            // A version ahead without a metadata row cannot be stepped back
            // through.
            // CENSUS-RULE: compat.backwards-missing-metadata
            RecordedRange::Unrecorded => Ok(OpenPlan::MissingMetadata),
            RecordedRange::Additive => Ok(OpenPlan::AheadAdditive),
            RecordedRange::Breaking => Ok(OpenPlan::AheadBreaking),
        }
    }

    /// Carries out `plan` on a connection [`open`](Self::open) has prepared.
    fn follow(
        &self,
        conn: &mut Connection,
        db_path: &Path,
        plan: OpenPlan,
    ) -> DbResult<OpenVerdict> {
        let count = self.count();
        match plan {
            OpenPlan::Fresh => self.install_baseline(conn),
            // The caller converts a legacy history before opening; one still
            // present is opened from its `user_version` and recorded rows.
            OpenPlan::Legacy => {
                let recorded = self.plan_recorded(conn)?;
                self.follow(conn, db_path, recorded)
            }
            OpenPlan::Forward { from } => {
                self.backfill_applied(conn, from)?;
                self.apply_pending(conn, from, count)?;
                Ok(OpenVerdict::Proceed)
            }
            OpenPlan::Current => {
                self.backfill_applied(conn, count)?;
                Ok(OpenVerdict::Proceed)
            }
            OpenPlan::MissingMetadata => {
                warn_stale_ahead(conn)?;
                Ok(OpenVerdict::Refuse(RefusalKind::BackwardsMigration))
            }
            OpenPlan::AheadAdditive => {
                warn_stale_ahead(conn)?;
                tracing::info!(
                    "overlay: {} additive migration(s) ahead of own count {}; running against the newer schema untouched",
                    read_user_version(conn)? - count,
                    count
                );
                Ok(OpenVerdict::Proceed)
            }
            OpenPlan::AheadBreaking => self.handle_ahead(conn, db_path, count),
            OpenPlan::Diverged { version } => {
                Ok(OpenVerdict::Refuse(RefusalKind::Diverged { version }))
            }
        }
    }

    /// Converts the Prisma attempt history, but only when its completed names
    /// match a contiguous prefix of the chain. Metadata, version and dropping the
    /// old table commit together; WAL setup is left to the caller.
    pub fn convert_legacy_history(&self, conn: &mut Connection) -> DbResult<()> {
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='_prisma_migrations')", [], |r| r.get(0))?;
        if !exists {
            return Ok(());
        }
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let reject = |reason: String| {
            DbError::LegacyHistory(format!(
                "Legacy migration history cannot be converted: {reason}. Original history retained; contact support for recovery."
            ))
        };
        let columns: Vec<String> = tx
            .prepare("PRAGMA table_info(_prisma_migrations)")?
            .query_map([], |r| r.get(1))?
            .collect::<Result<_, _>>()?;
        if ["migration_name", "finished_at", "rolled_back_at"]
            .iter()
            .any(|name| !columns.iter().any(|c| c == name))
        {
            return Err(reject("required attempt columns are missing".into()));
        }
        let has_checksum = columns.iter().any(|c| c == "checksum");
        // Attempt state is a presence test, not a decode: Prisma wrote
        // `finished_at` and `rolled_back_at` into DATETIME columns as INTEGER
        // millis, so reading them as text fails. An attempt is applied when
        // `finished_at` is set and `rolled_back_at` is not, as in Prisma.
        let sql = if has_checksum {
            "SELECT migration_name, finished_at IS NOT NULL, rolled_back_at IS NOT NULL, checksum \
             FROM _prisma_migrations"
        } else {
            "SELECT migration_name, finished_at IS NOT NULL, rolled_back_at IS NOT NULL, NULL \
             FROM _prisma_migrations"
        };
        let attempts: Vec<(String, bool, bool, Option<String>)> = tx
            .prepare(sql)?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;
        let mut completed = HashSet::new();
        for (name, finished, rolled_back, checksum) in attempts {
            if !finished || rolled_back {
                continue;
            }
            let Some(index) = self.migrations.iter().position(|d| d.name == name) else {
                return Err(reject(format!("unknown completed migration '{name}'")));
            };
            if !completed.insert(index) {
                return Err(reject(format!("duplicate completed migration '{name}'")));
            }
            let recorded = checksum.as_deref();
            let known = recorded == Some(self.checksum(index as i32 + 1).as_str())
                || (name == PRE_EDIT_INIT.0 && recorded == Some(PRE_EDIT_INIT.1));
            if has_checksum && !known {
                return Err(reject(format!("checksum mismatch for '{name}'")));
            }
        }
        let prefix = completed.len() as i32;
        if (0..prefix as usize).any(|i| !completed.contains(&i)) {
            return Err(reject(
                "completed migrations do not form a contiguous prefix".into(),
            ));
        }
        if dump_schema(&tx)? != self.reference_schema(prefix)? {
            return Err(reject(format!(
                "schema does not match completed prefix {prefix}"
            )));
        }
        let version = read_user_version(&tx)?;
        if version != 0 && version != prefix {
            return Err(reject(format!(
                "user_version {version} contradicts prefix {prefix}"
            )));
        }
        let owned: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='_migrations')",
            [],
            |r| r.get(0),
        )?;
        if owned {
            let rows: Vec<(i32, String, String, String, Option<String>)> = tx
                .prepare("SELECT version,name,checksum,kind,down_sql FROM _migrations")?
                .query_map([], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .collect::<Result<_, _>>()?;
            for (v, name, checksum, kind, down) in rows {
                if v < 1 || v > prefix {
                    return Err(reject(format!(
                        "owned metadata version {v} contradicts prefix"
                    )));
                }
                let def = self.migrations[(v - 1) as usize];
                if name != def.name
                    || checksum != self.checksum(v)
                    || kind != def.kind.as_str()
                    || down.as_deref() != def.down_sql
                {
                    return Err(reject(format!("owned metadata disagrees at version {v}")));
                }
            }
        }
        ensure_migrations_table(&tx)?;
        self.backfill_applied(&tx, prefix)?;
        tx.pragma_update(None, "user_version", prefix)?;
        tx.execute("DROP TABLE _prisma_migrations", [])?;
        tx.commit()?;
        Ok(())
    }

    /// Records `_migrations` rows for migrations `1..=upto` that are applied but
    /// lack a row, as in a database upgraded by an older binary. Idempotent.
    fn backfill_applied(&self, conn: &Connection, upto: i32) -> DbResult<()> {
        for version in 1..=upto {
            let def = &self.migrations[(version - 1) as usize];
            conn.execute(
                &format!("INSERT OR IGNORE INTO {MIGRATION_ROW_COLUMNS}"),
                params![
                    version,
                    def.name,
                    self.checksum(version),
                    def.kind.as_str(),
                    def.down_sql,
                    def.data_down,
                    now_millis(),
                ],
            )?;
        }
        Ok(())
    }

    /// Applies migrations `from+1..=to`, each in its own transaction with its
    /// `_migrations` row and `user_version` bump.
    ///
    /// The row is `INSERT OR REPLACE`d: a file-level restore out of sync with its
    /// `-wal` (Time Machine, VSS) can leave a stale row above the restored
    /// `user_version`, and a plain insert would fail on its primary key. The
    /// replacement is the metadata of the `up` being applied.
    fn apply_pending(&self, conn: &mut Connection, from: i32, to: i32) -> DbResult<()> {
        for version in (from + 1)..=to {
            let def = &self.migrations[(version - 1) as usize];
            let tx = conn.transaction()?;
            tx.execute_batch(def.up_sql)?;
            tx.execute(
                &format!("INSERT OR REPLACE INTO {MIGRATION_ROW_COLUMNS}"),
                params![
                    version,
                    def.name,
                    self.checksum(version),
                    def.kind.as_str(),
                    def.down_sql,
                    def.data_down,
                    now_millis(),
                ],
            )?;
            tx.pragma_update(None, "user_version", version)?;
            tx.commit()?;
        }
        Ok(())
    }

    /// Returns the lowest version `1..=upto` whose recorded checksum disagrees
    /// with this binary's, or `None` if every recorded row matches.
    fn first_divergent(&self, conn: &Connection, upto: i32) -> DbResult<Option<i32>> {
        if upto < 1 {
            return Ok(None);
        }
        let mut stmt = conn.prepare(
            "SELECT version, checksum FROM _migrations WHERE version BETWEEN 1 AND ?1 ORDER BY version",
        )?;
        let rows = stmt.query_map([upto], |row| {
            Ok((row.get::<_, i32>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (version, stored) = row?;
            if (version as usize) <= self.migrations.len() && self.checksum(version) != stored {
                return Ok(Some(version));
            }
        }
        Ok(None)
    }

    /// A breaking migration ahead: down-run every recorded version between
    /// this build's count and `user_version`.
    fn handle_ahead(
        &self,
        conn: &mut Connection,
        db_path: &Path,
        count: i32,
    ) -> DbResult<OpenVerdict> {
        warn_stale_ahead(conn)?;
        let ahead = ahead_rows(conn, count, read_user_version(conn)?)?;
        self.down_run(conn, db_path, count, &ahead)
    }

    /// Runs the stored downs for `ahead` (newest first) in one transaction,
    /// after writing a slim copy of the database to the pre-downgrade snapshot,
    /// and verifies the result equals this binary's own schema at `count`
    /// before committing. The snapshot is kept only when the down-run commits;
    /// otherwise the transaction rolled back and the copy is of no use.
    fn down_run(
        &self,
        conn: &mut Connection,
        db_path: &Path,
        count: i32,
        ahead: &[(i32, String, Option<String>)],
    ) -> DbResult<OpenVerdict> {
        // The copy is taken before any destructive step, from this
        // connection's own view including the WAL, so no checkpoint is needed.
        // When it cannot be written (a path SQLite cannot take, a read-only
        // folder, a full drive) the database is refused untouched, so the
        // startup screen can offer a backup.
        let snapshot_path = snapshot_path_for(db_path);
        // CENSUS-RULE: compat.downgrade-snapshot-unwritable
        if let Err(e) = write_slim_copy(conn, &snapshot_path, SystemTime::now()) {
            tracing::error!(
                "down-run refused: the copy before the undo scripts could not be written to {}: {e}",
                snapshot_path.display()
            );
            return Ok(OpenVerdict::Refuse(RefusalKind::DowngradeFailed));
        }

        let result = self.run_downs(conn, count, ahead);
        if !matches!(result, Ok(OpenVerdict::Downgraded)) {
            discard_snapshot(&snapshot_path);
        }
        result
    }

    /// The down-run itself: every stored down in `ahead`, the metadata rows
    /// removed and `user_version` set to `count`, committed only when the
    /// resulting schema is this binary's own.
    fn run_downs(
        &self,
        conn: &mut Connection,
        count: i32,
        ahead: &[(i32, String, Option<String>)],
    ) -> DbResult<OpenVerdict> {
        let reference = self.reference_schema(count)?;

        let tx = conn.transaction()?;
        for (version, _kind, down_sql) in ahead {
            // CENSUS-RULE: compat.downgrade-breaking-no-down
            let Some(sql) = down_sql else {
                // A breaking migration with no stored down cannot be
                // reversed.
                tracing::error!(
                    "down-run refused: migration {version} is breaking but has no stored down"
                );
                drop(tx);
                return Ok(OpenVerdict::Refuse(RefusalKind::DowngradeFailed));
            };
            // CENSUS-RULE: compat.downgrade-corrupt-down
            if let Err(e) = tx.execute_batch(sql) {
                tracing::error!("down-run of migration {version} failed: {e}");
                drop(tx); // rollback: the whole down-run is atomic
                return Ok(OpenVerdict::Refuse(RefusalKind::DowngradeFailed));
            }
            tx.execute(
                "DELETE FROM _migrations WHERE version = ?1",
                params![version],
            )?;
        }
        tx.pragma_update(None, "user_version", count)?;

        // Check against this binary's own schema before committing: the
        // newer build's downs are trusted only after this check.
        // CENSUS-RULE: compat.downgrade-schema-mismatch
        let actual = dump_schema(&tx)?;
        if actual == reference {
            tx.commit()?;
            Ok(OpenVerdict::Downgraded)
        } else {
            tracing::error!(
                "down-run verification failed: resulting schema does not match this build's schema at version {count}"
            );
            drop(tx); // rollback: never leave a half-downgraded schema
            Ok(OpenVerdict::Refuse(RefusalKind::DowngradeFailed))
        }
    }

    /// Fresh-install path: runs the committed baseline instead of the historical
    /// chain, writes the full `_migrations` metadata (downs included) as
    /// `to_latest` would, and sets `user_version`, all in one transaction so a
    /// failure leaves the empty database behind.
    fn install_baseline(&self, conn: &mut Connection) -> DbResult<OpenVerdict> {
        let count = self.count();
        // SQLite ignores a `foreign_keys` change inside a transaction, so set it
        // on the connection before `transaction()`.
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        let tx = conn.transaction()?;

        let statements = executable_statements(BASELINE_DUMP);
        tx.execute_batch(&statements.join("\n"))?;
        for seed in HISTORICAL_SEED_DATA {
            tx.execute_batch(seed)?;
        }

        tx.execute_batch(CREATE_MIGRATIONS_TABLE)?;
        self.backfill_applied(&tx, count)?;
        tx.pragma_update(None, "user_version", count)?;

        tx.commit()?;
        tracing::info!(
            "fresh install: executed baseline.sql ({count} migrations) instead of replaying the chain"
        );
        Ok(OpenVerdict::Proceed)
    }

    /// Builds this binary's schema at `version` in memory from its own ups and
    /// dumps it: what a down-run result must match.
    fn reference_schema(&self, version: i32) -> DbResult<String> {
        let conn = Connection::open_in_memory()?;
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        for v in 1..=version {
            conn.execute_batch(self.migrations[(v - 1) as usize].up_sql)?;
        }
        dump_schema(&conn)
    }
}

/// sha256 (hex) of `bytes`, the hash [`MigrationSet::checksum`] uses. Public
/// so `new_migration` computes frozen checksums the same way.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Creates the `_migrations` bookkeeping table if it does not already exist.
fn ensure_migrations_table(conn: &Connection) -> DbResult<()> {
    conn.execute_batch(CREATE_MIGRATIONS_TABLE)?;
    Ok(())
}

/// Reads `PRAGMA user_version`, defaulting to 0.
fn read_user_version(conn: &Connection) -> DbResult<i32> {
    Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?)
}

/// True when a table named `name` exists.
fn table_exists(conn: &Connection, name: &str) -> DbResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

/// What `_migrations` records for the versions in `(above, upto]`.
enum RecordedRange {
    /// At least one version has no row.
    Unrecorded,
    /// Every version has a row and every one is additive.
    Additive,
    /// Every version has a row and at least one is not additive.
    Breaking,
}

fn recorded_range(conn: &Connection, above: i32, upto: i32) -> DbResult<RecordedRange> {
    let rows = if table_exists(conn, "_migrations")? {
        ahead_rows(conn, above, upto)?
    } else {
        Vec::new()
    };
    let present: HashSet<i32> = rows.iter().map(|(v, _, _)| *v).collect();
    if ((above + 1)..=upto).any(|v| !present.contains(&v)) {
        return Ok(RecordedRange::Unrecorded);
    }
    if rows
        .iter()
        .all(|(_, kind, _)| MigrationKind::parse(kind) == Some(MigrationKind::Additive))
    {
        return Ok(RecordedRange::Additive);
    }
    Ok(RecordedRange::Breaking)
}

/// True when every version in `(above, upto]` has a `_migrations` row and every
/// one is additive: a build carrying `above` migrations runs on that database
/// untouched. Reads only.
pub fn recorded_range_is_additive(conn: &Connection, above: i32, upto: i32) -> DbResult<bool> {
    Ok(matches!(
        recorded_range(conn, above, upto)?,
        RecordedRange::Additive
    ))
}

/// `_migrations` rows for versions in `(count, user_version]`, newest first,
/// as `(version, kind, down_sql)`.
///
/// Bounded by `user_version`, which counts what was applied. A torn file-level
/// restore can leave rows the schema never received; undoing one would apply an
/// inverse to a schema without its forward half, and a data-only down would
/// still pass the schema check.
fn ahead_rows(
    conn: &Connection,
    count: i32,
    user_version: i32,
) -> DbResult<Vec<(i32, String, Option<String>)>> {
    let mut stmt = conn.prepare(
        "SELECT version, kind, down_sql FROM _migrations
         WHERE version > ?1 AND version <= ?2
         ORDER BY version DESC",
    )?;
    let rows = stmt.query_map([count, user_version], |row| {
        Ok((
            row.get::<_, i32>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Logs `_migrations` rows above `user_version`: recorded but never applied
/// to this schema (see [`ahead_rows`]), so their downs are never run.
fn warn_stale_ahead(conn: &Connection) -> DbResult<()> {
    let user_version = read_user_version(conn)?;
    let stale_ahead = {
        let mut stmt = conn
            .prepare("SELECT version FROM _migrations WHERE version > ?1 ORDER BY version DESC")?;
        let rows = stmt.query_map([user_version], |row| row.get::<_, i32>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if !stale_ahead.is_empty() {
        tracing::warn!(
            "ignoring _migrations row(s) {stale_ahead:?} above user_version {user_version}: \
             recorded but never applied to this schema, so their downs are not run"
        );
    }
    Ok(())
}

/// True when `sqlite_master` has no rows: a database no binary has touched.
/// Not the legacy `_prisma_migrations` case of `user_version = 0` with tables.
fn sqlite_master_is_empty(conn: &Connection) -> DbResult<bool> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master", [], |row| row.get(0))?;
    Ok(count == 0)
}

/// Removes the snapshot of a down-run that did not commit. A snapshot that
/// cannot be removed is only logged: it is removed after the next clean start.
fn discard_snapshot(snapshot_path: &Path) {
    match std::fs::remove_file(snapshot_path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => tracing::warn!(
            "could not remove the pre-downgrade snapshot at {}: {e}",
            snapshot_path.display()
        ),
    }
}

/// The pre-downgrade snapshot path beside the database file: `<stem>.pre-downgrade.db`
/// (so the runtime `gdl_conf.db` yields `gdl_conf.pre-downgrade.db`).
pub fn snapshot_path_for(db_path: &Path) -> PathBuf {
    let stem = db_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("gdl_conf");
    db_path.with_file_name(format!("{stem}.pre-downgrade.db"))
}

/// Current unix time in milliseconds, the unit of `applied_at` and every other
/// datetime column.
fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
