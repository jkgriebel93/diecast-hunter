//! Launches the real app to prove that opening it again never leaves a second
//! process behind (DCH-1).
//!
//! Each test runs its own copy of the executable from a temp folder, so
//! counting processes by path can't pick up an installed app or a `tauri dev`
//! session, and points it at its own data folder, so the user's database is
//! never opened.
#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use diecast_hunter_lib::{dev_instance_identifier, DATA_DIR_ENV};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use windows_sys::Win32::Foundation::{HWND, LPARAM};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, WM_CLOSE,
};

/// Generous because the first WebView2 start on a cold CI runner is slow.
const TIMEOUT: Duration = Duration::from_secs(60);

struct Sandbox {
    root: PathBuf,
    exe: PathBuf,
    data_dirs: Vec<PathBuf>,
    children: Vec<Child>,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("dch-1-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let exe = root.join("diecast-hunter.exe");
        std::fs::copy(env!("CARGO_BIN_EXE_diecast-hunter"), &exe).unwrap();
        Self {
            root,
            exe,
            data_dirs: Vec::new(),
            children: Vec::new(),
        }
    }

    /// A data folder whose app keeps running when its window is closed. The
    /// receiver takes any free port, so it can't clash with a running app.
    async fn data_dir(&mut self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let pool = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(dir.join("diecast-hunter.sqlite"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        for (key, value) in [
            ("app.run_in_background", "true"),
            ("listing_receiver.port", "0"),
        ] {
            sqlx::query(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, 0)",
            )
            .bind(key)
            .bind(value)
            .execute(&pool)
            .await
            .unwrap();
        }
        pool.close().await;
        self.data_dirs.push(dir.clone());
        dir
    }

    /// Start the app and return its pid.
    fn launch(&mut self, data_dir: &Path) -> u32 {
        let child = Command::new(&self.exe)
            .env(DATA_DIR_ENV, data_dir)
            .env("WEBVIEW2_USER_DATA_FOLDER", data_dir.join("webview"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        self.children.push(child);
        pid
    }

    fn has_exited(&mut self, pid: u32) -> bool {
        let child = self.children.iter_mut().find(|c| c.id() == pid).unwrap();
        child.try_wait().unwrap().is_some()
    }

    /// Pids of every process running this sandbox's executable.
    fn running(&self) -> Vec<u32> {
        let mut system = System::new().unwrap();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
        );
        system
            .processes()
            .values()
            .filter(|p| p.exe() == Some(self.exe.as_path()))
            .map(|p| p.pid().as_u32())
            .collect()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        // Tauri creates the profile folder even though the webview is
        // redirected. The name is unique to this run, so it is ours to remove.
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            for dir in &self.data_dirs {
                let id =
                    dev_instance_identifier("com.diecasthunter.app", tauri::is_dev(), Some(dir));
                let _ = std::fs::remove_dir_all(Path::new(&local).join(id));
            }
        }
        // WebView2 lets go of its files a moment after the app dies.
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.root).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < TIMEOUT, "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The app's main window, visible or hidden, once startup has finished.
///
/// Setup adds the version to the title. Before that the window is already on
/// screen but closing it quits the app, because nothing handles the close yet.
fn main_window(pid: u32) -> Option<HWND> {
    struct Search {
        pid: u32,
        found: Option<HWND>,
    }
    unsafe extern "system" fn visit(hwnd: HWND, param: LPARAM) -> i32 {
        let search = &mut *(param as *mut Search);
        let mut owner = 0;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner != search.pid {
            return 1;
        }
        let mut title = [0u16; 128];
        let len = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        if String::from_utf16_lossy(&title[..len as usize]).starts_with("Diecast Hunter ") {
            search.found = Some(hwnd);
            return 0;
        }
        1
    }
    let mut search = Search { pid, found: None };
    // SAFETY: `search` outlives the call, which runs `visit` synchronously.
    unsafe { EnumWindows(Some(visit), &mut search as *mut Search as LPARAM) };
    search.found
}

fn window_is_visible(pid: u32) -> bool {
    // SAFETY: takes any handle, including one whose window is gone.
    main_window(pid).is_some_and(|w| unsafe { IsWindowVisible(w) } != 0)
}

/// Hidden, as opposed to gone along with its process.
fn window_is_hidden(pid: u32) -> bool {
    // SAFETY: as above.
    main_window(pid).is_some_and(|w| unsafe { IsWindowVisible(w) } == 0)
}

fn close_window(pid: u32) {
    let window = main_window(pid).expect("the app has a main window");
    // SAFETY: posting WM_CLOSE is what the title bar's close button does.
    unsafe { PostMessageW(window, WM_CLOSE, 0, 0) };
}

#[tokio::test]
async fn opening_the_window_again_reuses_the_running_process() {
    let mut sandbox = Sandbox::new("reopen");
    let data = sandbox.data_dir("data").await;

    let first = sandbox.launch(&data);
    wait_until("the window opens", || window_is_visible(first));

    // The ticket's reproduction: open and close it three times.
    for _ in 0..3 {
        close_window(first);
        wait_until("closing hides the window", || window_is_hidden(first));

        let again = sandbox.launch(&data);
        wait_until("the second launch exits", || sandbox.has_exited(again));
        wait_until("the window is back", || window_is_visible(first));
        assert_eq!(sandbox.running(), [first]);
    }

    // And with the window already open.
    let again = sandbox.launch(&data);
    wait_until("the second launch exits", || sandbox.has_exited(again));
    assert_eq!(sandbox.running(), [first]);
}

/// A copy with a different data folder holds a different lock, so to the next
/// launch it looks just like one from a build that had no lock at all.
#[tokio::test]
async fn a_copy_without_the_lock_is_ended_on_the_next_start() {
    let mut sandbox = Sandbox::new("leftover");
    let old_data = sandbox.data_dir("old").await;
    let new_data = sandbox.data_dir("new").await;

    let leftover = sandbox.launch(&old_data);
    wait_until("the leftover opens", || window_is_visible(leftover));
    close_window(leftover);
    wait_until("it hides and stays running", || window_is_hidden(leftover));
    assert_eq!(sandbox.running(), [leftover]);

    let current = sandbox.launch(&new_data);
    wait_until("the leftover is ended", || sandbox.has_exited(leftover));
    wait_until("the new window opens", || window_is_visible(current));
    assert_eq!(sandbox.running(), [current]);
}
