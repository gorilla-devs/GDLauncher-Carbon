# Fresh-install schema baseline

`baseline.sql` is the committed schema of the full migration chain. Two places
read it:

1. **`tests/schema_snapshot.rs`** compares it byte for byte with the normalized
   schema dump ([`carbon_repos::schema_dump::dump_schema`]) of the replayed
   migration chain, which catches changes in the bundled SQLite version.
2. **The fresh-install runner** (`MigrationSet::open` in `src/compat.rs`) turns it
   into executable DDL (`schema_dump::executable_statements`) and runs it in one
   transaction instead of replaying every migration, when it opens a database
   with an empty `sqlite_master`.

Both read the same file, so nothing has to be kept in sync by hand.
`tests/baseline.rs` checks that the baseline path and the chain path end with
the same schema, `_migrations` metadata and (empty) data.

## Format

One line per `sqlite_master` row: `type|name|tbl_name|sql`, whitespace-
normalized, ordered by `(type, name)`, the same as `dump_schema`'s output.
SQLite's implicit auto-indexes (created by a table's own `PRIMARY KEY` /
`UNIQUE` constraint) have an empty `sql` field and are not run.

## Regenerating

The `new_migration` tool rewrites it each time it generates or verifies a new
migration's `down.sql`, so it always includes the newest migration. To
regenerate it by hand from the current chain:

```bash
cargo test -p carbon_repos --test schema_snapshot -- --ignored generate_snapshot
```
