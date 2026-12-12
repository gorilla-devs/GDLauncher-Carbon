//! Compile-time query registry.
//!
//! For each entry, the `queries!` macro emits a sync `{name}_conn(conn, …)` fn
//! and an async `{name}(db, …)` wrapper that picks the pool, plus a `QUERIES`
//! const describing every query (name, SQL, params and, for row-returning
//! queries, the expected columns) for the schema checker.

use crate::from_row::ColumnSpec;

/// Read/write class of a registered statement, taken at compile time from its
/// leading SQL verb (see [`class_of`]). Picks the pool and lets the checker
/// confirm a `Read` query never writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryClass {
    /// `SELECT`/`WITH`: the read-only pool.
    Read,
    /// Everything else (`INSERT`/`UPDATE`/`DELETE`/`REPLACE`/…): the writer.
    Write,
}

#[derive(Debug, Clone, Copy)]
pub struct QueryCheck {
    pub name: &'static str,
    pub sql: &'static str,
    pub params: &'static [&'static str],
    pub columns: Option<&'static [ColumnSpec]>,
    /// Read/write class, from the leading verb of `sql` via [`class_of`].
    pub class: QueryClass,
    /// Whether the generated async wrapper uses the writer (`usize`/`execute`
    /// arm) rather than the read pool. Kept apart from `class` so the checker
    /// can catch a row-returning write that would fail on the read-only pool.
    pub routes_write: bool,
}

/// Escape hatch for runtime-assembled SQL. Exempt from the static checker;
/// every construction site must have a dedicated execution test.
pub struct DynamicQuery {
    pub sql: String,
    pub params: Vec<(&'static str, Box<dyn rusqlite::types::ToSql + Send>)>,
}

impl DynamicQuery {
    /// Executes the runtime-assembled write. Takes `&impl WriteAccess` so it only
    /// runs through a write guard; the SQL is prepared through the guard's `raw()`.
    pub fn execute(
        &self,
        conn: &impl crate::db_exec::WriteAccess,
    ) -> Result<usize, rusqlite::Error> {
        let mut st = conn.raw().prepare(&self.sql)?;
        let bound: Vec<(&str, &dyn rusqlite::types::ToSql)> = self
            .params
            .iter()
            .map(|(n, v)| (*n, v.as_ref() as &dyn rusqlite::types::ToSql))
            .collect();
        st.execute(&bound[..])
    }

    /// Reads a single scalar from column 0, like the `i64` arm of `queries!`.
    /// Needs only read access.
    pub fn query_scalar_i64(
        &self,
        conn: &impl crate::db_exec::ReadAccess,
    ) -> Result<i64, rusqlite::Error> {
        let mut st = conn.raw().prepare(&self.sql)?;
        let bound: Vec<(&str, &dyn rusqlite::types::ToSql)> = self
            .params
            .iter()
            .map(|(n, v)| (*n, v.as_ref() as &dyn rusqlite::types::ToSql))
            .collect();
        st.query_row(&bound[..], |r| r.get(0))
    }
}

/// True when the leading verb of `sql` is not `SELECT`/`WITH`, i.e. it writes
/// and goes to the writer. A write taken for a read would fail on the
/// read-only pool, so anything unclear counts as a write. `const` so
/// [`class_of`] can fill [`QueryCheck::class`] at compile time.
pub const fn is_write_sql(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0;
    // Skip leading ASCII whitespace.
    while i < bytes.len() {
        let c = bytes[i];
        if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
            i += 1;
        } else {
            break;
        }
    }
    let start = i;
    // Read the leading ASCII-alphabetic word.
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_alphabetic() {
            i += 1;
        } else {
            break;
        }
    }
    let len = i - start;
    !(region_eq_ignore_case(bytes, start, len, b"SELECT")
        || region_eq_ignore_case(bytes, start, len, b"WITH"))
}

/// Case-insensitive ASCII comparison of `bytes[start..start+len]` with `kw`,
/// usable in `const` context.
const fn region_eq_ignore_case(bytes: &[u8], start: usize, len: usize, kw: &[u8]) -> bool {
    if len != kw.len() {
        return false;
    }
    let mut j = 0;
    while j < len {
        if bytes[start + j].to_ascii_uppercase() != kw[j].to_ascii_uppercase() {
            return false;
        }
        j += 1;
    }
    true
}

