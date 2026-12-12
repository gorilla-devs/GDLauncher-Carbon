//! Every enforcement rule in the data layer needs a test that feeds it a bad
//! input. A rule's code carries a `// CENSUS-RULE: <id>` marker and each such
//! test a `// CENSUS-SELFTEST: <id>` marker. This checks that the rule markers
//! equal [`EXPECTED_RULES`] and that rules and self-tests name each other.

use std::collections::BTreeSet;

const RULE_MARKER: &str = "CENSUS-RULE:";
const SELFTEST_MARKER: &str = "CENSUS-SELFTEST:";

/// Source files scanned for `CENSUS-RULE` markers. The foreign-key sweep in
/// `fk.rs` has its own tests and is not covered here.
const RULE_SOURCE_FILES: &[&str] = &[
    "src/backup.rs",
    "src/checker.rs",
    "src/compat.rs",
    "src/downgen.rs",
    "src/manifest.rs",
];

/// Every enforcement rule in the data layer. It must equal the `CENSUS-RULE`
/// markers in the source, so adding or removing a rule means editing this list.
const EXPECTED_RULES: &[&str] = &[
    // Query checker structural checks (checker.rs / check_module).
    "checker.prepare",
    "checker.declared-param-present",
    "checker.undeclared-param",
    "checker.positional-param",
    "checker.result-column-present",
    "checker.duplicate-result-column",
    // Query checker authorizer-driven lints.
    "checker.freshness",
    "checker.nullability-nullable-source",
    "checker.nullability-expression-origin",
    "checker.nullability-outer-join-widening",
    "checker.query-plan-full-scan",
    "checker.handwritten-sql-registered",
    "checker.insert-datetime-explicit",
    "checker.sql-ascii-leading",
    "checker.read-class-no-writes",
    "checker.routing-matches-class",
    // Bidirectional runner verifier + refusals (compat.rs).
    "compat.diverged-checksum",
    "compat.backwards-missing-metadata",
    "compat.downgrade-corrupt-down",
    "compat.downgrade-schema-mismatch",
    "compat.downgrade-breaking-no-down",
    "compat.downgrade-snapshot-unwritable",
    // Channel backups: when one is taken and which one is offered (backup.rs).
    "backup.only-before-going-forward",
    "backup.keep-better-existing",
    "backup.usable-without-undo",
    "backup.none-after-restore",
    // Removing an account from the backups: which files are rewritten,
    // left alone or deleted (backup.rs).
    "backup.removal-rewrites-holder",
    "backup.removal-leaves-others-alone",
    "backup.removal-deletes-unrewritable",
    // Migration generator down derivation (downgen.rs).
    "downgen.round-trip",
    "downgen.rename-flag",
    "downgen.dml-flag",
    // Migration generator metadata derivation (manifest.rs).
    "manifest.kind-derivation",
    "manifest.data-down-undeclared-lost",
    "manifest.data-down-stale-declared",
];

/// Skipped when scanning `tests/`, so the literals below are not read as
/// markers.
const CENSUS_FILE: &str = "self_test_census.rs";

/// Returns the id after each `<marker>` in `text`: the first word that
/// follows it on the line.
fn extract_ids(marker: &str, text: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for line in text.lines() {
        if let Some(pos) = line.find(marker) {
            let rest = line[pos + marker.len()..].trim();
            if let Some(id) = rest.split_whitespace().next() {
                if !id.is_empty() {
                    ids.push(id.to_string());
                }
            }
        }
    }
    ids
}

/// Rule ids marked in [`RULE_SOURCE_FILES`].
fn source_rule_ids() -> BTreeSet<String> {
    let root = env!("CARGO_MANIFEST_DIR");
    let mut ids = BTreeSet::new();
    for rel in RULE_SOURCE_FILES {
        let path = format!("{root}/{rel}");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("census could not read rule source {path}: {e}"));
        for id in extract_ids(RULE_MARKER, &text) {
            ids.insert(id);
        }
    }
    ids
}

