//! Checks that `repos::all_queries()` collects the queries of every module
//! declared in `repos/mod.rs`, and that `compat_probe.rs`'s `probe_check` runs
//! every `(conn, queries)` rule in `checker.rs`.

use std::collections::BTreeSet;

fn repo_root() -> String {
    env!("CARGO_MANIFEST_DIR").to_string()
}

fn read(rel_path: &str) -> String {
    let path = format!("{}/{rel_path}", repo_root());
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("could not read {path}: {e}"))
}

/// Root module declarations, independent of visibility, formatting or comments.
fn declared_repo_modules(src: &str) -> BTreeSet<String> {
    let file = syn::parse_file(src).expect("invalid repository Rust source");
    file.items
        .into_iter()
        .filter_map(|item| match item {
            syn::Item::Mod(module) => Some(module.ident.to_string()),
            _ => None,
        })
        .collect()
}

fn unparen(mut expr: &syn::Expr) -> &syn::Expr {
    loop {
        match expr {
            syn::Expr::Paren(e) => expr = &e.expr,
            syn::Expr::Group(e) => expr = &e.expr,
            _ => return expr,
        }
    }
}

/// Modules named by a direct `all.extend(module::all_queries())` statement in
/// the root `all_queries`. Nested items, comments and strings do not count.
fn aggregated_repo_modules(src: &str) -> BTreeSet<String> {
    let file = syn::parse_file(src).expect("invalid repository Rust source");
    let mut functions = file.items.iter().filter_map(|item| match item {
        syn::Item::Fn(f) if f.sig.ident == "all_queries" => Some(f),
        _ => None,
    });
    let function = functions.next().expect("missing root all_queries function");
    assert!(
        functions.next().is_none(),
        "duplicate root all_queries function"
    );
    let mut names = BTreeSet::new();
    for statement in &function.block.stmts {
        let syn::Stmt::Expr(expr, _) = statement else {
            continue;
        };
        let syn::Expr::MethodCall(call) = unparen(expr) else {
            continue;
        };
        let syn::Expr::Path(receiver) = unparen(&call.receiver) else {
            continue;
        };
        if call.method != "extend" || !receiver.path.is_ident("all") || call.args.len() != 1 {
            continue;
        }
        let syn::Expr::Call(argument) = unparen(&call.args[0]) else {
            continue;
        };
        let syn::Expr::Path(target) = unparen(&argument.func) else {
            continue;
        };
        let segments = &target.path.segments;
        if target.qself.is_none()
            && target.path.leading_colon.is_none()
            && argument.args.is_empty()
            && segments.len() == 2
            && segments[1].ident == "all_queries"
            && segments
                .iter()
                .all(|s| matches!(s.arguments, syn::PathArguments::None))
        {
            names.insert(segments[0].ident.to_string());
        }
    }
    names
}

#[test]
fn all_queries_aggregates_every_declared_repo_module() {
    let src = read("src/repos/mod.rs");
    let declared = declared_repo_modules(&src);
    let aggregated = aggregated_repo_modules(&src);

    assert!(
        !declared.is_empty(),
        "found no root module declarations in src/repos/mod.rs — the source scan is misconfigured"
    );

    assert_eq!(
        declared,
        aggregated,
        "repos::all_queries() has drifted from repos/mod.rs's root module declarations.\n\
         Declared but not aggregated (its queries silently escape the checker): {:?}\n\
         Aggregated but not declared (a stale entry for a removed module): {:?}\n\
         Add or remove an `all.extend(<module>::all_queries());` line in \
         repos::all_queries() to match.",
        declared.difference(&aggregated).collect::<Vec<_>>(),
        aggregated.difference(&declared).collect::<Vec<_>>(),
    );
}

