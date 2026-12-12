//! Foreign-key enablement sweep: databases from older versions ran with foreign
//! keys off and may hold orphan rows. [`sweep_and_decide`] repairs every edge in
//! [`EDGES`] (only cache tables lose rows) and turns foreign keys on when the
//! check is clean; otherwise the session runs with them off.

use crate::db_error::DbResult;
use rusqlite::{Connection, OptionalExtension, Transaction};
use tracing::{error, warn};

/// The least-destructive repair an edge's parent/child relationship permits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepairClass {
    /// Regenerable cache child row: delete the orphan.
    CacheDelete,
    /// Declared `ON DELETE SET NULL` edge: null the dangling reference, never
    /// delete the row (a `JavaProfile`, the `AppConfiguration` singleton).
    SetNull,
    /// User-data child pointing at a group: move it to the default group
    /// (created if needed), never delete the `Instance` or `Server`.
    ReassignDefaultGroup,
}

/// One foreign-key edge in the migrated schema, with its repair class.
#[derive(Debug, Clone, Copy)]
pub struct FkEdge {
    /// Child (referencing) table.
    pub child: &'static str,
    /// Child columns holding the reference (>1 for composite FKs).
    pub child_cols: &'static [&'static str],
    /// Parent (referenced) table.
    pub parent: &'static str,
    /// Parent columns referenced, positionally paired with `child_cols`.
    pub parent_cols: &'static [&'static str],
    pub class: RepairClass,
}

/// Every FK edge of the latest migrated schema, in repair order: reassigns and
/// null-fixes first so `Instance`/`Server` rows survive for their file caches,
/// then first-level cache deletes before the image caches under them, so a
/// grandchild orphaned by a delete is caught in the same pass.
pub const EDGES: &[FkEdge] = &[
    // User-data child → group: reassign first so the rows survive for the
    // file-cache edges below.
    FkEdge {
        child: "Instance",
        child_cols: &["groupId"],
        parent: "InstanceGroup",
        parent_cols: &["id"],
        class: RepairClass::ReassignDefaultGroup,
    },
    FkEdge {
        child: "Server",
        child_cols: &["groupId"],
        parent: "ServerGroup",
        parent_cols: &["id"],
        class: RepairClass::ReassignDefaultGroup,
    },
    // Declared SET NULL edges.
    FkEdge {
        child: "JavaProfile",
        child_cols: &["javaId"],
        parent: "Java",
        parent_cols: &["id"],
        class: RepairClass::SetNull,
    },
    FkEdge {
        child: "AppConfiguration",
        child_cols: &["activeAccountUuid"],
        parent: "Account",
        parent_cols: &["uuid"],
        class: RepairClass::SetNull,
    },
    // First-level cache/derived children.
    FkEdge {
        child: "CurseForgeModCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModrinthModCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModrinthUpdateCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "LocalModImageCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModFileCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModFileCache",
        child_cols: &["instanceId"],
        parent: "Instance",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ServerModFileCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ServerModFileCache",
        child_cols: &["serverId"],
        parent: "Server",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "WorldDatapackCache",
        child_cols: &["metadataId"],
        parent: "ModMetadata",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "WorldDatapackCache",
        child_cols: &["instanceId"],
        parent: "Instance",
        parent_cols: &["id"],
        class: RepairClass::CacheDelete,
    },
    // Image caches hanging off the mod caches above.
    FkEdge {
        child: "CurseForgeModImageCache",
        child_cols: &["metadataId"],
        parent: "CurseForgeModCache",
        parent_cols: &["metadataId"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModrinthModImageCache",
        child_cols: &["metadataId"],
        parent: "ModrinthModCache",
        parent_cols: &["metadataId"],
        class: RepairClass::CacheDelete,
    },
    // Modpack image caches (composite FKs).
    FkEdge {
        child: "CurseForgeModpackImageCache",
        child_cols: &["projectId", "fileId"],
        parent: "CurseForgeModpackCache",
        parent_cols: &["projectId", "fileId"],
        class: RepairClass::CacheDelete,
    },
    FkEdge {
        child: "ModrinthModpackImageCache",
        child_cols: &["projectId", "versionId"],
        parent: "ModrinthModpackCache",
        parent_cols: &["projectId", "versionId"],
        class: RepairClass::CacheDelete,
    },
];

/// A single row reported by `PRAGMA foreign_key_check`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Violation {
    /// Child table containing the offending row.
    pub table: String,
    /// Rowid of the offending row (`None` for WITHOUT ROWID tables).
    pub rowid: Option<i64>,
    /// Parent table the missing reference points at.
    pub parent: String,
    /// Index of the failing FK within the child table (`foreign_key_list.id`).
    pub fkid: i64,
}

