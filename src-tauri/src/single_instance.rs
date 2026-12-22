//! One running app per user (DCH-1).
//!
//! With "keep running in the background" on, closing the window only hides
//! it, so the process is still there when the app is launched again. Nothing
//! used to check for that: every launch started a complete second app, with
//! its own tray icon, database pool and startup backfills, and a listing
//! receiver that failed because the first copy held the port.
//!
//! `tauri-plugin-single-instance` (registered in [`crate::run`]) now makes a
//! second launch show the running app's window and exit. This module holds
//! the two things the plugin doesn't decide: which launches count as the same
//! app, and what to do about copies started by a build without the lock.
//!
//! `diecast-hunter --sync` never takes the lock. The scheduled sync is meant
//! to run beside the open app, and exits when it is done.

use std::ffi::OsString;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System, Uid, UpdateKind};

/// The flag `main.rs` routes to the headless sync.
const HEADLESS_FLAG: &str = "--sync";

/// The app identifier for this launch. The plugin names its lock after it.
///
/// Release builds use the configured identifier unchanged. `tauri dev` gets
/// its own, so it can run while the installed app sits in the tray; sharing
/// the lock would make a dev launch exit and raise the installed window. A
/// data-dir override gets its own too, since it is a separate app in every
/// way that matters. The webview profile follows the identifier.
pub fn current_identifier(base: &str) -> String {
    identifier(
        base,
        tauri::is_dev(),
        crate::db::data_dir_override().as_deref(),
    )
}

pub fn identifier(base: &str, dev: bool, data_dir: Option<&Path>) -> String {
    let mut id = base.to_string();
    if dev {
        id.push_str(".dev");
    }
    if let Some(dir) = data_dir {
        let mut hasher = DefaultHasher::new();
        dir.hash(&mut hasher);
        id.push_str(&format!(".{:016x}", hasher.finish()));
    }
    id
}

/// The facts about a process that decide whether it is a leftover copy.
#[derive(Clone)]
struct Candidate {
    pid: Pid,
    exe: Option<PathBuf>,
    cmd: Vec<OsString>,
    user: Option<Uid>,
    /// Windows logon session. The lock is per session, so a copy in another
    /// session may be a current one. `None` on other platforms, where a
    /// "session" is a terminal and says nothing about this.
    session: Option<Pid>,
    started: u64,
}

impl From<&Process> for Candidate {
    fn from(p: &Process) -> Self {
        Self {
            pid: p.pid(),
            exe: p.exe().map(Path::to_path_buf),
            cmd: p.cmd().to_vec(),
            user: p.user_id().cloned(),
            session: if cfg!(windows) { p.session_id() } else { None },
            started: p.start_time(),
        }
    }
}

/// Whether `other` is an app copy left over from before the lock existed.
///
/// Anything unreadable counts as "no": ending a process we can't identify is
/// worse than leaving a stale one for the next restart.
fn is_leftover(me: &Candidate, other: &Candidate) -> bool {
    other.pid != me.pid
        && me.exe.is_some()
        && other.exe == me.exe
        && me.user.is_some()
        && other.user == me.user
        && other.session == me.session
        && other.started <= me.started
        && !other.cmd.is_empty()
        && !other.cmd.iter().any(|arg| arg == HEADLESS_FLAG)
}

/// End app copies started by a build that had no single-instance lock.
///
/// Call only while holding the lock. They are ended outright because asking
/// doesn't work: in background mode a close request just hides the window.
/// SQLite's WAL makes that as safe for the database as a crash.
pub fn end_leftover_copies() {
    let mut system = match System::new() {
        Ok(system) => system,
        Err(e) => {
            tracing::warn!("could not look for leftover app copies: {e}");
            return;
        }
    };
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always)
            .with_user(UpdateKind::Always),
    );
    let Some(me) = system
        .process(Pid::from_u32(std::process::id()))
        .map(Candidate::from)
    else {
        tracing::warn!("could not look for leftover app copies: own process not listed");
        return;
    };

    for process in system.processes().values() {
        if !is_leftover(&me, &Candidate::from(process)) {
            continue;
        }
        let pid = process.pid();
        match process.kill_and_wait() {
            Ok(_) => tracing::info!("ended leftover app copy (pid {pid})"),
            Err(e) => tracing::warn!("could not end leftover app copy (pid {pid}): {e:?}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "com.diecasthunter.app";

    fn app(pid: u32, started: u64) -> Candidate {
        Candidate {
            pid: Pid::from_u32(pid),
            exe: Some(PathBuf::from("/apps/diecast-hunter.exe")),
            cmd: vec!["diecast-hunter.exe".into()],
            // Any real uid will do; `Uid` has no portable constructor.
            user: own_uid(),
            session: Some(Pid::from_u32(1)),
            started,
        }
    }

    fn own_uid() -> Option<Uid> {
        let pid = Pid::from_u32(std::process::id());
        let mut system = System::new().unwrap();
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_user(UpdateKind::Always),
        );
        system.process(pid).and_then(|p| p.user_id().cloned())
    }

    #[test]
    fn release_builds_keep_the_configured_identifier() {
        assert_eq!(identifier(BASE, false, None), BASE);
    }

    #[test]
    fn dev_builds_and_data_dirs_are_separate_apps() {
        let a = identifier(BASE, true, Some(Path::new("a")));
        assert_eq!(identifier(BASE, true, None), "com.diecasthunter.app.dev");
        assert_eq!(a, identifier(BASE, true, Some(Path::new("a"))));
        assert_ne!(a, identifier(BASE, true, Some(Path::new("b"))));
    }

    #[test]
    fn an_older_copy_of_the_same_app_is_a_leftover() {
        assert!(is_leftover(&app(2, 100), &app(1, 50)));
    }

    #[test]
    fn the_running_process_is_not_its_own_leftover() {
        assert!(!is_leftover(&app(2, 100), &app(2, 100)));
    }

    #[test]
    fn the_scheduled_sync_is_spared() {
        let mut sync = app(1, 50);
        sync.cmd.push(HEADLESS_FLAG.into());
        assert!(!is_leftover(&app(2, 100), &sync));
    }

    #[test]
    fn other_builds_sessions_users_and_newer_launches_are_spared() {
        let me = app(2, 100);

        let mut other_exe = app(1, 50);
        other_exe.exe = Some(PathBuf::from("/repo/target/debug/diecast-hunter.exe"));
        assert!(!is_leftover(&me, &other_exe));

        let mut other_session = app(1, 50);
        other_session.session = Some(Pid::from_u32(9));
        assert!(!is_leftover(&me, &other_session));

        let mut other_user = app(1, 50);
        other_user.user = None;
        assert!(!is_leftover(&me, &other_user));

        assert!(!is_leftover(&me, &app(3, 101)));
    }

    #[test]
    fn a_process_that_cannot_be_read_is_spared() {
        let mut no_cmd = app(1, 50);
        no_cmd.cmd.clear();
        assert!(!is_leftover(&app(2, 100), &no_cmd));

        let mut me = app(2, 100);
        me.exe = None;
        let mut no_exe = app(1, 50);
        no_exe.exe = None;
        assert!(!is_leftover(&me, &no_exe));
    }
}