/// The comparison above flags a declared module that is not aggregated.
#[test]
fn module_set_comparison_flags_a_missing_module() {
    let declared: BTreeSet<String> = ["account", "instance", "server"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let aggregated: BTreeSet<String> = ["account", "instance"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_ne!(declared, aggregated);
    assert_eq!(
        declared.difference(&aggregated).collect::<Vec<_>>(),
        vec!["server"]
    );
}

/// Signature of the `checker.rs` rules that check queries against a schema,
/// which `compat_probe` must run. Source-file lints such as
/// `check_handwritten_sql` have a different signature.
const QUERY_SCHEMA_CHECKER_SIGNATURE: &str =
    "(conn: &Connection, queries: &[QueryCheck]) -> Vec<String>";

fn query_schema_checker_names() -> BTreeSet<String> {
    let src = read("src/checker.rs");
    let mut names = BTreeSet::new();
    for line in src.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("pub fn ") {
            if rest
                .replace("&mut Connection", "&Connection")
                .contains(QUERY_SCHEMA_CHECKER_SIGNATURE)
            {
                let end = rest
                    .find('(')
                    .unwrap_or_else(|| panic!("malformed checker.rs fn line: {line}"));
                names.insert(rest[..end].to_string());
            }
        }
    }
    names
}

/// Drops everything from `//` onward on each line, so a commented-out call
/// does not count as a call. These source files have no `//` in strings.
fn strip_line_comments(src: &str) -> String {
    src.lines()
        .map(|line| line.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// True when a shared or mutable connection is passed to `name` in `src` outside of a `//` comment.
fn calls_with_conn(src: &str, name: &str) -> bool {
    strip_line_comments(src)
        .replace("&mut conn", "&conn")
        .contains(&format!("{name}(&conn"))
}

#[test]
fn compat_probe_runs_every_query_schema_checker_rule() {
    let names = query_schema_checker_names();
    assert!(names.contains("check_manifests") && names.contains("check_classification"));
    assert!(
        !names.is_empty(),
        "found no (conn, queries) -> Vec<String> checker rules in src/checker.rs — \
         the source scan is misconfigured"
    );

    let probe_src = read("src/bin/compat_probe.rs");
    let missing: Vec<&String> = names
        .iter()
        .filter(|name| !calls_with_conn(&probe_src, name))
        .collect();
    assert!(
        missing.is_empty(),
        "src/bin/compat_probe.rs's probe_check does not call these checker.rs rules, so an \
         old binary's cross-version probe would miss violations a newer schema introduces: \
         {missing:?}\n\
         Add a `violations.extend({{name}}(&conn, &queries));` line for each to probe_check."
    );
}

/// The scan above flags a missing rule, including a commented-out call.
#[test]
fn checker_rule_scan_flags_a_rule_missing_from_a_caller() {
    let names: BTreeSet<String> = ["check_module", "check_manifests"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let fake_caller_src = "violations.extend(check_module(&conn, &queries));\n\
        //violations.extend(check_manifests(&conn, &queries));";
    let missing: Vec<&String> = names
        .iter()
        .filter(|name| !calls_with_conn(fake_caller_src, name))
        .collect();
    assert_eq!(
        missing,
        vec!["check_manifests"],
        "a commented-out call must be treated as missing, not as still executing"
    );
}

#[test]
fn root_module_scan_handles_rust_syntax() {
    for declaration in [
        "pub mod missing;",
        "pub mod missing; // trailing comment",
        "pub /* outer /* nested */ comment */ mod missing;",
        "pub\nmod\nmissing\n;",
        "pub   mod   missing ;",
        "#[allow(dead_code)] pub(crate) mod missing;",
        "mod missing;",
        "pub mod missing { pub mod nested; }",
    ] {
        let source = format!("{declaration}\nfn all_queries() {{ let all = Vec::new(); all }}");
        assert_eq!(
            declared_repo_modules(&source),
            BTreeSet::from(["missing".into()]),
            "{declaration}"
        );
        assert_ne!(
            declared_repo_modules(&source),
            aggregated_repo_modules(&source),
            "{declaration}"
        );
    }
}
#[test]
fn aggregation_scan_is_structural_and_scoped() {
    let source = r#"
        // pub mod comment;
        pub mod actual; // trailing
        pub mod parent { pub mod nested; fn all_queries() { all.extend(nested::all_queries()); } }
        fn unrelated() { all.extend(unrelated::all_queries()); }
        fn all_queries() {
            let text = "all.extend(string::all_queries())";
            // all.extend(comment::all_queries());
            let mut all = Vec::new();
            all /* comment */ . extend (
                actual /* comment */ :: all_queries ( )
            );
            fn inner() { all.extend(inner::all_queries()); }
            other.extend(other_receiver::all_queries());
            all.extend(parent::all_queries());
            all
        }
    "#;
    assert_eq!(
        declared_repo_modules(source),
        BTreeSet::from(["actual".into(), "parent".into()])
    );
    assert_eq!(
        aggregated_repo_modules(source),
        BTreeSet::from(["actual".into(), "parent".into()])
    );
}
#[test]
fn malformed_repo_source_is_rejected() {
    for source in [
        "pub mod broken",
        "fn all_queries( { all.extend(foo::all_queries());",
    ] {
        assert!(std::panic::catch_unwind(|| declared_repo_modules(source)).is_err());
        assert!(std::panic::catch_unwind(|| aggregated_repo_modules(source)).is_err());
    }
}