/// Outcome of the sweep, deciding whether the runtime pools enable FKs.
#[derive(Debug)]
pub enum SweepOutcome {
    /// `foreign_key_check` is clean, before or after repair: open with FKs on.
    Enabled,
    /// Violations remain after repair: open with FKs off for this session
    /// (repairs still committed). `violations` are the remaining rows.
    DisabledFallback { violations: Vec<Violation> },
}

/// Runs `PRAGMA foreign_key_check`, collecting every reported violation.
fn foreign_key_check(conn: &Connection) -> rusqlite::Result<Vec<Violation>> {
    let mut st = conn.prepare("PRAGMA foreign_key_check")?;
    let rows = st.query_map([], |r| {
        Ok(Violation {
            table: r.get(0)?,
            rowid: r.get(1)?,
            parent: r.get(2)?,
            fkid: r.get(3)?,
        })
    })?;
    rows.collect()
}

/// `<a> AND <b> AND ...` over the given fragments.
fn join_and(parts: impl IntoIterator<Item = String>) -> String {
    parts.into_iter().collect::<Vec<_>>().join(" AND ")
}

/// `NOT EXISTS (SELECT 1 FROM parent p WHERE p.pc = child.cc AND ...)` for one
/// edge: child columns all non-null and no matching parent.
fn orphan_predicate(edge: &FkEdge) -> String {
    let not_null = join_and(
        edge.child_cols
            .iter()
            .map(|c| format!("\"{}\".\"{}\" IS NOT NULL", edge.child, c)),
    );
    let join = join_and(
        edge.child_cols
            .iter()
            .zip(edge.parent_cols.iter())
            .map(|(cc, pc)| format!("p.\"{}\" = \"{}\".\"{}\"", pc, edge.child, cc)),
    );
    format!(
        "{not_null} AND NOT EXISTS (SELECT 1 FROM \"{parent}\" p WHERE {join})",
        not_null = not_null,
        parent = edge.parent,
        join = join,
    )
}

/// Number of orphaned rows for `edge` in the current transaction state.
fn count_orphans(tx: &Transaction, edge: &FkEdge) -> rusqlite::Result<i64> {
    let sql = format!(
        "SELECT COUNT(*) FROM \"{child}\" WHERE {pred}",
        child = edge.child,
        pred = orphan_predicate(edge),
    );
    tx.query_row(&sql, [], |r| r.get(0))
}

