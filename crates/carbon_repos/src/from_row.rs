//! Name-based row mapping for repository row structs.
//!
//! `#[derive(FromRow)]` (in `carbon_macro`) generates a `from_row` that reads
//! each column by name and a `COLUMNS` constant the schema checker reads.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeClass {
    Integer,
    Real,
    Text,
    Blob,
    DateTime,
    Bool,
}

#[derive(Debug, Clone, Copy)]
pub struct ColumnSpec {
    pub name: &'static str,
    pub ty: TypeClass,
    pub nullable: bool,
    /// True when nullability was declared with `#[nullable(...)]` instead of
    /// coming from `Option<T>`. The nullability lint trusts it and skips the source
    /// column; this is how expression and aggregate columns opt out.
    pub explicit_nullable: bool,
}

pub trait FromRow: Sized {
    const COLUMNS: &'static [ColumnSpec];
    fn from_row(row: &rusqlite::Row<'_>) -> Result<Self, rusqlite::Error>;
}
