// The desktop shell: start the Node server from the bundle, wait until it answers,
// then point one window at it. It also checks for a newer version and installs it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::UpdaterExt;

struct Node {
    child: Mutex<Option<CommandChild>>,
}

/// Where this run writes its log, so a menu click can reach it too.
struct Shell {
    log: PathBuf,
}

// One log file may grow to this size before the next run starts a fresh one.
const LOG_LIMIT: u64 = 1024 * 1024;

/// A Windows job object that holds the Node server. Windows kills every process
/// in the job when its last handle closes. The shell keeps the handle open, so
/// the server stops at once when the shell dies, even by a hard kill.
#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    pub struct Job(HANDLE);

    // The handle is only closed on drop.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    /// Make a new job and put the process `pid` in it. The caller keeps the
    /// returned value alive for as long as the server should run.
    pub fn attach(pid: u32) -> Result<Job, String> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(format!("could not create a job object: {}", std::io::Error::last_os_error()));
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set == 0 {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(format!("could not set the job limits: {err}"));
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(format!("could not open the server process: {err}"));
            }
            let assigned = AssignProcessToJobObject(job, process);
            let err = std::io::Error::last_os_error();
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return Err(format!("could not put the server in the job: {err}"));
            }
            Ok(Job(job))
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
struct ServerJob {
    _job: job::Job,
}

/// Release builds have no console, so every step also leaves a line in the data
/// folder. A start or an update that fails can then be read afterwards.
fn note(log: &Path, line: &str) {
    eprintln!("{line}");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
        let _ = writeln!(file, "{line}");
    }
}

/// A full log becomes `desktop.log.old`; the next full one replaces it. That
/// keeps two files at most, never a folder that grows without end.
fn rotate_log(log: &Path) {
    let full = std::fs::metadata(log).map(|meta| meta.len() > LOG_LIMIT).unwrap_or(false);
    if !full {
        return;
    }
    let old = log.with_extension("log.old");
    let _ = std::fs::remove_file(&old);
    let _ = std::fs::rename(log, old);
}

/// The Node runtime sits next to the shell in every layout: installed, dev run,
/// or a copy. A server from a run that was killed has this same path.
fn sidecar_path() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .unwrap_or_default()
        .join(name)
}