/// Self-test ids marked in every `tests/*.rs` file except this one.
fn selftest_ids() -> BTreeSet<String> {
    let tests_dir = format!("{}/tests", env!("CARGO_MANIFEST_DIR"));
    let mut ids = BTreeSet::new();
    for entry in std::fs::read_dir(&tests_dir)
        .unwrap_or_else(|e| panic!("census could not read {tests_dir}: {e}"))
    {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == CENSUS_FILE || !name.ends_with(".rs") {
            continue;
        }
        let text = std::fs::read_to_string(entry.path()).unwrap();
        for id in extract_ids(SELFTEST_MARKER, &text) {
            ids.insert(id);
        }
    }
    ids
}

/// Rules in `rules` with no self-test in `covered`.
fn uncovered_rules(rules: &BTreeSet<String>, covered: &BTreeSet<String>) -> BTreeSet<String> {
    rules.difference(covered).cloned().collect()
}

/// Self-test markers naming a rule that does not exist.
fn orphan_selftests(rules: &BTreeSet<String>, covered: &BTreeSet<String>) -> BTreeSet<String> {
    covered.difference(rules).cloned().collect()
}

#[test]
fn every_enforcement_rule_has_a_self_test_marker() {
    let rules = source_rule_ids();
    let covered = selftest_ids();

    // A wrong path would find nothing and pass every check below.
    assert!(
        !rules.is_empty(),
        "census found no CENSUS-RULE markers — the source scan is misconfigured"
    );

    let expected: BTreeSet<String> = EXPECTED_RULES.iter().map(|s| s.to_string()).collect();
    assert_eq!(
        rules,
        expected,
        "the set of CENSUS-RULE markers drifted from EXPECTED_RULES.\n\
         In source but not documented: {:?}\n\
         Documented but not in source: {:?}\n\
         Update EXPECTED_RULES (and add a planted-failure self-test for any new rule).",
        rules.difference(&expected).collect::<Vec<_>>(),
        expected.difference(&rules).collect::<Vec<_>>(),
    );

    let uncovered = uncovered_rules(&rules, &covered);
    assert!(
        uncovered.is_empty(),
        "these enforcement rules have no self-test marker \
         (add a `// CENSUS-SELFTEST: <id>` test that proves the rule flags a violation): {uncovered:?}"
    );

    let orphans = orphan_selftests(&rules, &covered);
    assert!(
        orphans.is_empty(),
        "these CENSUS-SELFTEST markers name rules with no matching CENSUS-RULE \
         (typo, or a rule was removed without its self-test): {orphans:?}"
    );
}

// The matching logic above, on synthetic inputs.

fn set(items: &[&str]) -> BTreeSet<String> {
    items.iter().map(|s| s.to_string()).collect()
}

#[test]
fn census_logic_flags_an_uncovered_rule() {
    let rules = set(&["a.covered", "b.uncovered"]);
    let covered = set(&["a.covered"]);
    assert_eq!(uncovered_rules(&rules, &covered), set(&["b.uncovered"]));
}

#[test]
fn census_logic_passes_when_every_rule_is_covered() {
    let rules = set(&["a.one", "b.two"]);
    let covered = set(&["a.one", "b.two", "extra.but.also.an.orphan"]);
    assert!(uncovered_rules(&rules, &covered).is_empty());
}

#[test]
fn census_logic_flags_an_orphan_self_test() {
    let rules = set(&["a.one"]);
    let covered = set(&["a.one", "ghost.rule"]);
    assert_eq!(orphan_selftests(&rules, &covered), set(&["ghost.rule"]));
}

#[test]
fn census_extractor_reads_marker_ids_from_comment_lines() {
    let text = "    // CENSUS-RULE: some.rule\n\
                let x = 1; // CENSUS-SELFTEST: some.rule extra words ignored\n\
                no marker here\n";
    assert_eq!(
        extract_ids(RULE_MARKER, text),
        vec!["some.rule".to_string()]
    );
    assert_eq!(
        extract_ids(SELFTEST_MARKER, text),
        vec!["some.rule".to_string()]
    );
}