/// Returns the id of a usable default group for `config_col`/`group_table`,
/// creating a `"localize➽default"` group (and pointing the config row at it)
/// if none exists, the same way the app gets or creates its default group.
fn get_or_create_default_group(
    tx: &Transaction,
    group_table: &str,
    config_col: &str,
) -> rusqlite::Result<i64> {
    // Existing default from config, if it still points at a real group.
    let existing: Option<i64> = tx
        .query_row(
            &format!(
                "SELECT ac.\"{col}\" FROM AppConfiguration ac
                 WHERE ac.id = 0 AND ac.\"{col}\" IS NOT NULL
                   AND EXISTS (SELECT 1 FROM \"{grp}\" g WHERE g.id = ac.\"{col}\")",
                col = config_col,
                grp = group_table,
            ),
            [],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }

    // Otherwise the first existing group (matches the app's fallback), if any.
    let first: Option<i64> = tx
        .query_row(
            &format!(
                "SELECT id FROM \"{grp}\" ORDER BY groupIndex ASC, id ASC LIMIT 1",
                grp = group_table,
            ),
            [],
            |r| r.get(0),
        )
        .optional()?;
    let id = match first {
        Some(id) => id,
        None => {
            tx.execute(
                &format!(
                    "INSERT INTO \"{grp}\" (name, groupIndex, libraryPosition)
                     VALUES ('localize➽default', 0, NULL)",
                    grp = group_table,
                ),
                [],
            )?;
            tx.last_insert_rowid()
        }
    };

    // Point the singleton config row at the chosen group (a database with
    // orphaned instances always has that row).
    tx.execute(
        &format!(
            "UPDATE AppConfiguration SET \"{col}\" = ?1 WHERE id = 0",
            col = config_col
        ),
        [id],
    )?;
    Ok(id)
}

/// Applies the repair for one implicated edge in the current transaction.
fn apply_repair(tx: &Transaction, edge: &FkEdge) -> rusqlite::Result<usize> {
    let pred = orphan_predicate(edge);
    match edge.class {
        RepairClass::CacheDelete => tx.execute(
            &format!(
                "DELETE FROM \"{child}\" WHERE {pred}",
                child = edge.child,
                pred = pred
            ),
            [],
        ),
        RepairClass::SetNull => {
            // All SET NULL edges in this schema are single-column.
            let col = edge.child_cols[0];
            tx.execute(
                &format!(
                    "UPDATE \"{child}\" SET \"{col}\" = NULL WHERE {pred}",
                    child = edge.child,
                    col = col,
                    pred = pred,
                ),
                [],
            )
        }
        RepairClass::ReassignDefaultGroup => {
            // Create the default group only when something is orphaned.
            if count_orphans(tx, edge)? == 0 {
                return Ok(0);
            }
            let config_col = default_group_config(edge.parent);
            let default_id = get_or_create_default_group(tx, edge.parent, config_col)?;
            let col = edge.child_cols[0];
            tx.execute(
                &format!(
                    "UPDATE \"{child}\" SET \"{col}\" = ?1 WHERE {pred}",
                    child = edge.child,
                    col = col,
                    pred = pred,
                ),
                [default_id],
            )
        }
    }
}

/// Maps a group parent table to its singleton-config default column.
fn default_group_config(group_table: &str) -> &'static str {
    match group_table {
        "InstanceGroup" => "defaultInstanceGroup",
        "ServerGroup" => "defaultServerGroup",
        other => unreachable!("no default-group config column for parent {other}"),
    }
}

