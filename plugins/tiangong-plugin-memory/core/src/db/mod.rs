//! SQLite 元数据库。

mod schema;
pub(crate) mod sqlite;

pub(crate) use sqlite::MemoryDb;