/// Classifies a statement by its leading SQL verb. `const` so the `queries!`
/// macro and hand-written `QueryCheck`s can fill [`QueryCheck::class`] at
/// compile time.
pub const fn class_of(sql: &str) -> QueryClass {
    if is_write_sql(sql) {
        QueryClass::Write
    } else {
        QueryClass::Read
    }
}

/// Converts a borrowed query argument (as the sync `{name}_conn` fn takes it)
/// into an owned `Send + 'static` value that can move into the executor
/// closure: `&str → String`, `&[u8] → Vec<u8>`, `Option<&T> → Option<Owned>`,
/// and `Copy` scalars to themselves. A trait because macro_rules cannot branch
/// on a `:ty` fragment.
pub trait IntoOwnedArg {
    type Owned: OwnedArg + Send + 'static;
    fn into_owned_arg(self) -> Self::Owned;
}

/// The owned side of [`IntoOwnedArg`]: borrows the owned value back into the
/// shape the sync `{name}_conn` fn takes (`String → &str`, `Vec<u8> → &[u8]`,
/// `Option<String> → Option<&str>`, `Copy` scalars by value).
pub trait OwnedArg {
    type Borrowed<'a>
    where
        Self: 'a;
    fn borrow_arg(&self) -> Self::Borrowed<'_>;
}

impl IntoOwnedArg for &str {
    type Owned = String;
    fn into_owned_arg(self) -> String {
        self.to_owned()
    }
}
impl OwnedArg for String {
    type Borrowed<'a> = &'a str;
    fn borrow_arg(&self) -> &str {
        self.as_str()
    }
}

impl IntoOwnedArg for &[u8] {
    type Owned = Vec<u8>;
    fn into_owned_arg(self) -> Vec<u8> {
        self.to_vec()
    }
}
impl OwnedArg for Vec<u8> {
    type Borrowed<'a> = &'a [u8];
    fn borrow_arg(&self) -> &[u8] {
        self.as_slice()
    }
}

impl IntoOwnedArg for Option<&str> {
    type Owned = Option<String>;
    fn into_owned_arg(self) -> Option<String> {
        self.map(|s| s.to_owned())
    }
}
impl OwnedArg for Option<String> {
    type Borrowed<'a> = Option<&'a str>;
    fn borrow_arg(&self) -> Option<&str> {
        self.as_deref()
    }
}

impl IntoOwnedArg for Option<&[u8]> {
    type Owned = Option<Vec<u8>>;
    fn into_owned_arg(self) -> Option<Vec<u8>> {
        self.map(|s| s.to_vec())
    }
}
impl OwnedArg for Option<Vec<u8>> {
    type Borrowed<'a> = Option<&'a [u8]>;
    fn borrow_arg(&self) -> Option<&[u8]> {
        self.as_deref()
    }
}

/// Owned mapping for `Copy` scalars: the value itself, borrowed back as a
/// copy. `$t` must be `Copy + Send + 'static`.
macro_rules! copy_owned_arg {
    ($($t:ty),* $(,)?) => { $(
        impl IntoOwnedArg for $t {
            type Owned = $t;
            fn into_owned_arg(self) -> $t { self }
        }
        impl OwnedArg for $t {
            type Borrowed<'a> = $t;
            fn borrow_arg(&self) -> $t { *self }
        }
    )* };
}
copy_owned_arg!(
    i32,
    i64,
    bool,
    crate::dbtypes::DbDateTime,
    Option<i32>,
    Option<i64>,
    Option<bool>,
    Option<crate::dbtypes::DbDateTime>,
);

