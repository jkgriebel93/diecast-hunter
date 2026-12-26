use std::path::{Path, PathBuf};

use directories::ProjectDirs;
use sqlx::migrate::{Migration, Migrator};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub struct Db {
    pub pool: SqlitePool,
    pub path: PathBuf,
}

impl Db {
    pub async fn open(data_dir: &Path) -> AppResult<Self> {
        tokio::fs::create_dir_all(data_dir).await?;
        let path = data_dir.join("diecast-hunter.sqlite");

        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(connect_options(&path))
            .await?;

        accept_line_ending_changes(&pool, &MIGRATOR).await?;
        MIGRATOR.run(&pool).await?;

        Ok(Self { pool, path })
    }
}

/// Let a database migrated by a build with CRLF migration files open in one
/// built with LF, and the other way round.
///
/// sqlx records a hash of each migration's raw bytes and refuses to open a
/// database whose hash differs, so line endings alone count as a modified
/// migration. Which ones a build gets depends on its checkout: files written
/// before `.gitattributes` existed stay CRLF in an old working tree, while CI
/// always checks out LF. The first release built by CI exited at startup on a
/// database created by local builds for exactly this reason.
///
/// Only a hash matching the same SQL under the other line ending is updated.
/// A migration whose SQL really changed still fails in [`Migrator::run`].
async fn accept_line_ending_changes(pool: &SqlitePool, migrator: &Migrator) -> AppResult<()> {
    let (migrated_before,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master \
         WHERE type = 'table' AND name = '_sqlx_migrations')",
    )
    .fetch_one(pool)
    .await?;
    if !migrated_before {
        return Ok(());
    }

    for migration in migrator.iter() {
        for other in line_ending_variants(migration) {
            if other.checksum == migration.checksum {
                continue;
            }
            let updated = sqlx::query(
                "UPDATE _sqlx_migrations SET checksum = ? WHERE version = ? AND checksum = ?",
            )
            .bind(migration.checksum.as_ref())
            .bind(migration.version)
            .bind(other.checksum.as_ref())
            .execute(pool)
            .await?
            .rows_affected();
            if updated > 0 {
                tracing::info!(
                    "migration {} was applied with different line endings; checksum updated",
                    migration.version
                );
            }
        }
    }
    Ok(())
}

/// `migration` with LF and with CRLF line endings, each with its own checksum.
fn line_ending_variants(migration: &Migration) -> [Migration; 2] {
    let lf = migration.sql.replace("\r\n", "\n");
    let crlf = lf.replace('\n', "\r\n");
    [lf, crlf].map(|sql| {
        Migration::new(
            migration.version,
            migration.description.clone(),
            migration.migration_type,
            sql.into(),
            migration.no_tx,
        )
    })
}

/// Split out of [`Db::open`] so the pragmas are testable without the data
/// dir / migration ceremony.
///
/// `synchronous = NORMAL` (DCH-55): under WAL, NORMAL only skips the fsync
/// on each commit, not on checkpoints, so a power cut can lose the most
/// recent transactions but can't corrupt the database. SQLite's docs
/// recommend it for WAL; the default FULL turns every autocommit statement
/// into an fsync, which is what made row-by-row sync writes cost 1.5-6 s
/// per thousand rows.
fn connect_options(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal)
}

/// Overrides where the database, logs and photos live. For tests that launch
/// the real app, which must never open the user's own data.
pub const DATA_DIR_ENV: &str = "DIECAST_HUNTER_DATA_DIR";

/// The [`DATA_DIR_ENV`] override, if one is set.
pub fn data_dir_override() -> Option<PathBuf> {
    std::env::var_os(DATA_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn default_data_dir() -> AppResult<PathBuf> {
    if let Some(dir) = data_dir_override() {
        return Ok(dir);
    }
    let dirs = ProjectDirs::from("com", "DiecastHunter", "DiecastHunter")
        .ok_or_else(|| AppError::Config("could not resolve project directory".into()))?;
    Ok(dirs.data_dir().to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// DCH-55's acceptance criterion verbatim: the connection options set
    /// synchronous=NORMAL under WAL, verified by `PRAGMA synchronous`
    /// returning 1 at runtime. A file-backed database is required — WAL
    /// silently degrades on `:memory:`.
    #[tokio::test]
    async fn synchronous_is_normal_under_wal() {
        let path = std::env::temp_dir().join(format!(
            "dch-db-test-{}-{:?}.sqlite",
            std::process::id(),
            std::thread::current().id()
        ));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(connect_options(&path))
            .await
            .expect("open temp db");

        let (journal_mode,): (String,) = sqlx::query_as("PRAGMA journal_mode")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(journal_mode.to_lowercase(), "wal");

        let (synchronous,): (i64,) = sqlx::query_as("PRAGMA synchronous")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(synchronous, 1, "1 = NORMAL");

        pool.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{}", path.display(), suffix));
        }
    }

    struct TempDataDir(PathBuf);

    impl TempDataDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("dch-db-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
    }

    impl Drop for TempDataDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn set_checksum(pool: &SqlitePool, version: i64, checksum: &[u8]) {
        let updated = sqlx::query("UPDATE _sqlx_migrations SET checksum = ? WHERE version = ?")
            .bind(checksum)
            .bind(version)
            .execute(pool)
            .await
            .unwrap()
            .rows_affected();
        assert_eq!(updated, 1);
    }

    /// Both directions, whichever line endings this checkout happens to have.
    #[tokio::test]
    async fn opens_a_database_migrated_with_other_line_endings() {
        let dir = TempDataDir::new("line-endings");
        for variant in [0, 1] {
            let db = Db::open(&dir.0).await.unwrap();
            for migration in MIGRATOR.iter() {
                let recorded = &line_ending_variants(migration)[variant];
                set_checksum(&db.pool, migration.version, &recorded.checksum).await;
            }
            db.pool.close().await;

            let db = Db::open(&dir.0)
                .await
                .expect("line endings are not a change");
            db.pool.close().await;
        }
    }

    #[tokio::test]
    async fn still_refuses_a_migration_whose_sql_changed() {
        let dir = TempDataDir::new("changed-sql");
        let db = Db::open(&dir.0).await.unwrap();
        set_checksum(&db.pool, 1, &[0; 48]).await;
        db.pool.close().await;

        let error = Db::open(&dir.0).await.err().expect("must not open");
        assert!(
            matches!(
                error,
                AppError::Migrate(sqlx::migrate::MigrateError::VersionMismatch(1))
            ),
            "{error}"
        );
    }
}