fn same_path(a: &Path, b: &Path) -> bool {
    let clean = |p: &Path| {
        p.to_string_lossy()
            .trim_start_matches(r"\\?\")
            .replace('/', "\\")
            .to_lowercase()
    };
    clean(a) == clean(b)
}

/// A killed shell leaves its server running. Stop it before starting another,
/// so two servers never share one database.
fn stop_old_servers(log: &Path) {
    use sysinfo::{ProcessRefreshKind, RefreshKind, System};
    let mine = sidecar_path();
    let system =
        System::new_with_specifics(RefreshKind::nothing().with_processes(ProcessRefreshKind::everything()));
    let mut stopped = 0;
    for process in system.processes().values() {
        if process.exe().map(|exe| same_path(exe, &mine)).unwrap_or(false) && process.kill() {
            stopped += 1;
        }
    }
    if stopped > 0 {
        note(log, &format!("stopped {stopped} server left by an earlier run"));
        // Give the old one a moment to let go of the database file.
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn free_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(4199)
}

/// The bundle puts the server in `app/`; a dev run reads it from the repo.
fn server_dir(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("app");
        if bundled.join("server.js").exists() {
            return bundled;
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("desktop")
        .join("app");
    std::fs::canonicalize(&dev).unwrap_or(dev)
}

fn wait_until_ready(port: u16, limit: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < limit {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// The release feed. A test can point it elsewhere without a new build.
fn updater_for(
    app: &tauri::AppHandle,
) -> tauri_plugin_updater::Result<tauri_plugin_updater::Updater> {
    let mut builder = app.updater_builder();
    if let Ok(endpoint) = std::env::var("MTF_UPDATE_ENDPOINT") {
        if !endpoint.trim().is_empty() {
            builder = builder.endpoints(vec![endpoint.parse()?])?;
        }
    }
    builder.build()
}

/// Check the feed. `manual` means a person asked, so "no update" and errors speak.
fn check_for_update(app: tauri::AppHandle, log: PathBuf, manual: bool) {
    tauri::async_runtime::spawn(async move {
        let updater = match updater_for(&app) {
            Ok(updater) => updater,
            Err(err) => {
                note(&log, &format!("updater is not set up: {err}"));
                if manual {
                    app.dialog()
                        .message(format!("The update check is not set up: {err}"))
                        .title("Mr. TaskField")
                        .show(|_| {});
                }
                return;
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                note(
                    &log,
                    &format!("version {} is ready; this is {}", update.version, update.current_version),
                );
                let handle = app.clone();
                let log = log.clone();
                app.dialog()
                    .message(format!(
                        "Version {} is ready. Install it now? The app restarts when the update is done.",
                        update.version
                    ))
                    .title("Update Mr. TaskField")
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Install now".to_string(),
                        "Later".to_string(),
                    ))
                    .show(move |install| {
                        if !install {
                            return;
                        }
                        let handle = handle.clone();
                        let log = log.clone();
                        tauri::async_runtime::spawn(async move {
                            note(&log, &format!("downloading {}", update.version));
                            let install = update
                                .download_and_install(|_, _| {}, || note(&log, "download finished"))
                                .await;
                            match install {
                                Ok(()) => {
                                    note(&log, "update installed; restarting");
                                    handle.restart();
                                }
                                Err(err) => {
                                    note(&log, &format!("the update did not install: {err}"));
                                    handle
                                        .dialog()
                                        .message(format!("The update did not install: {err}"))
                                        .title("Update failed")
                                        .show(|_| {});
                                }
                            }
                        });
                    });
            }
            Ok(None) => {
                note(&log, "this is the newest version");
                if manual {
                    app.dialog()
                        .message("This is the newest version.")
                        .title("Mr. TaskField")
                        .show(|_| {});
                }
            }
            Err(err) => {
                note(&log, &format!("the update check failed: {err}"));
                if manual {
                    app.dialog()
                        .message(format!("Could not check for an update: {err}"))
                        .title("Mr. TaskField")
                        .show(|_| {});
                }
            }
        }
    });
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let log = data_dir.join("desktop.log");
            rotate_log(&log);
            app.manage(Shell { log: log.clone() });
            stop_old_servers(&log);

            let check = MenuItemBuilder::with_id("check-updates", "Check for updates…").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
            let app_menu = SubmenuBuilder::new(app, "App")
                .item(&check)
                .separator()
                .item(&quit)
                .build()?;
            app.set_menu(MenuBuilder::new(app).item(&app_menu).build()?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "check-updates" => {
                    if let Some(shell) = app.try_state::<Shell>() {
                        check_for_update(app.clone(), shell.log.clone(), true);
                    }
                }
                "quit" => app.exit(0),
                _ => {}
            });

            let root = server_dir(app);
            let port = free_port();
            note(&log, &format!("data {} · server {} · port {port}", data_dir.display(), root.display()));

            let spawned = (|| -> Result<_, Box<dyn std::error::Error>> {
                let command = app
                    .shell()
                    .sidecar("node")?
                    // A plain name plus the working folder keeps the drive colon out
                    // of the argument, which Node's loader mishandles.
                    .current_dir(root.clone())
                    .arg("server.js")
                    .env("PORT", port.to_string())
                    .env("DATA_DIR", data_dir.to_string_lossy().to_string());
                Ok(command.spawn()?)
            })();

            let (mut events, child) = match spawned {
                Ok(pair) => pair,
                Err(err) => {
                    note(&log, &format!("the server could not start: {err}"));
                    return Ok(());
                }
            };
            #[cfg(windows)]
            match job::attach(child.pid()) {
                Ok(job) => {
                    app.manage(ServerJob { _job: job });
                }
                Err(err) => note(&log, &format!("the server is not tied to the shell: {err}")),
            }
            app.manage(Node {
                child: Mutex::new(Some(child)),
            });

            // The server line "Mr. TaskField … on http://…" in the log is the proof it booted.
            let log_for_events = log.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = events.recv().await {
                    match event {
                        CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                            note(&log_for_events, String::from_utf8_lossy(&line).trim_end());
                        }
                        CommandEvent::Terminated(payload) => {
                            note(&log_for_events, &format!("the server stopped: {:?}", payload.code));
                            break;
                        }
                        CommandEvent::Error(err) => {
                            note(&log_for_events, &format!("the server could not run: {err}"));
                            break;
                        }
                        _ => {}
                    }
                }
            });

            let handle = app.handle().clone();
            let log_for_window = log.clone();
            std::thread::spawn(move || {
                let ready = wait_until_ready(port, Duration::from_secs(20));
                note(
                    &log_for_window,
                    if ready { "the server answers; opening the window" } else { "the server did not answer in 20 s" },
                );
                let url = format!("http://127.0.0.1:{port}/");
                let built = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::External(url.parse().unwrap()))
                    .title("Mr. TaskField")
                    .inner_size(1280.0, 860.0)
                    .min_inner_size(860.0, 560.0)
                    .build();
                match built {
                    Err(err) => note(&log_for_window, &format!("could not open the window: {err}")),
                    Ok(_) => {
                        // Quiet on start: only a real update speaks.
                        std::thread::sleep(Duration::from_secs(3));
                        check_for_update(handle, log_for_window, false);
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start Mr. TaskField")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                if let Some(node) = app.try_state::<Node>() {
                    if let Some(child) = node.child.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
            }
        });
}
