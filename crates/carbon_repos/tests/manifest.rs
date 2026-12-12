//! Tests for the derived migration kind and for down-migration data loss,
//! including planted failures for a wrong kind and a wrong `data_down`.

use carbon_repos::compat::MigrationKind;
use carbon_repos::downgen::generate_down;
use carbon_repos::manifest::{
    DataDown, VerifyError, derive_kind, seeded_lost_fields, verify_data_down, verify_kind,
};
use std::collections::BTreeSet;

const BASE: &str = "CREATE TABLE \"A\" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT);\
     CREATE TABLE \"B\" (id INTEGER PRIMARY KEY, aid INTEGER, label TEXT);\
     CREATE INDEX \"idx_b_aid\" ON \"B\" (aid);";

fn fields(items: &[&str]) -> BTreeSet<String> {
    items.iter().map(|s| s.to_string()).collect()
}

// ------------------------------------------------------------------------
// Kind derivation
// ------------------------------------------------------------------------

#[test]
fn new_table_is_additive() {
    let kind = derive_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, v TEXT);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

#[test]
fn nullable_column_add_is_additive() {
    let kind = derive_kind(&[BASE], "ALTER TABLE \"A\" ADD COLUMN age INTEGER;").unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

#[test]
fn non_unique_index_on_existing_table_is_additive() {
    // A non-unique index does not reject any write, so it overlays cleanly.
    let kind = derive_kind(&[BASE], "CREATE INDEX \"idx_a_name\" ON \"A\" (name);").unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

#[test]
fn new_table_with_a_unique_index_is_additive() {
    // The unique index is on a brand-new table an old binary never writes.
    let up = "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, slug TEXT);\
              CREATE UNIQUE INDEX \"idx_c_slug\" ON \"C\" (slug);";
    assert_eq!(derive_kind(&[BASE], up).unwrap(), MigrationKind::Additive);
}

#[test]
fn new_table_with_restricting_fk_to_existing_table_is_breaking() {
    // RESTRICT on a new child table rejects the old binary's DELETE of the
    // existing parent, which `Additive` promises never happens.
    let kind = derive_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, aid INTEGER NOT NULL, \
         CONSTRAINT \"c_aid_fkey\" FOREIGN KEY (aid) REFERENCES \"A\" (id) ON DELETE RESTRICT);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Breaking);
}

#[test]
fn new_table_with_default_no_action_fk_to_existing_table_is_breaking() {
    // Omitting ON DELETE leaves NO ACTION, which rejects the parent delete just
    // as RESTRICT does at the point the statement completes.
    let kind = derive_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, aid INTEGER NOT NULL, \
         CONSTRAINT \"c_aid_fkey\" FOREIGN KEY (aid) REFERENCES \"A\" (id));",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Breaking);
}

#[test]
fn restricting_fk_with_case_variant_parent_is_breaking() {
    // SQLite names are case-insensitive, and `PRAGMA foreign_key_list` reports
    // the parent as written in REFERENCES: `instance` is the table `Instance`.
    let prev = "CREATE TABLE \"Instance\" (id INTEGER PRIMARY KEY);";
    let kind = derive_kind(
        &[prev],
        "CREATE TABLE \"C\" (i INTEGER REFERENCES instance(id) ON DELETE RESTRICT);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Breaking);
}

#[test]
fn trigger_with_case_variant_table_is_breaking() {
    // `sqlite_master.tbl_name` keeps the trigger's `ON` spelling as written,
    // so `ON instance` must still match the table `Instance`.
    let prev = "CREATE TABLE \"Instance\" (id INTEGER PRIMARY KEY);";
    let up = "CREATE TRIGGER \"trg_probe\" AFTER INSERT ON instance BEGIN SELECT 1; END;";
    assert_eq!(derive_kind(&[prev], up).unwrap(), MigrationKind::Breaking);
}

#[test]
fn restricting_on_update_alone_does_not_make_a_new_table_breaking() {
    // Only ON DELETE counts. ON UPDATE guards a synthetic primary key nothing
    // updates, and SQLite reports an omitted clause as NO ACTION, so honouring
    // it would make nearly every foreign key breaking.
    let kind = derive_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, aid INTEGER NOT NULL, \
         CONSTRAINT \"c_aid_fkey\" FOREIGN KEY (aid) REFERENCES \"A\" (id) \
         ON UPDATE RESTRICT ON DELETE CASCADE);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

#[test]
fn new_table_with_cascade_fk_to_existing_table_is_additive() {
    for action in ["CASCADE"] {
        let up = format!(
            "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, aid INTEGER, \
             CONSTRAINT \"c_aid_fkey\" FOREIGN KEY (aid) REFERENCES \"A\" (id) ON DELETE {action});"
        );
        let kind = derive_kind(&[BASE], &up).unwrap();
        assert_eq!(kind, MigrationKind::Additive, "ON DELETE {action}");
    }
}

#[test]
fn new_table_with_fk_to_another_new_table_is_additive() {
    // Both tables are invisible to the old binary, so no constraint can reject
    // a write it is capable of making.
    let kind = derive_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY); \
         CREATE TABLE \"D\" (id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, \
         CONSTRAINT \"d_cid_fkey\" FOREIGN KEY (cid) REFERENCES \"C\" (id) ON DELETE RESTRICT);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

#[test]
fn not_null_column_on_existing_table_is_breaking() {
    let kind = derive_kind(
        &[BASE],
        "ALTER TABLE \"A\" ADD COLUMN flag INTEGER NOT NULL DEFAULT 0;",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Breaking);
}

#[test]
fn unique_index_on_existing_column_is_breaking() {
    // An addition that diffs as additive but can reject an old binary's
    // duplicate write.
    let kind = derive_kind(
        &[BASE],
        "CREATE UNIQUE INDEX \"idx_a_name\" ON \"A\" (name);",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Breaking);
}

#[test]
fn unique_column_add_on_existing_table_is_breaking() {
    // A unique index on a new column of an existing table is breaking even
    // though it is a column addition.
    let up = "ALTER TABLE \"A\" ADD COLUMN slug TEXT;\
              CREATE UNIQUE INDEX \"idx_a_slug\" ON \"A\" (slug);";
    assert_eq!(derive_kind(&[BASE], up).unwrap(), MigrationKind::Breaking);
}

#[test]
fn trigger_on_existing_table_is_breaking() {
    let up = "CREATE TRIGGER \"trg_a\" AFTER INSERT ON \"A\" \
              BEGIN UPDATE \"B\" SET label = 'x' WHERE aid = NEW.id; END;";
    assert_eq!(derive_kind(&[BASE], up).unwrap(), MigrationKind::Breaking);
}

#[test]
fn dropped_table_is_breaking() {
    assert_eq!(
        derive_kind(&[BASE], "DROP INDEX \"idx_b_aid\"; DROP TABLE \"B\";").unwrap(),
        MigrationKind::Breaking
    );
}

#[test]
fn dropped_column_via_rebuild_is_breaking() {
    let up = "CREATE TABLE \"A_new\" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\
              INSERT INTO \"A_new\" (id, name) SELECT id, name FROM \"A\";\
              DROP TABLE \"A\";\
              ALTER TABLE \"A_new\" RENAME TO \"A\";";
    assert_eq!(derive_kind(&[BASE], up).unwrap(), MigrationKind::Breaking);
}

#[test]
fn dml_on_existing_table_is_breaking() {
    assert_eq!(
        derive_kind(&[BASE], "UPDATE \"A\" SET note = 'x';").unwrap(),
        MigrationKind::Breaking
    );
}

#[test]
fn dropped_index_is_breaking() {
    assert_eq!(
        derive_kind(&[BASE], "DROP INDEX \"idx_b_aid\";").unwrap(),
        MigrationKind::Breaking
    );
}

// ------------------------------------------------------------------------
// declared == derived, both directions
// ------------------------------------------------------------------------

#[test]
fn verify_kind_accepts_matching_declaration() {
    verify_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY);",
        MigrationKind::Additive,
    )
    .unwrap();
    verify_kind(&[BASE], "DROP TABLE \"B\";", MigrationKind::Breaking).unwrap();
}

#[test]
fn verify_kind_rejects_additive_labeled_breaking() {
    // Too conservative a label fails too: the declared kind must equal the
    // derived one.
    let err = verify_kind(
        &[BASE],
        "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY);",
        MigrationKind::Breaking,
    )
    .unwrap_err();
    assert!(matches!(err, VerifyError::KindMismatch { .. }), "{err}");
}

#[test]
fn verify_kind_rejects_breaking_labeled_additive() {
    let err = verify_kind(
        &[BASE],
        "CREATE UNIQUE INDEX \"idx_a_name\" ON \"A\" (name);",
        MigrationKind::Additive,
    )
    .unwrap_err();
    assert!(matches!(err, VerifyError::KindMismatch { .. }), "{err}");
}

// ------------------------------------------------------------------------
// DataDown parsing
// ------------------------------------------------------------------------

#[test]
fn data_down_parses_full_and_partial() {
    assert_eq!(DataDown::parse("full").unwrap(), DataDown::Full);
    assert_eq!(
        DataDown::parse("partial:A.name,A.note").unwrap(),
        DataDown::Partial(fields(&["A.name", "A.note"]))
    );
    assert!(DataDown::parse("partial:").is_err());
    assert!(DataDown::parse("bogus").is_err());
}

// ------------------------------------------------------------------------
// Seeded boundary-value round-trip
// ------------------------------------------------------------------------

#[test]
fn additive_column_add_loses_nothing() {
    // The generated down drops the new nullable column; no old field is lost.
    let up = "ALTER TABLE \"A\" ADD COLUMN age INTEGER;";
    let down = generate_down(&[BASE], up).unwrap();
    assert!(seeded_lost_fields(&[BASE], up, &down).unwrap().is_empty());
    verify_data_down(&[BASE], up, &down, "full").unwrap();
}

#[test]
fn new_table_migration_loses_nothing() {
    let up = "CREATE TABLE \"C\" (id INTEGER PRIMARY KEY, v TEXT);";
    let down = generate_down(&[BASE], up).unwrap();
    assert!(seeded_lost_fields(&[BASE], up, &down).unwrap().is_empty());
}

#[test]
fn column_drop_loses_exactly_that_column() {
    // The up drops A.note through a rebuild and the down recreates it empty,
    // so only A.note is lost.
    let up = "CREATE TABLE \"A_new\" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\
              INSERT INTO \"A_new\" (id, name) SELECT id, name FROM \"A\";\
              DROP TABLE \"A\";\
              ALTER TABLE \"A_new\" RENAME TO \"A\";";
    let down = generate_down(&[BASE], up).unwrap();
    let lost = seeded_lost_fields(&[BASE], up, &down).unwrap();
    assert_eq!(lost, fields(&["A.note"]), "only A.note is lost");

    // Declared full → fails; declared partial:A.note → passes.
    assert!(verify_data_down(&[BASE], up, &down, "full").is_err());
    verify_data_down(&[BASE], up, &down, "partial:A.note").unwrap();
}

#[test]
fn dml_transform_without_inverse_is_lossy() {
    // The up overwrites A.note for every row; the down (empty) cannot restore
    // the prior values, so A.note is lost.
    let up = "UPDATE \"A\" SET note = 'overwritten';";
    let down = ""; // no inverse DML
    let lost = seeded_lost_fields(&[BASE], up, down).unwrap();
    assert!(
        lost.contains("A.note"),
        "note overwrite must be detected: {lost:?}"
    );
    assert!(verify_data_down(&[BASE], up, down, "full").is_err());
}

#[test]
fn dml_transform_with_inverse_down_round_trips_losslessly() {
    // Up appends a marker to a TEXT field and down strips it, which reverses
    // every seeded value. (Integer `*2 / 2` would overflow at i64::MAX/MIN.)
    let prev = "CREATE TABLE \"N\" (id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
    let up = "UPDATE \"N\" SET v = v || '<<';";
    let down = "UPDATE \"N\" SET v = substr(v, 1, length(v) - 2);";
    let lost = seeded_lost_fields(&[prev], up, down).unwrap();
    assert!(
        lost.is_empty(),
        "reversible transform must lose nothing: {lost:?}"
    );
    verify_data_down(&[prev], up, down, "full").unwrap();
}

#[test]
fn dropped_integer_and_blob_columns_are_both_detected_lost() {
    // Loss detection compares every value type, not just text.
    let prev = "CREATE TABLE \"T\" (id INTEGER PRIMARY KEY, n INTEGER, b BLOB);";
    let up = "CREATE TABLE \"T_new\" (id INTEGER PRIMARY KEY);\
              INSERT INTO \"T_new\" (id) SELECT id FROM \"T\";\
              DROP TABLE \"T\";\
              ALTER TABLE \"T_new\" RENAME TO \"T\";";
    let down = generate_down(&[prev], up).unwrap();
    let lost = seeded_lost_fields(&[prev], up, &down).unwrap();
    assert_eq!(
        lost,
        fields(&["T.b", "T.n"]),
        "both non-id columns are lost: {lost:?}"
    );
}

// ------------------------------------------------------------------------
// Planted-failure self-tests
// ------------------------------------------------------------------------

#[test]
fn planted_mislabeled_kind_fails() {
    // CENSUS-SELFTEST: manifest.kind-derivation
    // A breaking migration declared additive must be caught.
    let up = "CREATE UNIQUE INDEX \"idx_a_name\" ON \"A\" (name);";
    assert!(
        verify_kind(&[BASE], up, MigrationKind::Additive).is_err(),
        "a breaking migration labeled additive must fail the gate"
    );
}

#[test]
fn planted_undeclared_lossy_drop_fails() {
    // CENSUS-SELFTEST: manifest.data-down-undeclared-lost
    // Dropping an old column and declaring the down lossless must be caught.
    let up = "CREATE TABLE \"A_new\" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\
              INSERT INTO \"A_new\" (id, name) SELECT id, name FROM \"A\";\
              DROP TABLE \"A\";\
              ALTER TABLE \"A_new\" RENAME TO \"A\";";
    let down = generate_down(&[BASE], up).unwrap();
    let err = verify_data_down(&[BASE], up, &down, "full").unwrap_err();
    match err {
        VerifyError::DataDownMismatch { missing, .. } => {
            assert!(
                missing.contains("A.note"),
                "undeclared lost field must be reported: {missing:?}"
            );
        }
        other => panic!("expected DataDownMismatch, got {other}"),
    }
}

#[test]
fn planted_stale_partial_declaration_fails() {
    // CENSUS-SELFTEST: manifest.data-down-stale-declared
    // A lossless migration that declares a partial loss must be caught as
    // stale.
    let up = "ALTER TABLE \"A\" ADD COLUMN age INTEGER;";
    let down = generate_down(&[BASE], up).unwrap();
    let err = verify_data_down(&[BASE], up, &down, "partial:A.name").unwrap_err();
    match err {
        VerifyError::DataDownMismatch { stale, .. } => {
            assert!(
                stale.contains("A.name"),
                "stale declared field must be reported: {stale:?}"
            );
        }
        other => panic!("expected DataDownMismatch, got {other}"),
    }
}

// ------------------------------------------------------------------------
// Real committed schema, against the shipped DDL
// ------------------------------------------------------------------------

#[test]
fn seeds_and_round_trips_the_real_schema_losslessly_under_a_noop() {
    // Seeding the full schema (composite keys, foreign keys, blobs, datetimes)
    // must work, and a no-op up/down must lose nothing.
    let (set, _n) = carbon_repos::get_migrations();
    let prev: Vec<&str> = set.migrations.iter().map(|d| d.up_sql).collect();
    let lost = seeded_lost_fields(&prev, "", "").unwrap();
    assert!(
        lost.is_empty(),
        "a no-op over the real schema must lose nothing: {lost:?}"
    );
}

#[test]
fn derives_additive_for_a_nullable_add_on_the_real_schema() {
    let (set, _n) = carbon_repos::get_migrations();
    let prev: Vec<&str> = set.migrations.iter().map(|d| d.up_sql).collect();
    let kind = derive_kind(
        &prev,
        "ALTER TABLE \"Server\" ADD COLUMN experimentalFlag TEXT;",
    )
    .unwrap();
    assert_eq!(kind, MigrationKind::Additive);
}

// ------------------------------------------------------------------------
// Whole-list enforcement over get_migrations()
// ------------------------------------------------------------------------

#[test]
fn every_post_floor_migration_matches_its_declared_metadata() {
    // Every migration with a stored down must declare the derived kind and
    // `data_down`. Older migrations have no down and are skipped.
    let (set, _n) = carbon_repos::get_migrations();
    for (i, def) in set.migrations.iter().enumerate() {
        let Some(down) = def.down_sql else { continue };
        let prev: Vec<&str> = set.migrations[..i].iter().map(|d| d.up_sql).collect();
        verify_kind(&prev, def.up_sql, def.kind)
            .unwrap_or_else(|e| panic!("migration {} kind: {e}", def.name));
        verify_data_down(&prev, def.up_sql, down, def.data_down)
            .unwrap_or_else(|e| panic!("migration {} data_down: {e}", def.name));
    }
}

#[test]
fn a_down_that_lowercases_text_is_reported_lossy() {
    // Only a mixed-case ASCII seed value can expose a down that changes case:
    // `lower()` leaves every other seeded string as it is.
    let prev = "CREATE TABLE \"N\" (id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
    let lost = seeded_lost_fields(&[prev], "", "UPDATE \"N\" SET v = lower(v);").unwrap();
    assert!(
        lost.contains("N.v"),
        "a down that lowercases a mixed-case seeded value must be reported lossy: {lost:?}"
    );
}

#[test]
fn a_down_that_only_preserves_integer_datetimes_is_reported_lossy_for_text_ones() {
    // `DbDateTime` stores epoch-millis integers, but older rows can hold a
    // TEXT datetime, so the seeder must seed one: this down only changes TEXT.
    let prev = "CREATE TABLE \"D\" (id INTEGER PRIMARY KEY, v DATETIME NOT NULL);";
    let down = "UPDATE \"D\" SET v = CASE WHEN typeof(v) = 'text' THEN 0 ELSE v END;";
    let lost = seeded_lost_fields(&[prev], "", down).unwrap();
    assert!(
        lost.contains("D.v"),
        "a transform that only preserves integer-shaped datetimes must be reported lossy \
         once a TEXT-shaped datetime is also seeded: {lost:?}"
    );
}

#[test]
fn seeder_orders_and_links_a_case_variant_parent_reference() {
    // `PRAGMA foreign_key_list` reports the parent as written in REFERENCES
    // (`instance`), so the seeder must match it to `Instance` case-insensitively
    // or the NOT NULL `Child.iid` would seed NULL and fail.
    let prev = "CREATE TABLE \"Instance\" (id INTEGER PRIMARY KEY);\
                CREATE TABLE \"Child\" (id INTEGER PRIMARY KEY, \
                iid INTEGER NOT NULL REFERENCES instance(id));";
    let lost = seeded_lost_fields(&[prev], "", "").unwrap();
    assert!(
        lost.is_empty(),
        "a no-op round trip over a case-variant FK reference must lose nothing: {lost:?}"
    );
}

#[test]
fn a_down_that_loses_rows_is_reported_lossy() {
    // The down restores the shape of "B" but deletes rows. Only the seeded
    // comparison sees this; the schema round-trip compares DDL alone.
    let up = "ALTER TABLE \"B\" ADD COLUMN extra TEXT;";
    let down = "ALTER TABLE \"B\" DROP COLUMN extra; DELETE FROM \"B\" WHERE id > 0;";

    let lost = seeded_lost_fields(&[BASE], up, down).unwrap();

    assert!(
        lost.contains("B.label"),
        "a row that never came back must report its fields lost, got {lost:?}"
    );
}