/// Emits, for each query, a sync `{name}_conn(conn, …)` fn and an async
/// `{name}(db, …)` wrapper, plus a `QUERIES` const covering them all.
///
/// The return type picks how `{name}_conn` runs: `Option<R>` →
/// `query_row(...).optional()`; `Vec<R>` → `query_map` and collect; `usize` →
/// `execute`; `i64` → `query_row` reading column 0; a bare `R` → `query_row`
/// via `FromRow`. Params bind by name (`:arg`). The async wrapper runs on
/// `db.write` for the `usize` arm and `db.read` otherwise.
#[macro_export]
macro_rules! queries {
    // Every query consumed: emit the collected registry.
    (@munch [ $($acc:tt)* ]) => {
        pub const QUERIES: &[$crate::registry::QueryCheck] = &[ $($acc)* ];
    };

    // Option<Row> → query_row(...).optional()
    (@munch [ $($acc:tt)* ]
        $(#[$doc:meta])* fn $name:ident( $($arg:ident : $aty:ty),* $(,)? ) -> Option<$row:ty> = $sql:literal ;
        $($rest:tt)*
    ) => {
        $crate::paste::paste! {
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub fn [<$name _conn>](conn: &impl $crate::db_exec::ReadAccess, $($arg : $aty),*) -> Result<Option<$row>, rusqlite::Error> {
                use rusqlite::OptionalExtension;
                let mut st = $crate::db_exec::ReadAccess::prepare_cached(conn, $sql)?;
                st.query_row(&[ $( (concat!(":", stringify!($arg)), &$arg as &dyn rusqlite::ToSql) ),* ] as &[(&str, &dyn rusqlite::ToSql)],
                             <$row as $crate::from_row::FromRow>::from_row)
                  .optional()
            }
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub async fn $name(db: &$crate::db_exec::Db, $($arg : $aty),*) -> $crate::db_error::DbResult<Option<$row>> {
                $crate::__queries_route!(read, db, Option<$row>, [<$name _conn>], $($arg),*)
            }
        }
        $crate::queries!(@munch [ $($acc)* $crate::registry::QueryCheck {
            name: stringify!($name),
            sql: $sql,
            params: &[ $( concat!(":", stringify!($arg)) ),* ],
            columns: Some(<$row as $crate::from_row::FromRow>::COLUMNS),
            class: $crate::registry::class_of($sql),
            routes_write: false,
        }, ] $($rest)*);
    };

    // Vec<Row> → query_map + collect
    (@munch [ $($acc:tt)* ]
        $(#[$doc:meta])* fn $name:ident( $($arg:ident : $aty:ty),* $(,)? ) -> Vec<$row:ty> = $sql:literal ;
        $($rest:tt)*
    ) => {
        $crate::paste::paste! {
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub fn [<$name _conn>](conn: &impl $crate::db_exec::ReadAccess, $($arg : $aty),*) -> Result<Vec<$row>, rusqlite::Error> {
                let mut st = $crate::db_exec::ReadAccess::prepare_cached(conn, $sql)?;
                let rows = st.query_map(&[ $( (concat!(":", stringify!($arg)), &$arg as &dyn rusqlite::ToSql) ),* ] as &[(&str, &dyn rusqlite::ToSql)],
                                        <$row as $crate::from_row::FromRow>::from_row)?;
                rows.collect()
            }
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub async fn $name(db: &$crate::db_exec::Db, $($arg : $aty),*) -> $crate::db_error::DbResult<Vec<$row>> {
                $crate::__queries_route!(read, db, Vec<$row>, [<$name _conn>], $($arg),*)
            }
        }
        $crate::queries!(@munch [ $($acc)* $crate::registry::QueryCheck {
            name: stringify!($name),
            sql: $sql,
            params: &[ $( concat!(":", stringify!($arg)) ),* ],
            columns: Some(<$row as $crate::from_row::FromRow>::COLUMNS),
            class: $crate::registry::class_of($sql),
            routes_write: false,
        }, ] $($rest)*);
    };

    // usize → execute
    (@munch [ $($acc:tt)* ]
        $(#[$doc:meta])* fn $name:ident( $($arg:ident : $aty:ty),* $(,)? ) -> usize = $sql:literal ;
        $($rest:tt)*
    ) => {
        $crate::paste::paste! {
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub fn [<$name _conn>](conn: &impl $crate::db_exec::WriteAccess, $($arg : $aty),*) -> Result<usize, rusqlite::Error> {
                let mut st = $crate::db_exec::ReadAccess::prepare_cached(conn, $sql)?;
                st.execute(&[ $( (concat!(":", stringify!($arg)), &$arg as &dyn rusqlite::ToSql) ),* ] as &[(&str, &dyn rusqlite::ToSql)])
            }
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub async fn $name(db: &$crate::db_exec::Db, $($arg : $aty),*) -> $crate::db_error::DbResult<usize> {
                $crate::__queries_route!(write, db, usize, [<$name _conn>], $($arg),*)
            }
        }
        $crate::queries!(@munch [ $($acc)* $crate::registry::QueryCheck {
            name: stringify!($name),
            sql: $sql,
            params: &[ $( concat!(":", stringify!($arg)) ),* ],
            columns: None,
            class: $crate::registry::class_of($sql),
            routes_write: true,
        }, ] $($rest)*);
    };

    // i64 → query_row scalar. Matched before the bare-Row arm so `i64` is
    // not asked to implement `FromRow`.
    (@munch [ $($acc:tt)* ]
        $(#[$doc:meta])* fn $name:ident( $($arg:ident : $aty:ty),* $(,)? ) -> i64 = $sql:literal ;
        $($rest:tt)*
    ) => {
        $crate::paste::paste! {
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub fn [<$name _conn>](conn: &impl $crate::db_exec::ReadAccess, $($arg : $aty),*) -> Result<i64, rusqlite::Error> {
                let mut st = $crate::db_exec::ReadAccess::prepare_cached(conn, $sql)?;
                st.query_row(&[ $( (concat!(":", stringify!($arg)), &$arg as &dyn rusqlite::ToSql) ),* ] as &[(&str, &dyn rusqlite::ToSql)],
                             |r| r.get(0))
            }
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub async fn $name(db: &$crate::db_exec::Db, $($arg : $aty),*) -> $crate::db_error::DbResult<i64> {
                $crate::__queries_route!(read, db, i64, [<$name _conn>], $($arg),*)
            }
        }
        $crate::queries!(@munch [ $($acc)* $crate::registry::QueryCheck {
            name: stringify!($name),
            sql: $sql,
            params: &[ $( concat!(":", stringify!($arg)) ),* ],
            columns: None,
            class: $crate::registry::class_of($sql),
            routes_write: false,
        }, ] $($rest)*);
    };

    // Bare Row → query_row
    (@munch [ $($acc:tt)* ]
        $(#[$doc:meta])* fn $name:ident( $($arg:ident : $aty:ty),* $(,)? ) -> $row:ty = $sql:literal ;
        $($rest:tt)*
    ) => {
        $crate::paste::paste! {
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub fn [<$name _conn>](conn: &impl $crate::db_exec::ReadAccess, $($arg : $aty),*) -> Result<$row, rusqlite::Error> {
                let mut st = $crate::db_exec::ReadAccess::prepare_cached(conn, $sql)?;
                st.query_row(&[ $( (concat!(":", stringify!($arg)), &$arg as &dyn rusqlite::ToSql) ),* ] as &[(&str, &dyn rusqlite::ToSql)],
                             <$row as $crate::from_row::FromRow>::from_row)
            }
            $(#[$doc])*
            #[allow(clippy::too_many_arguments)]
            pub async fn $name(db: &$crate::db_exec::Db, $($arg : $aty),*) -> $crate::db_error::DbResult<$row> {
                $crate::__queries_route!(read, db, $row, [<$name _conn>], $($arg),*)
            }
        }
        $crate::queries!(@munch [ $($acc)* $crate::registry::QueryCheck {
            name: stringify!($name),
            sql: $sql,
            params: &[ $( concat!(":", stringify!($arg)) ),* ],
            columns: Some(<$row as $crate::from_row::FromRow>::COLUMNS),
            class: $crate::registry::class_of($sql),
            routes_write: false,
        }, ] $($rest)*);
    };

    // Entry point: start the muncher with an empty accumulator.
    ( $($body:tt)+ ) => {
        $crate::queries!(@munch [] $($body)+);
    };
}

/// Wrapper body shared by every async arm of `queries!`: make each arg owned,
/// move them into a `'static` executor closure that calls `$conn_fn`, and run
/// it on the pool named by the leading `read`/`write` selector. Read closures
/// get a `ReadGuard`, write closures a `WriteGuard`.
#[macro_export]
#[doc(hidden)]
macro_rules! __queries_route {
    (read, $db:ident, $ret:ty, $conn_fn:ident, $($arg:ident),* $(,)?) => {{
        $( let $arg = $crate::registry::IntoOwnedArg::into_owned_arg($arg); )*
        $db.read(move |__guard| -> $crate::db_error::DbResult<$ret> {
            ::std::result::Result::Ok(
                $conn_fn(&__guard, $( $crate::registry::OwnedArg::borrow_arg(&$arg) ),*)?
            )
        }).await
    }};
    (write, $db:ident, $ret:ty, $conn_fn:ident, $($arg:ident),* $(,)?) => {{
        $( let $arg = $crate::registry::IntoOwnedArg::into_owned_arg($arg); )*
        $db.write(move |__guard| -> $crate::db_error::DbResult<$ret> {
            ::std::result::Result::Ok(
                $conn_fn(&__guard, $( $crate::registry::OwnedArg::borrow_arg(&$arg) ),*)?
            )
        }).await
    }};
}