/// Runs the FK sweep and decides whether the runtime enables foreign keys.
/// Repairs always commit (each is valid on its own); only the pragma decision
/// depends on the second check.
pub fn sweep_and_decide(conn: &mut Connection) -> DbResult<SweepOutcome> {
    let violations = foreign_key_check(conn)?;
    if violations.is_empty() {
        return Ok(SweepOutcome::Enabled);
    }

    for v in &violations {
        warn!(
            table = %v.table,
            rowid = ?v.rowid,
            parent = %v.parent,
            fkid = v.fkid,
            "foreign key violation before repair sweep",
        );
    }

    // Repair every edge in parent-first order. Clean edges are no-ops, so
    // running the whole list is safe, and it catches grandchildren orphaned
    // mid-pass (a cache delete can orphan the image cache under it, whose
    // edge was clean at check time).
    let tx = conn.transaction()?;
    for edge in EDGES {
        apply_repair(&tx, edge)?;
    }
    tx.commit()?;

    let remaining = foreign_key_check(conn)?;
    if remaining.is_empty() {
        Ok(SweepOutcome::Enabled)
    } else {
        for v in &remaining {
            error!(
                table = %v.table,
                rowid = ?v.rowid,
                parent = %v.parent,
                fkid = v.fkid,
                "foreign key violation survived repair sweep; disabling FK enforcement for this session",
            );
        }
        Ok(SweepOutcome::DisabledFallback {
            violations: remaining,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = Connection::open(dir.path().join("t.db")).unwrap();
        let (m, _n) = crate::get_migrations();
        m.to_latest(&mut conn).unwrap();
        // Sweep and repair run with FKs off, as on the migration
        // connection, so repair deletes do not cascade.
        conn.pragma_update(None, "foreign_keys", &"OFF").unwrap();
        (dir, conn)
    }

    fn fk_violations(conn: &Connection) -> usize {
        foreign_key_check(conn).unwrap().len()
    }

    /// Turning enforcement on reports zero violations, so the runtime pools
    /// could open with FKs on.
    fn assert_fk_on_consistent(conn: &Connection) {
        conn.pragma_update(None, "foreign_keys", &"ON").unwrap();
        assert_eq!(
            fk_violations(conn),
            0,
            "DB must be FK-consistent after the sweep"
        );
        conn.pragma_update(None, "foreign_keys", &"OFF").unwrap();
    }

    #[test]
    fn clean_db_enables_without_repair() {
        let (_d, mut conn) = migrated();
        assert_eq!(fk_violations(&conn), 0);
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
    }

    #[test]
    fn orphan_modrinth_update_context_is_deleted_healthy_context_survives() {
        let (_d, mut conn) = migrated();
        conn.execute("INSERT INTO ModMetadata (id, murmur2, name, sha512, sha1, modloaders) VALUES ('healthy', 1, 'fixture', zeroblob(64), zeroblob(20), '')", []).unwrap();
        conn.execute("INSERT INTO ModrinthUpdateCache VALUES ('healthy', 'fabric-1.21', 'healthy-paths', 123)", []).unwrap();
        conn.execute("INSERT INTO ModrinthUpdateCache VALUES ('missing-parent', 'fabric-1.21', 'orphan-paths', 456)", []).unwrap();
        assert_eq!(fk_violations(&conn), 1);
        let outcome = sweep_and_decide(&mut conn).unwrap();
        assert!(
            matches!(outcome, SweepOutcome::Enabled),
            "known regenerable context must repair: {outcome:?}"
        );
        let contexts: Vec<(String, String, String, i64)> = conn
            .prepare("SELECT metadataId, context, updatePaths, cachedAt FROM ModrinthUpdateCache")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            contexts,
            vec![(
                "healthy".into(),
                "fabric-1.21".into(),
                "healthy-paths".into(),
                123
            )]
        );
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn healthy_modrinth_update_contexts_are_unchanged() {
        let (_d, mut conn) = migrated();
        conn.execute("INSERT INTO ModMetadata (id, murmur2, sha512, sha1, modloaders) VALUES ('healthy', 1, zeroblob(64), zeroblob(20), '')", []).unwrap();
        conn.execute("INSERT INTO ModrinthUpdateCache VALUES ('healthy', 'fabric-1.21', 'paths-one', 123), ('healthy', 'forge-1.21', 'paths-two', 456)", []).unwrap();
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let contexts: Vec<(String, String, i64)> = conn
            .prepare(
                "SELECT context, updatePaths, cachedAt FROM ModrinthUpdateCache ORDER BY context",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            contexts,
            vec![
                ("fabric-1.21".into(), "paths-one".into(), 123),
                ("forge-1.21".into(), "paths-two".into(), 456)
            ]
        );
        assert_fk_on_consistent(&conn);
    }

    /// Every `(child table, parent table, child column)` foreign key the schema
    /// declares, from `pragma_foreign_key_list` over every user table.
    fn schema_fk_triples(conn: &Connection) -> Vec<(String, String, String)> {
        let tables: Vec<String> = {
            let mut st = conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' \
                     AND name NOT LIKE 'sqlite_%' \
                     AND name NOT IN ('_migrations', '_prisma_migrations')",
                )
                .unwrap();
            let rows = st.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };

        let mut triples = Vec::new();
        for table in &tables {
            let mut st = conn
                .prepare(&format!("PRAGMA foreign_key_list('{table}')"))
                .unwrap();
            let cols: Vec<String> = st
                .column_names()
                .into_iter()
                .map(|s| s.to_string())
                .collect();
            let ti = |n: &str| cols.iter().position(|c| c == n).unwrap();
            let mut rows = st.query([]).unwrap();
            while let Some(r) = rows.next().unwrap() {
                let parent: String = r.get(ti("table")).unwrap();
                let from: String = r.get(ti("from")).unwrap();
                triples.push((table.clone(), parent, from));
            }
        }
        triples
    }

    #[test]
    fn edge_list_matches_schema() {
        // `EDGES` must equal the set of foreign keys the schema declares, in both
        // directions: a new FK the sweep never repairs, or an edge the schema no
        // longer has, both fail.
        let (_d, conn) = migrated();
        let schema = schema_fk_triples(&conn);

        // Forward: every encoded edge exists in the live schema.
        for edge in EDGES {
            let found = schema.iter().any(|(child, parent, from)| {
                child == edge.child
                    && parent == edge.parent
                    && edge.child_cols.contains(&from.as_str())
            });
            assert!(found, "encoded edge {edge:?} not present in live schema");
        }

        // Reverse: every foreign key in the live schema is in EDGES.
        for (child, parent, from) in &schema {
            let encoded = EDGES.iter().any(|edge| {
                edge.child == child
                    && edge.parent == parent
                    && edge.child_cols.contains(&from.as_str())
            });
            assert!(
                encoded,
                "schema foreign key {child}.{from} -> {parent} is not encoded in EDGES; \
                 add it (with its repair class) so the sweep covers it",
            );
        }
    }

    #[test]
    fn dangling_mod_file_cache_instance_is_deleted() {
        let (_d, mut conn) = migrated();
        // ModFileCache row referencing a non-existent instance and metadata.
        conn.execute(
            "INSERT INTO ModFileCache (id, instanceId, filename, filesize, enabled, metadataId)
             VALUES ('mfc1', 999, 'a.jar', 1, 0, 'meta-missing')",
            [],
        )
        .unwrap();
        assert!(fk_violations(&conn) > 0);
        let outcome = sweep_and_decide(&mut conn).unwrap();
        assert!(matches!(outcome, SweepOutcome::Enabled), "got {outcome:?}");
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ModFileCache WHERE id = 'mfc1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "orphaned cache row must be deleted");
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn dangling_java_profile_is_nulled_not_deleted() {
        let (_d, mut conn) = migrated();
        conn.execute(
            "INSERT INTO JavaProfile (name, isSystemProfile, javaId) VALUES ('p', 0, 'ghost-java')",
            [],
        )
        .unwrap();
        assert!(fk_violations(&conn) > 0);
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let java_id: Option<String> = conn
            .query_row("SELECT javaId FROM JavaProfile WHERE name = 'p'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(java_id, None, "javaId must be nulled");
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM JavaProfile WHERE name = 'p'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "the profile itself must survive");
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn dangling_app_config_active_account_is_nulled() {
        let (_d, mut conn) = migrated();
        crate::repos::app_configuration::insert_app_configuration_conn(
            &crate::db_exec::WriteGuard::new(&mut conn),
            "stable",
            2048,
            None,
        )
        .unwrap();
        conn.execute(
            "UPDATE AppConfiguration SET activeAccountUuid = 'no-such-account' WHERE id = 0",
            [],
        )
        .unwrap();
        assert!(fk_violations(&conn) > 0);
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let active: Option<String> = conn
            .query_row(
                "SELECT activeAccountUuid FROM AppConfiguration WHERE id = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, None);
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn instance_with_dead_group_is_reassigned_to_default() {
        let (_d, mut conn) = migrated();
        crate::repos::app_configuration::insert_app_configuration_conn(
            &crate::db_exec::WriteGuard::new(&mut conn),
            "stable",
            2048,
            None,
        )
        .unwrap();
        // A real default group the config points at.
        let def = crate::repos::instance::insert_group_conn(
            &crate::db_exec::WriteGuard::new(&mut conn),
            "localize➽default",
            0,
            None,
        )
        .unwrap();
        conn.execute(
            "UPDATE AppConfiguration SET defaultInstanceGroup = ?1 WHERE id = 0",
            [def],
        )
        .unwrap();
        // An instance in a group that does not exist.
        conn.execute(
            "INSERT INTO Instance (name, shortpath, \"index\", groupId) VALUES ('i', 'sp', 0, 424242)",
            [],
        )
        .unwrap();
        assert!(fk_violations(&conn) > 0);
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let gid: i64 = conn
            .query_row(
                "SELECT groupId FROM Instance WHERE shortpath = 'sp'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(gid, def, "instance must be reassigned to the default group");
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn dead_group_reassign_creates_default_when_absent() {
        let (_d, mut conn) = migrated();
        crate::repos::app_configuration::insert_app_configuration_conn(
            &crate::db_exec::WriteGuard::new(&mut conn),
            "stable",
            2048,
            None,
        )
        .unwrap();
        // No group at all; instance points at a missing one.
        conn.execute(
            "INSERT INTO Instance (name, shortpath, \"index\", groupId) VALUES ('i', 'sp', 0, 5)",
            [],
        )
        .unwrap();
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        // A default group was created and the instance points at it.
        let gid: i64 = conn
            .query_row(
                "SELECT groupId FROM Instance WHERE shortpath = 'sp'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let name: String = conn
            .query_row("SELECT name FROM InstanceGroup WHERE id = ?1", [gid], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "localize➽default");
        let cfg: Option<i64> = conn
            .query_row(
                "SELECT defaultInstanceGroup FROM AppConfiguration WHERE id = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cfg, Some(gid));
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn clean_group_edge_does_not_create_spurious_default_group() {
        // A cache violation triggers the sweep, but no instance or server is
        // orphaned, so no default group is created.
        let (_d, mut conn) = migrated();
        conn.execute(
            "INSERT INTO CurseForgeModCache (metadataId, murmur2, projectId, fileId, name, version, urlslug, summary, authors, releaseType, updatePaths, cachedAt)
             VALUES ('ghost', 0, 1, 1, 'n', '1', 's', 'x', 'a', 1, '', 0)",
            [],
        )
        .unwrap();
        let groups_before: i64 = conn
            .query_row("SELECT COUNT(*) FROM InstanceGroup", [], |r| r.get(0))
            .unwrap();
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let groups_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM InstanceGroup", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            groups_before, groups_after,
            "no default group should be created"
        );
    }

    #[test]
    fn cascade_chain_metadata_to_image_cache_repaired_in_one_pass() {
        // ModMetadata missing → CurseForgeModCache orphan → its image cache is a
        // grandchild that only becomes orphaned once the mod cache is deleted.
        // The parent-first edge order must catch both in one sweep.
        let (_d, mut conn) = migrated();
        conn.execute(
            "INSERT INTO CurseForgeModCache (metadataId, murmur2, projectId, fileId, name, version, urlslug, summary, authors, releaseType, updatePaths, cachedAt)
             VALUES ('ghost-meta', 0, 7, 1, 'n', '1', 's', 'x', 'a', 1, '', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO CurseForgeModImageCache (metadataId, url) VALUES ('ghost-meta', 'http://x')",
            [],
        )
        .unwrap();
        assert!(matches!(
            sweep_and_decide(&mut conn).unwrap(),
            SweepOutcome::Enabled
        ));
        let modc: i64 = conn
            .query_row("SELECT COUNT(*) FROM CurseForgeModCache", [], |r| r.get(0))
            .unwrap();
        let imgc: i64 = conn
            .query_row("SELECT COUNT(*) FROM CurseForgeModImageCache", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(modc, 0);
        assert_eq!(imgc, 0, "grandchild image cache must be swept too");
        assert_fk_on_consistent(&conn);
    }

    #[test]
    fn unrepairable_violation_falls_back_and_still_commits_repairs() {
        // A table with an FK the sweep does not know: its orphan cannot be
        // repaired, which forces the fallback. A repairable cache orphan next to
        // it is still fixed.
        let (_d, mut conn) = migrated();
        conn.execute_batch(
            "CREATE TABLE Widget (id INTEGER PRIMARY KEY);
             CREATE TABLE Gadget (id INTEGER PRIMARY KEY, widgetId INTEGER
                 REFERENCES Widget(id));
             INSERT INTO Gadget (id, widgetId) VALUES (1, 999);",
        )
        .unwrap();
        // A repairable cache orphan alongside the unrepairable one.
        conn.execute(
            "INSERT INTO ModFileCache (id, instanceId, filename, filesize, enabled, metadataId)
             VALUES ('mfc', 123, 'a.jar', 1, 0, 'gone')",
            [],
        )
        .unwrap();

        let outcome = sweep_and_decide(&mut conn).unwrap();
        match outcome {
            SweepOutcome::DisabledFallback { violations } => {
                assert!(
                    violations.iter().any(|v| v.table == "Gadget"),
                    "unrepairable Gadget orphan must remain: {violations:?}"
                );
            }
            other => panic!("expected fallback, got {other:?}"),
        }
        // Repairs to the known edge were still committed.
        let mfc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ModFileCache WHERE id = 'mfc'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(mfc, 0, "repairable orphan must be deleted even on fallback");
    }
}
