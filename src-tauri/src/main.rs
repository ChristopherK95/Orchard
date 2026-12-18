//! Tauri shell: forwards commands to `editor-core` and relays its events. No state lives here
//! (ADR 0003).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};

use editor_core::{
    check_prerequisites, AdapterCommand, Attachment, BranchList, ClaudeAccount, Core, CoreConfig,
    CoreError, CreatedWorktree, Definition, DirEntry, FileMatch, FontFamily, LoadedSettings,
    MissingPrerequisite, NewWorktree, NodeInstall, OpenedFile, OtherConversation, PermissionMode,
    PoppedOutFile, QueuedPrompt, RecentSession, RecentWorkspace, Reminder, RemovalCheck,
    RemoveWorktree, RemovedWorktree, RepoSettings, SaveOver, SessionId, SessionInfo, SessionUsage,
    SettingChange, SetupInfo, SlashCommand, TerminalId, TerminalInfo, TerminalOutput,
    TerminalStream, Tools, TranscriptDelta, TranscriptPage, WorkspaceInfo, WorktreeInfo,
    WorktreeMerge,
};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

mod notifications;

/// The pinned `claude-agent-acp` (its version comes from the root `package.json`, see `build.rs`).
const ADAPTER_PACKAGE: &str = "@agentclientprotocol/claude-agent-acp";
const ADAPTER_VERSION: &str = env!("ORCHARD_ACP_VERSION");

/// Where an installed app keeps the adapter `install_adapter` fetched.
fn installed_adapter_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-adapter").join(ADAPTER_VERSION)
}

fn adapter_script(node_modules_parent: &Path) -> PathBuf {
    node_modules_parent
        .join("node_modules")
        .join(ADAPTER_PACKAGE)
        .join("dist/index.js")
}

/// Dev builds run the copy `pnpm install` put in the repo; installed (release) builds the one
/// `install_adapter` fetched into the app's data folder.
/// `ORCHARD_ACP_ADAPTER` swaps in another executable, e.g. the fake agent for demos.
fn adapter_command(data_dir: Option<&Path>) -> AdapterCommand {
    if let Some(program) = std::env::var_os("ORCHARD_ACP_ADAPTER") {
        return AdapterCommand {
            program: program.into(),
            args: vec![],
            env: vec![],
        };
    }
    let script = match data_dir {
        Some(data_dir) if !cfg!(debug_assertions) => {
            adapter_script(&installed_adapter_dir(data_dir))
        }
        _ => adapter_script(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")),
    };
    AdapterCommand {
        program: "node".into(),
        args: vec![script.display().to_string()],
        env: vec![],
    }
}

/// Whether the adapter still has to be fetched before a session can start.
#[tauri::command]
fn adapter_missing(app: AppHandle) -> bool {
    if cfg!(debug_assertions) || std::env::var_os("ORCHARD_ACP_ADAPTER").is_some() {
        return false;
    }
    app.path().app_data_dir().map_or(true, |dir| {
        !adapter_script(&installed_adapter_dir(&dir)).is_file()
    })
}

/// Fetches the pinned adapter with npm into the app's data folder (an installed app's first run),
/// replacing any other version there. Staged in a side folder, so a failed install leaves nothing
/// that looks installed.
#[tauri::command]
async fn install_adapter(app: AppHandle) -> CommandResult<()> {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one_at_a_time = INSTALLING.lock().await;
    if !adapter_missing(app.clone()) {
        return Ok(());
    }
    let dir = installed_adapter_dir(&app.path().app_data_dir().map_err(|e| e.to_string())?);
    let root = dir.parent().expect("the version folder has a parent");
    let staging = root.join(format!("{ADAPTER_VERSION}.partial"));
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;

    let mut npm = tokio::process::Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" });
    npm.arg("install")
        .arg("--prefix")
        .arg(&staging)
        .args(["--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"])
        .arg(format!("{ADAPTER_PACKAGE}@{ADAPTER_VERSION}"))
        .stdin(std::process::Stdio::null());
    for (key, value) in editor_core::host_env() {
        match value {
            Some(value) => npm.env(key, value),
            None => npm.env_remove(key),
        };
    }
    #[cfg(windows)]
    npm.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = npm
        .output()
        .await
        .map_err(|e| format!("Couldn't run npm (it comes with Node.js): {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "npm install failed:
{}",
            stderr.trim()
        ));
    }

    // Older versions are no longer used.
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            if entry.path() != staging {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    std::fs::rename(&staging, &dir).map_err(|e| e.to_string())
}

type CommandResult<T> = Result<T, String>;

#[tauri::command]
async fn prerequisites() -> Vec<MissingPrerequisite> {
    check_prerequisites(&Tools::default()).await
}

/// The repo to offer on startup: the first CLI argument, else `ORCHARD_WORKSPACE`.
#[tauri::command]
fn default_workspace_path() -> Option<String> {
    std::env::args()
        .nth(1)
        .or_else(|| std::env::var("ORCHARD_WORKSPACE").ok())
}

/// A typed path, with a leading `~` as the home folder.
fn typed_path(app: &AppHandle, path: String) -> PathBuf {
    match (path.strip_prefix('~'), app.path().home_dir().ok()) {
        (Some(rest), Some(home)) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            home.join(rest.trim_start_matches(['/', '\\']))
        }
        _ => PathBuf::from(path),
    }
}

/// Opens the repository containing `path` (closing another Workspace open in the window).
#[tauri::command]
async fn open_workspace(
    app: AppHandle,
    core: State<'_, Core>,
    path: String,
) -> CommandResult<WorkspaceInfo> {
    core.open_workspace(&typed_path(&app, path))
        .await
        .map_err(|e| e.to_string())
}

/// The Workspace opening `path` would open, without opening it.
#[tauri::command]
async fn workspace_for(
    app: AppHandle,
    core: State<'_, Core>,
    path: String,
) -> CommandResult<WorkspaceInfo> {
    core.workspace_for(&typed_path(&app, path))
        .await
        .map_err(|e| e.to_string())
}

/// Makes the folder `name` in `location` a new git repository (the Workspace picker's New
/// repository…); its folder, to open.
#[tauri::command]
async fn create_repository(
    app: AppHandle,
    core: State<'_, Core>,
    location: String,
    name: String,
) -> CommandResult<PathBuf> {
    core.create_repository(&typed_path(&app, location), &name)
        .await
        .map_err(|e| e.to_string())
}

/// Closes every popped-out Manual editor window, unsaved changes or not (the caller asked).
#[tauri::command]
fn close_pop_outs(app: AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with("editor-") {
            let _ = window.destroy();
        }
    }
}

/// The Workspace picker's list: the Recent Workspaces matching `query`.
// Commands that read or write files (the app state file, /proc) are `async`, so they run off
// the main thread and the window doesn't wait on the disk.
#[tauri::command(async)]
fn recent_workspaces(core: State<'_, Core>, query: String) -> Vec<RecentWorkspace> {
    core.recent_workspaces(&query)
}

/// The native open-files dialog (the composer's paperclip); empty if it was cancelled.
#[tauri::command]
async fn pick_files(window: tauri::Window) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;
    window
        .dialog()
        .file()
        .set_title("Attach files")
        .set_parent(&window)
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

#[tauri::command(async)]
fn remove_recent_workspace(core: State<'_, Core>, root: String) -> CommandResult<()> {
    core.remove_recent_workspace(root.as_ref())
        .map_err(|e| e.to_string())
}

/// The native folder dialog (the Workspace picker's Browse…, titled `title`); `None` if it was
/// cancelled.
#[tauri::command]
async fn pick_folder(window: tauri::Window, title: Option<String>) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    window
        .dialog()
        .file()
        .set_title(title.as_deref().unwrap_or("Open a repository"))
        .set_parent(&window)
        .blocking_pick_folder()
        .and_then(|folder| folder.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn new_session(core: State<'_, Core>) -> CommandResult<SessionId> {
    core.new_session().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn new_session_in(core: State<'_, Core>, worktree: String) -> CommandResult<SessionId> {
    core.new_session_in(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn worktrees(core: State<'_, Core>) -> Vec<WorktreeInfo> {
    core.worktrees()
}

#[tauri::command]
async fn create_worktree(
    core: State<'_, Core>,
    spec: NewWorktree,
) -> CommandResult<CreatedWorktree> {
    core.create_worktree(spec).await.map_err(|e| e.to_string())
}

/// Every Worktree with whether its branch is merged into its Base (see `Core::merge_overview`).
#[tauri::command]
async fn merge_overview(core: State<'_, Core>) -> CommandResult<Vec<WorktreeMerge>> {
    core.merge_overview().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn removal_check(core: State<'_, Core>, worktree: String) -> CommandResult<RemovalCheck> {
    core.removal_check(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Stops the Worktree's sessions and setup, then removes it (see `Core::remove_worktree`).
#[tauri::command]
async fn remove_worktree(
    core: State<'_, Core>,
    worktree: String,
    options: RemoveWorktree,
) -> CommandResult<RemovedWorktree> {
    core.remove_worktree(worktree.as_ref(), options)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn branches(core: State<'_, Core>) -> CommandResult<BranchList> {
    core.branches().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn branches_as_fetched(core: State<'_, Core>) -> CommandResult<BranchList> {
    core.branches_as_fetched().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn suggest_branch_name(core: State<'_, Core>) -> CommandResult<String> {
    core.suggest_branch_name().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn default_start_point(core: State<'_, Core>) -> CommandResult<String> {
    core.default_start_point().await.map_err(|e| e.to_string())
}
#[tauri::command]
fn settings(core: State<'_, Core>) -> LoadedSettings {
    core.settings()
}

/// Adds this repo's section to the settings file if need be; the file's path, to open in the
/// Manual editor.
#[tauri::command]
async fn open_repo_settings(core: State<'_, Core>) -> CommandResult<String> {
    core.open_repo_settings()
        .await
        .map(|path| path.display().to_string())
        .map_err(|e| e.to_string())
}

/// The fonts installed on this machine, for the settings page's font pickers.
#[tauri::command]
async fn installed_fonts(core: State<'_, Core>) -> CommandResult<Vec<FontFamily>> {
    Ok(core.installed_fonts().await)
}

/// The Node.js installs on this machine, for the settings page's Node picker.
#[tauri::command]
async fn installed_node(core: State<'_, Core>) -> CommandResult<Vec<NodeInstall>> {
    Ok(core.installed_node().await)
}

/// The settings page's view of the open repo's settings.
#[tauri::command]
async fn repo_settings(core: State<'_, Core>) -> CommandResult<RepoSettings> {
    core.repo_settings().await.map_err(|e| e.to_string())
}

/// The Claude accounts the open Workspace can run on (its own marked), for the settings page.
#[tauri::command]
async fn claude_accounts(core: State<'_, Core>) -> CommandResult<Vec<ClaudeAccount>> {
    core.claude_accounts().await.map_err(|e| e.to_string())
}

/// Logs in to the open Workspace's Claude account (its progress comes as `claudeLogin` events).
#[tauri::command]
async fn log_in_claude(core: State<'_, Core>) -> CommandResult<()> {
    core.log_in_claude().await.map_err(|e| e.to_string())
}

/// The code the Claude login page showed, for the running login.
#[tauri::command]
fn claude_login_code(core: State<'_, Core>, code: String) {
    core.claude_login_code(&code);
}

#[tauri::command]
fn cancel_claude_login(core: State<'_, Core>) {
    core.cancel_claude_login();
}

/// Points the open repo at a new Claude account and logs in to it.
#[tauri::command]
async fn new_claude_account(core: State<'_, Core>) -> CommandResult<()> {
    core.new_claude_account().await.map_err(|e| e.to_string())
}

/// One change from the settings page, written to the settings file.
#[tauri::command]
async fn change_setting(
    core: State<'_, Core>,
    change: SettingChange,
) -> CommandResult<LoadedSettings> {
    core.change_setting(change).await.map_err(|e| e.to_string())
}

/// Opens a file for the Manual editor.
#[tauri::command]
async fn read_file(core: State<'_, Core>, path: String) -> CommandResult<OpenedFile> {
    core.read_file(path.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Where a name clicked in a file is defined (the file's text may be unsaved).
#[tauri::command]
async fn find_definition(
    core: State<'_, Core>,
    path: String,
    text: String,
    symbol: String,
) -> CommandResult<Vec<Definition>> {
    core.find_definition(path.as_ref(), &text, &symbol)
        .await
        .map_err(|e| e.to_string())
}

/// What a save came to: saved (the file's new version), or refused because the file changed on
/// disk since it was read (the editor then asks before overwriting).
#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SaveOutcome {
    Saved { version: String },
    ChangedOnDisk,
}

/// Saves a Manual editor's text (`\n` line endings, written as `line_ending`) over `over`.
#[tauri::command]
async fn save_file(
    core: State<'_, Core>,
    window: tauri::Window,
    path: String,
    text: String,
    line_ending: String,
    over: SaveOver,
) -> CommandResult<SaveOutcome> {
    match core
        .save_file(path.as_ref(), &text, &line_ending, over, window.label())
        .await
    {
        Ok(version) => Ok(SaveOutcome::Saved { version }),
        Err(CoreError::FileChangedOnDisk(_)) => Ok(SaveOutcome::ChangedOnDisk),
        Err(err) => Err(err.to_string()),
    }
}
#[tauri::command]
fn setups(core: State<'_, Core>) -> Vec<SetupInfo> {
    core.setups()
}

#[tauri::command]
async fn retry_setup(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.retry_setup(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_anyway(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.start_anyway(worktree.as_ref())
        .map_err(|e| e.to_string())
}

/// Called when the window regains focus, in case Worktrees changed while the editor was away.
#[tauri::command]
async fn refresh_worktrees(core: State<'_, Core>) -> CommandResult<()> {
    core.refresh_worktrees().await;
    Ok(())
}

#[tauri::command]
async fn send_prompt(
    core: State<'_, Core>,
    session_id: SessionId,
    text: String,
    attachments: Vec<Attachment>,
) -> CommandResult<()> {
    core.send_prompt_with(session_id, &text, attachments)
        .await
        .map_err(|e| e.to_string())
}

/// A message written while the Agent works: sent when the turn ends Idle (or now, if it has ended).
#[tauri::command]
async fn queue_prompt(
    core: State<'_, Core>,
    session_id: SessionId,
    text: String,
    attachments: Vec<Attachment>,
) -> CommandResult<()> {
    core.queue_prompt(session_id, &text, attachments)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn queued_prompt(
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Option<QueuedPrompt>> {
    core.queued_prompt(session_id).map_err(|e| e.to_string())
}

/// Takes the queued message back into the composer (or drops it): it won't be sent.
#[tauri::command]
fn take_queued_prompt(
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Option<QueuedPrompt>> {
    core.take_queued_prompt(session_id)
        .map_err(|e| e.to_string())
}

/// Stop: cancels the turn in progress.
#[tauri::command]
fn cancel_turn(core: State<'_, Core>, session_id: SessionId) -> CommandResult<()> {
    core.cancel_turn(session_id).map_err(|e| e.to_string())
}

/// A file (picked, or dropped on the composer) to attach to the next prompt, or why it can't be.
#[tauri::command]
async fn attach_file(
    core: State<'_, Core>,
    session_id: SessionId,
    path: String,
) -> CommandResult<Attachment> {
    core.attach_file(session_id, path.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Something pasted into the composer (base64), to attach to the next prompt.
#[tauri::command]
async fn attach_data(
    core: State<'_, Core>,
    session_id: SessionId,
    name: String,
    mime_type: Option<String>,
    data: String,
) -> CommandResult<Attachment> {
    core.attach_data(session_id, &name, mime_type.as_deref(), &data)
        .await
        .map_err(|e| e.to_string())
}

/// An image a sent message shows, as a `data:` URL.
#[tauri::command]
async fn sent_image(core: State<'_, Core>, path: PathBuf) -> CommandResult<String> {
    core.sent_image(&path).await.map_err(|e| e.to_string())
}

/// The image on the clipboard, attached to the next prompt; `None` if there's no image. For a paste
/// whose image the webview didn't hand the page (WebKitGTK doesn't, for one copied from another app).
#[tauri::command]
async fn attach_clipboard_image(
    app: AppHandle,
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Option<Attachment>> {
    let Some((mime_type, bytes)) = clipboard_image(&app).await else {
        return Ok(None);
    };
    core.attach_bytes(session_id, "pasted image", Some(mime_type), bytes)
        .await
        .map(Some)
        .map_err(|e| e.to_string())
}

/// The image on the clipboard and its type: as copied, if it's a type the Agent takes, else
/// converted to PNG.
#[cfg(target_os = "linux")]
async fn clipboard_image(app: &AppHandle) -> Option<(&'static str, Vec<u8>)> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // GTK is only used on its main thread.
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let targets = clipboard.wait_for_targets().unwrap_or_default();
        let as_copied = ["image/png", "image/jpeg", "image/gif", "image/webp"]
            .into_iter()
            .find(|mime| targets.iter().any(|t| t.name() == *mime))
            .and_then(|mime| {
                let data = clipboard
                    .wait_for_contents(&gtk::gdk::Atom::intern(mime))?
                    .data();
                (!data.is_empty()).then_some((mime, data))
            });
        let image = as_copied.or_else(|| {
            let png = clipboard
                .wait_for_image()?
                .save_to_bufferv("png", &[])
                .ok()?;
            Some(("image/png", png))
        });
        let _ = tx.send(image);
    })
    .ok()?;
    rx.await.ok().flatten()
}

/// Elsewhere the webview hands the page a pasted image itself.
#[cfg(not(target_os = "linux"))]
async fn clipboard_image(_app: &AppHandle) -> Option<(&'static str, Vec<u8>)> {
    None
}

/// A Manual editor in the calling window opened a file.
#[tauri::command]
async fn document_opened(
    core: State<'_, Core>,
    window: tauri::Window,
    path: String,
    version: String,
) -> CommandResult<()> {
    core.document_opened(path.as_ref(), window.label(), &version)
        .await
        .map_err(|e| e.to_string())
}

/// A file in the calling window got (or lost) unsaved changes.
#[tauri::command]
fn document_changed(core: State<'_, Core>, window: tauri::Window, path: String, dirty: bool) {
    core.document_changed(path.as_ref(), window.label(), dirty);
}

/// The files open in Manual editors, in every window (which have unsaved changes).
#[tauri::command]
fn open_documents(core: State<'_, Core>) -> Vec<editor_core::OpenDocument> {
    core.open_documents()
}

/// The diff from a Manual editor's text to the file on disk.
#[tauri::command]
async fn diff_with_disk(
    core: State<'_, Core>,
    path: String,
    text: String,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.diff_with_disk(path.as_ref(), &text)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn document_closed(core: State<'_, Core>, window: tauri::Window, path: String) {
    core.document_closed(path.as_ref(), window.label());
}

/// If the file is open in another window, brings that window forward (rather than opening a second
/// copy that could be edited); whether it did.
#[tauri::command]
fn show_where_open(
    app: AppHandle,
    core: State<'_, Core>,
    window: tauri::Window,
    path: String,
) -> bool {
    let elsewhere = core
        .windows_with(path.as_ref())
        .into_iter()
        .find(|label| label != window.label());
    let Some(other) = elsewhere.and_then(|label| app.get_webview_window(&label)) else {
        return false;
    };
    let _ = other.unminimize();
    other.set_focus().is_ok()
}

/// Pops a file out of the calling window's pane into a window of its own, carrying its text and
/// cursor. Async: building a window from a synchronous command can deadlock on Windows.
#[tauri::command]
async fn pop_out(
    app: AppHandle,
    core: State<'_, Core>,
    window: tauri::Window,
    file: PoppedOutFile,
) -> CommandResult<String> {
    let name = file
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Which Worktree it's in, as the same file name is common across them.
    let worktree = core
        .worktrees()
        .into_iter()
        .filter(|w| file.path.starts_with(&w.path))
        .max_by_key(|w| w.path.as_os_str().len())
        .and_then(|w| {
            w.branch
                .or_else(|| w.path.file_name().map(|n| n.to_string_lossy().into_owned()))
        })
        .unwrap_or_default();
    let label = core
        .pop_out(window.label(), file)
        .map_err(|e| e.to_string())?;
    let built = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App("index.html#popout".into()),
    )
    .title(format!("{name} - {worktree} - Orchard"))
    .inner_size(900.0, 720.0)
    .decorations(false) // (it draws its own title bar, like the main window)
    .build();
    match built {
        Ok(_) => Ok(label),
        Err(err) => {
            core.cancel_pop_out(&label);
            Err(format!("couldn't open a window: {err}"))
        }
    }
}

/// A popped-out window collects its file (again, after a reload).
#[tauri::command]
async fn collect_pop_out(
    core: State<'_, Core>,
    window: tauri::Window,
) -> CommandResult<PoppedOutFile> {
    core.collect_pop_out(window.label())
        .await
        .map_err(|e| e.to_string())
}

/// A popped-out window's file as it is now (a reload of the window then loses nothing); also the
/// pane's text typed while the pop-out was opening, for window `label`.
#[tauri::command]
fn update_pop_out(
    core: State<'_, Core>,
    window: tauri::Window,
    label: Option<String>,
    text: String,
    saved_text: String,
    version: String,
) {
    let label = label.unwrap_or_else(|| window.label().to_owned());
    core.update_pop_out(&label, text, saved_text, version);
}
/// The Worktree being looked at (its files are indexed and watched).
#[tauri::command]
async fn show_worktree(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.show_worktree(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Ctrl+P, and the composer's `@` menu.
#[tauri::command]
async fn find_files(
    core: State<'_, Core>,
    worktree: String,
    query: String,
    limit: usize,
    typos: bool,
) -> CommandResult<Vec<FileMatch>> {
    core.find_files(worktree.as_ref(), &query, limit, typos)
        .await
        .map_err(|e| e.to_string())
}

/// The Files drawer.
#[tauri::command]
async fn list_dir(
    core: State<'_, Core>,
    worktree: String,
    dir: String,
) -> CommandResult<Vec<DirEntry>> {
    core.list_dir(worktree.as_ref(), &dir)
        .await
        .map_err(|e| e.to_string())
}

/// The open Tabs, in order (after a restart, the restored ones).
#[tauri::command]
fn sessions(core: State<'_, Core>) -> Vec<SessionInfo> {
    core.sessions()
}

/// Closes a Tab; its session goes to the Worktree's Recent sessions.
#[tauri::command]
async fn clear_session(core: State<'_, Core>, session_id: SessionId) -> CommandResult<SessionId> {
    core.clear_session(session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn close_tab(core: State<'_, Core>, session_id: SessionId) -> CommandResult<()> {
    core.close_tab(session_id).await.map_err(|e| e.to_string())
}

/// Closes a Tab without keeping it in the Recent sessions (the Worktree switcher's "Close all and forget").
#[tauri::command]
async fn close_and_forget(core: State<'_, Core>, session_id: SessionId) -> CommandResult<()> {
    core.close_and_forget(session_id)
        .await
        .map_err(|e| e.to_string())
}

/// The slash commands (and skills) a session's Agent offers, for the composer's `/` menu.
#[tauri::command]
fn available_commands(
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Vec<SlashCommand>> {
    core.available_commands(session_id)
        .map_err(|e| e.to_string())
}

/// How much of its context window a session fills and the tokens it has spent, for the composer.
#[tauri::command]
fn session_usage(core: State<'_, Core>, session_id: SessionId) -> CommandResult<SessionUsage> {
    core.session_usage(session_id).map_err(|e| e.to_string())
}

/// The Worktrees pinned as columns of the Columns view.
#[tauri::command]
fn pinned_worktrees(core: State<'_, Core>) -> Vec<PathBuf> {
    core.pinned_worktrees()
}

/// The columns' widths, as shares of the row.
#[tauri::command]
fn column_shares(core: State<'_, Core>) -> std::collections::BTreeMap<PathBuf, u32> {
    core.column_shares()
}

/// Sets the columns' widths (shares of the row), remembered across restarts.
#[tauri::command(async)]
fn set_column_shares(
    core: State<'_, Core>,
    shares: std::collections::BTreeMap<PathBuf, u32>,
) -> CommandResult<()> {
    core.set_column_shares(shares).map_err(|e| e.to_string())
}

/// Pins or unpins a Worktree as a column; returns the pinned Worktrees now.
#[tauri::command(async)]
fn set_pinned(
    core: State<'_, Core>,
    worktree: String,
    pinned: bool,
) -> CommandResult<Vec<PathBuf>> {
    core.set_pinned(worktree.as_ref(), pinned)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn recent_sessions(core: State<'_, Core>, worktree: String) -> Vec<RecentSession> {
    core.recent_sessions(worktree.as_ref())
}

#[tauri::command]
async fn reopen_session(core: State<'_, Core>, acp_id: String) -> CommandResult<SessionId> {
    core.reopen_session(&acp_id)
        .await
        .map_err(|e| e.to_string())
}

/// The Agent's conversations in a Worktree that the editor doesn't have (started in a terminal…).
#[tauri::command]
async fn other_conversations(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<Vec<OtherConversation>> {
    core.other_conversations(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_conversation(
    core: State<'_, Core>,
    worktree: String,
    acp_id: String,
    title: Option<String>,
) -> CommandResult<SessionId> {
    core.open_conversation(worktree.as_ref(), &acp_id, title.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/// `Ctrl+Shift+T`; `None` when there's nothing to reopen.
#[tauri::command]
async fn reopen_last_closed(core: State<'_, Core>) -> CommandResult<Option<SessionId>> {
    core.reopen_last_closed().await.map_err(|e| e.to_string())
}

/// The Tab shown last (before the restart, if it's been restored).
#[tauri::command]
fn last_active_session(core: State<'_, Core>) -> Option<SessionId> {
    core.last_active_session()
}

/// The Agents' memory use against the memory limit setting.
#[tauri::command]
async fn memory_usage(core: State<'_, Core>) -> CommandResult<editor_core::MemoryUsage> {
    Ok(core.memory_usage().await)
}

/// Stops an Idle session's Agent process; the next prompt resumes it.
#[tauri::command]
async fn suspend_session(core: State<'_, Core>, session_id: SessionId) -> CommandResult<()> {
    core.suspend_session(session_id)
        .await
        .map_err(|e| e.to_string())
}

/// Brings a Suspended or Exited session back.
#[tauri::command]
async fn resume_session(core: State<'_, Core>, session_id: SessionId) -> CommandResult<()> {
    core.resume_session(session_id)
        .await
        .map_err(|e| e.to_string())
}

/// The Git drawer: the Worktree's branch, upstream standing and changed files.
#[tauri::command]
async fn git_status(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<editor_core::GitStatus> {
    core.git_status(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_stage(
    core: State<'_, Core>,
    worktree: String,
    paths: Vec<String>,
) -> CommandResult<()> {
    core.stage(worktree.as_ref(), &paths)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_unstage(
    core: State<'_, Core>,
    worktree: String,
    paths: Vec<String>,
) -> CommandResult<()> {
    core.unstage(worktree.as_ref(), &paths)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_stage_all(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.stage_all(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_unstage_all(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.unstage_all(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Commits what's staged, or says what to ask the user first.
#[tauri::command]
async fn git_commit(
    core: State<'_, Core>,
    worktree: String,
    request: editor_core::CommitRequest,
) -> CommandResult<editor_core::CommitOutcome> {
    core.commit(worktree.as_ref(), request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_fetch(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.fetch(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn git_push(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<editor_core::PushOutcome> {
    core.push(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Fast-forward only: says so when the branch has diverged instead (or asks first while a session
/// there is mid-turn).
#[tauri::command]
async fn git_pull(
    core: State<'_, Core>,
    worktree: String,
    even_if_working: bool,
) -> CommandResult<editor_core::PullOutcome> {
    core.pull(worktree.as_ref(), even_if_working)
        .await
        .map_err(|e| e.to_string())
}

/// Fetches `branch` (a PR's base) from origin and merges `origin/<branch>` into the Worktree's
/// branch, then pushes it (or asks first while a session there is mid-turn).
#[tauri::command]
async fn merge_from_origin(
    core: State<'_, Core>,
    worktree: String,
    branch: String,
    even_if_working: bool,
) -> CommandResult<editor_core::MergeOutcome> {
    core.merge_from_origin(worktree.as_ref(), &branch, even_if_working)
        .await
        .map_err(|e| e.to_string())
}

/// The window got focus: the Worktrees are listed again, and fetched if due (5 minutes at most).
#[tauri::command]
async fn window_focused(core: State<'_, Core>) -> CommandResult<()> {
    core.window_focused().await;
    Ok(())
}

/// Switches the Worktree to another branch (refused while a session there is mid-turn).
#[tauri::command]
async fn switch_branch(
    core: State<'_, Core>,
    worktree: String,
    branch: String,
) -> CommandResult<()> {
    core.switch_branch(worktree.as_ref(), &branch)
        .await
        .map_err(|e| e.to_string())
}

/// "Changes vs base": what the Worktree's branch changed since it split from its Base.
#[tauri::command]
async fn changes_vs_base(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<editor_core::BaseChanges> {
    core.changes_vs_base(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Sets the Worktree's Base (null: back to the default).
#[tauri::command]
async fn set_base(
    core: State<'_, Core>,
    worktree: String,
    base: Option<String>,
) -> CommandResult<()> {
    core.set_base(worktree.as_ref(), base.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/// One file's change since the branch split from its Base (`split`, as the list gave it).
#[tauri::command]
async fn diff_vs_base(
    core: State<'_, Core>,
    worktree: String,
    split: String,
    path: String,
    renamed_from: Option<String>,
    change: editor_core::ChangeKind,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.diff_vs_base(
        worktree.as_ref(),
        &split,
        &path,
        renamed_from.as_deref(),
        change,
    )
    .await
    .map_err(|e| e.to_string())
}

/// "Review": every file the Worktree's PR would change (committed or not), its commits, and the
/// branches it could go into.
#[tauri::command]
async fn review(core: State<'_, Core>, worktree: String) -> CommandResult<editor_core::Review> {
    core.review(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// One file's change in the review: from the split (as the review gave it) to the file on disk.
#[tauri::command]
async fn review_diff(
    core: State<'_, Core>,
    worktree: String,
    split: String,
    path: String,
    renamed_from: Option<String>,
    change: editor_core::ChangeKind,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.review_diff(
        worktree.as_ref(),
        &split,
        &path,
        renamed_from.as_deref(),
        change,
    )
    .await
    .map_err(|e| e.to_string())
}

/// What one of the review's commits changed on its own.
#[tauri::command]
async fn commit_changes(
    core: State<'_, Core>,
    worktree: String,
    commit: String,
) -> CommandResult<editor_core::CommitChanges> {
    core.commit_changes(worktree.as_ref(), &commit)
        .await
        .map_err(|e| e.to_string())
}

/// One file's change in one commit (from `parent`, as `commit_changes` gave it).
#[tauri::command]
async fn commit_diff(
    core: State<'_, Core>,
    worktree: String,
    parent: String,
    commit: String,
    path: String,
    renamed_from: Option<String>,
    change: editor_core::ChangeKind,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.commit_diff(
        worktree.as_ref(),
        &parent,
        &commit,
        &path,
        renamed_from.as_deref(),
        change,
    )
    .await
    .map_err(|e| e.to_string())
}

/// The PR open from the Worktree's branch, if any.
#[tauri::command]
async fn open_pull_request(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<Option<editor_core::OpenPullRequest>> {
    core.open_pull_request(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// The PR of the Worktree's branch (or PR `number`), with its reviews and comments, if it has one.
#[tauri::command]
async fn pull_request_details(
    core: State<'_, Core>,
    worktree: String,
    number: Option<u64>,
) -> CommandResult<Option<editor_core::PullRequestDetails>> {
    core.pull_request_details(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// Re-runs GitHub Actions jobs: `job` alone, or else every failed job of run `run`.
#[tauri::command]
async fn rerun_checks(
    core: State<'_, Core>,
    worktree: String,
    run: u64,
    job: Option<u64>,
    name: Option<String>,
) -> CommandResult<()> {
    let job = job.map(|job| (job, name.unwrap_or_default()));
    core.rerun_checks(worktree.as_ref(), run, job)
        .await
        .map_err(|e| e.to_string())
}

/// Until when (ms since the epoch) GitHub's rate limit is used up for `gh`, if it is now.
#[tauri::command]
fn github_rate_limited_until(core: State<'_, Core>) -> Option<u64> {
    core.github_rate_limited_until()
}

/// The user's latest merged or closed PRs in the Worktree's repo.
#[tauri::command]
async fn my_done_pull_requests(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<Vec<editor_core::MyPullRequest>> {
    core.my_done_pull_requests(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// The user's open PRs in the Worktree's repo.
#[tauri::command]
async fn my_pull_requests(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<Vec<editor_core::MyPullRequest>> {
    core.my_pull_requests(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// The Dashboard's Worktrees that need attention, each with why: only `changed` read again, if given.
#[tauri::command]
async fn worktree_attention(
    core: State<'_, Core>,
    changed: Option<Vec<PathBuf>>,
) -> CommandResult<Vec<editor_core::WorktreeAttention>> {
    core.worktree_attention(changed.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/// The open PRs in the Worktree's repo asking the user for a review.
#[tauri::command]
async fn review_requests(
    core: State<'_, Core>,
    worktree: String,
) -> CommandResult<Vec<editor_core::ReviewRequest>> {
    core.review_requests(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// The Dashboard's statistics for the Worktree's repo over the last `days` days (7, 30 or 90),
/// each against the period before.
#[tauri::command]
async fn statistics(
    core: State<'_, Core>,
    worktree: String,
    days: u32,
) -> CommandResult<editor_core::Statistics> {
    core.statistics(worktree.as_ref(), days)
        .await
        .map_err(|e| e.to_string())
}

/// The days the open Workspace's statistics cover.
#[tauri::command]
fn statistics_period(core: State<'_, Core>) -> u32 {
    core.statistics_period()
}

/// Chooses the days the open Workspace's statistics cover, remembered across restarts.
#[tauri::command(async)]
fn set_statistics_period(core: State<'_, Core>, days: u32) -> CommandResult<()> {
    core.set_statistics_period(days).map_err(|e| e.to_string())
}

/// The prompt that starts an Agent session on PR `number`'s failing checks.
#[tauri::command]
async fn failing_check_prompt(
    core: State<'_, Core>,
    worktree: String,
    number: u64,
) -> CommandResult<String> {
    core.failing_check_prompt(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// The prompt that starts an Agent session on PR `number`'s review feedback.
#[tauri::command]
async fn review_feedback_prompt(
    core: State<'_, Core>,
    worktree: String,
    number: u64,
) -> CommandResult<String> {
    core.review_feedback_prompt(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// CodeRabbit's open review comments on PR `number`.
#[tauri::command]
async fn code_rabbit_comments(
    core: State<'_, Core>,
    worktree: String,
    number: u64,
) -> CommandResult<editor_core::CodeRabbitFeedback> {
    core.code_rabbit_comments(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// Claude's review comments on PR `number` nobody has replied to yet.
#[tauri::command]
async fn claude_comments(
    core: State<'_, Core>,
    worktree: String,
    number: u64,
) -> CommandResult<editor_core::CodeRabbitFeedback> {
    core.claude_comments(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// Where PR `number` conflicts with the branch it goes into.
#[tauri::command]
async fn merge_conflicts(
    core: State<'_, Core>,
    worktree: String,
    number: u64,
) -> CommandResult<editor_core::MergeConflicts> {
    core.merge_conflicts(worktree.as_ref(), number)
        .await
        .map_err(|e| e.to_string())
}

/// The prompt that starts an Agent session to resolve a PR's merge conflicts.
#[tauri::command]
fn merge_conflict_prompt(conflicts: editor_core::MergeConflicts) -> String {
    editor_core::merge_conflict_prompt(&conflicts)
}

/// The prompt that starts an Agent session on the CodeRabbit comments chosen.
#[tauri::command]
fn code_rabbit_prompt(feedback: editor_core::CodeRabbitFeedback, chosen: Vec<u64>) -> String {
    editor_core::code_rabbit_prompt(&feedback, &chosen)
}

/// Opens the Code review of PR `number` (making its Review Worktree the first time).
#[tauri::command]
async fn open_code_review(
    core: State<'_, Core>,
    number: u64,
) -> CommandResult<editor_core::CodeReview> {
    core.open_code_review(number)
        .await
        .map_err(|e| e.to_string())
}

/// One file's diff in the Code review: the PR's, or only what changed since the last review.
#[tauri::command]
async fn code_review_diff(
    core: State<'_, Core>,
    number: u64,
    path: String,
    since_last_review: bool,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.code_review_diff(number, &path, since_last_review)
        .await
        .map_err(|e| e.to_string())
}

/// What one of the PR's commits changed on its own, file by file.
#[tauri::command]
async fn code_review_commit(
    core: State<'_, Core>,
    number: u64,
    commit: String,
) -> CommandResult<Vec<editor_core::CodeReviewFile>> {
    core.code_review_commit(number, &commit)
        .await
        .map_err(|e| e.to_string())
}

/// One file's diff in one of the PR's commits.
#[tauri::command]
async fn code_review_commit_diff(
    core: State<'_, Core>,
    number: u64,
    commit: String,
    path: String,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.code_review_commit_diff(number, &commit, &path)
        .await
        .map_err(|e| e.to_string())
}

/// Adds a comment on a line or range to the Pending review.
#[tauri::command]
async fn add_review_comment(
    core: State<'_, Core>,
    number: u64,
    comment: editor_core::NewReviewComment,
) -> CommandResult<editor_core::PendingComment> {
    core.add_review_comment(number, comment)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_review_comment(
    core: State<'_, Core>,
    number: u64,
    id: u64,
    body: String,
) -> CommandResult<()> {
    core.edit_review_comment(number, id, &body)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remove_review_comment(core: State<'_, Core>, number: u64, id: u64) -> CommandResult<()> {
    core.remove_review_comment(number, id)
        .await
        .map_err(|e| e.to_string())
}

/// Records lines asked about with "Ask Claude", for their gutter marker.
#[tauri::command]
async fn add_review_question(
    core: State<'_, Core>,
    number: u64,
    question: editor_core::Question,
) -> CommandResult<()> {
    core.add_review_question(number, question)
        .await
        .map_err(|e| e.to_string())
}

/// Why a submit failed, as the Submit dialog reads it: GitHub's message and the files it named
/// (`submitFailed`), how many comments are outdated (`outdatedComments`), or just why (`other`).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmitError {
    kind: &'static str,
    message: String,
    paths: Vec<String>,
    count: usize,
}

impl From<CoreError> for SubmitError {
    fn from(e: CoreError) -> Self {
        let message = e.to_string();
        match e {
            CoreError::SubmitFailed { message, paths } => SubmitError {
                kind: "submitFailed",
                message,
                paths,
                count: 0,
            },
            CoreError::OutdatedComments { count } => SubmitError {
                kind: "outdatedComments",
                message,
                paths: vec![],
                count,
            },
            _ => SubmitError {
                kind: "other",
                message,
                paths: vec![],
                count: 0,
            },
        }
    }
}

/// Submits the Pending review with its verdict and summary, in one go.
#[tauri::command]
async fn submit_review(
    core: State<'_, Core>,
    number: u64,
    verdict: editor_core::Verdict,
    summary: String,
) -> Result<(), SubmitError> {
    core.submit_review(number, verdict, &summary)
        .await
        .map_err(SubmitError::from)
}

/// Replies to a thread on the PR's code, under its comment `comment_id`.
#[tauri::command]
async fn reply_to_thread(
    core: State<'_, Core>,
    number: u64,
    comment_id: u64,
    body: String,
) -> CommandResult<editor_core::PullRequestComment> {
    core.reply_to_thread(number, comment_id, &body)
        .await
        .map_err(|e| e.to_string())
}

/// Ticks (or unticks) a file of the PR Viewed on GitHub.
#[tauri::command]
async fn set_review_file_viewed(
    core: State<'_, Core>,
    number: u64,
    path: String,
    viewed: bool,
) -> CommandResult<()> {
    core.set_review_file_viewed(number, &path, viewed)
        .await
        .map_err(|e| e.to_string())
}

/// How many commits were pushed to the PR since the Review Worktree's head.
#[tauri::command]
async fn code_review_new_commits(core: State<'_, Core>, number: u64) -> CommandResult<u32> {
    core.code_review_new_commits(number)
        .await
        .map_err(|e| e.to_string())
}

/// Moves the Review Worktree to the PR's new head, the Pending review's comments with it.
#[tauri::command]
async fn refresh_code_review(
    core: State<'_, Core>,
    number: u64,
) -> CommandResult<editor_core::CodeReview> {
    core.refresh_code_review(number)
        .await
        .map_err(|e| e.to_string())
}

/// The Code review's Agent session (started, or reopened, if need be).
#[tauri::command]
async fn code_review_session(core: State<'_, Core>, number: u64) -> CommandResult<SessionId> {
    core.code_review_session(number)
        .await
        .map_err(|e| e.to_string())
}

/// "Claude review": asks the review session to review the whole PR.
#[tauri::command]
async fn claude_review(core: State<'_, Core>, number: u64) -> CommandResult<SessionId> {
    core.claude_review(number).await.map_err(|e| e.to_string())
}

/// "Ask Claude": the selected lines, with some around them, as an attachment.
#[tauri::command]
async fn ask_attachment(
    core: State<'_, Core>,
    number: u64,
    path: String,
    side: editor_core::DiffSide,
    start_line: Option<u32>,
    line: u32,
) -> CommandResult<Attachment> {
    core.ask_attachment(number, &path, side, start_line, line)
        .await
        .map_err(|e| e.to_string())
}

/// "Ask Claude" on lines of the changes beside a session: the lines, with some around them.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ask_attachment_in_worktree(
    core: State<'_, Core>,
    worktree: String,
    split: String,
    path: String,
    renamed_from: Option<String>,
    side: editor_core::DiffSide,
    start_line: Option<u32>,
    line: u32,
) -> CommandResult<Attachment> {
    core.ask_attachment_in_worktree(
        worktree.as_ref(),
        &split,
        &path,
        renamed_from.as_deref(),
        side,
        start_line,
        line,
    )
    .await
    .map_err(|e| e.to_string())
}

/// The PR number of a Review Worktree; None for any other Worktree.
#[tauri::command]
fn is_review_worktree(core: State<'_, Core>, worktree: String) -> Option<u64> {
    core.is_review_worktree(worktree.as_ref())
}

/// "Push" to a branch whose PR is open: commits what's left and pushes, its output to `on_progress`.
#[tauri::command]
async fn push_to_pull_request(
    core: State<'_, Core>,
    worktree: String,
    commit_message: String,
    even_if_working: bool,
    on_progress: Channel<editor_core::PullRequestProgress>,
) -> CommandResult<editor_core::PushToPullRequestOutcome> {
    core.push_to_pull_request(
        worktree.as_ref(),
        &commit_message,
        even_if_working,
        |progress| {
            let _ = on_progress.send(progress);
        },
    )
    .await
    .map_err(|e| e.to_string())
}

/// "Create PR": commits what's left, pushes, and opens the PR with the GitHub CLI.
#[tauri::command]
async fn create_pull_request(
    core: State<'_, Core>,
    worktree: String,
    request: editor_core::PullRequestRequest,
    on_progress: Channel<editor_core::PullRequestProgress>,
) -> CommandResult<editor_core::PullRequestOutcome> {
    core.create_pull_request(worktree.as_ref(), request, |progress| {
        let _ = on_progress.send(progress);
    })
    .await
    .map_err(|e| e.to_string())
}

/// One file's working change: staged (HEAD to the index) or not (the index to the file on disk).
#[tauri::command]
async fn diff_working(
    core: State<'_, Core>,
    worktree: String,
    path: String,
    renamed_from: Option<String>,
    change: editor_core::ChangeKind,
    staged: bool,
) -> CommandResult<Vec<editor_core::DiffLine>> {
    core.diff_working(
        worktree.as_ref(),
        &path,
        renamed_from.as_deref(),
        change,
        staged,
    )
    .await
    .map_err(|e| e.to_string())
}

/// Aborts the merge, rebase, cherry-pick or revert in progress.
#[tauri::command]
async fn abort_operation(core: State<'_, Core>, worktree: String) -> CommandResult<()> {
    core.abort_operation(worktree.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Throws away every change to one file (the drawer has asked).
#[tauri::command]
async fn git_discard(core: State<'_, Core>, worktree: String, path: String) -> CommandResult<()> {
    core.discard(worktree.as_ref(), &path)
        .await
        .map_err(|e| e.to_string())
}

/// The session's Edit notes waiting for its next prompt.
#[tauri::command]
fn edit_notes(
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Vec<editor_core::EditNote>> {
    core.edit_notes(session_id).map_err(|e| e.to_string())
}

/// The user removed an Edit note: the Agent isn't told about that change.
#[tauri::command]
fn remove_edit_note(
    core: State<'_, Core>,
    session_id: SessionId,
    path: String,
) -> CommandResult<()> {
    core.remove_edit_note(session_id, path.as_ref())
        .map_err(|e| e.to_string())
}

/// The oldest permission card waiting in the session (for the Board).
#[tauri::command]
fn pending_permission(
    core: State<'_, Core>,
    session_id: SessionId,
) -> CommandResult<Option<editor_core::PermissionRequest>> {
    core.pending_permission(session_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn answer_permission(
    core: State<'_, Core>,
    session_id: SessionId,
    tool_call_id: String,
    option_id: String,
) -> CommandResult<()> {
    core.answer_permission(session_id, &tool_call_id, &option_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_permission_mode(
    core: State<'_, Core>,
    session_id: SessionId,
    mode: PermissionMode,
) -> CommandResult<()> {
    core.set_permission_mode(session_id, mode)
        .await
        .map_err(|e| e.to_string())
}

/// Benchmark mode (ticket 05): `ORCHARD_BENCH` names a file the frontend's scripted scenario
/// appends phase markers to, so `scripts/bench-memory.ps1` knows when to measure.
#[tauri::command]
fn bench_mode() -> bool {
    std::env::var_os("ORCHARD_BENCH").is_some()
}

#[tauri::command]
fn bench_mark(phase: String) -> CommandResult<()> {
    use std::io::Write;
    let Some(path) = std::env::var_os("ORCHARD_BENCH") else {
        return Ok(());
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    writeln!(file, "{phase}").map_err(|e| e.to_string())
}

/// Shows an OS notification about a session; clicking it opens that session's Tab.
#[tauri::command]
fn notify_session(app: AppHandle, session_id: SessionId, title: String, body: String) {
    notifications::notify(app, notifications::Opens::Session(session_id), title, body);
}

/// An OS notification for a reminder that's due; clicking it opens the Dashboard.
#[tauri::command]
fn notify_reminder(app: AppHandle, title: String, body: String) {
    notifications::notify(app, notifications::Opens::Dashboard, title, body);
}

#[tauri::command]
async fn transcript_page_before(
    core: State<'_, Core>,
    session_id: SessionId,
    before: usize,
) -> CommandResult<TranscriptPage> {
    core.transcript_page_before(session_id, before)
        .map_err(|e| e.to_string())
}

/// No Tab visible in view `slot` (a Worktree without sessions is selected there, or a column
/// closed), or in any slot without one: the Tab shown there stops streaming.
#[tauri::command]
fn hide_tabs(core: State<'_, Core>, slot: Option<String>) {
    match slot {
        Some(slot) => core.hide_tab_in(&slot),
        None => core.hide_tabs(),
    }
}

/// Makes a session the visible Tab of view `slot` (default: the Tabs view's) and streams its
/// transcript over a dedicated channel; the Tab that slot showed stops streaming. Async so the
/// core's streaming task runs on Tauri's runtime.
#[tauri::command]
async fn show_session(
    core: State<'_, Core>,
    session_id: SessionId,
    slot: Option<String>,
    on_batch: Channel<Vec<TranscriptDelta>>,
) -> CommandResult<()> {
    let slot = slot.as_deref().unwrap_or(editor_core::TABS_SLOT);
    let mut stream = core
        .show_session_in(slot, session_id)
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn(async move {
        while let Some(batch) = stream.next().await {
            if on_batch.send(batch).is_err() {
                break;
            }
        }
    });
    Ok(())
}

/// Every running shell, oldest first.
#[tauri::command(async)]
fn terminals(core: State<'_, Core>) -> Vec<TerminalInfo> {
    core.terminals()
}

/// Shows a shell of the Worktree in view slot `slot`'s Terminal panel: `id` if it still runs
/// there, else the Worktree's oldest, else a new one (`cols` x `rows`). Its output streams over a
/// dedicated channel: what it kept first, then what it prints, whatever has arrived sent in one
/// go. Whatever the slot showed before stops sending there.
#[tauri::command]
async fn open_terminal(
    core: State<'_, Core>,
    slot: String,
    worktree: PathBuf,
    id: Option<TerminalId>,
    cols: u16,
    rows: u16,
    on_output: Channel<Vec<TerminalOutput>>,
) -> CommandResult<TerminalInfo> {
    let (info, stream) = core
        .open_terminal(&slot, &worktree, id, cols, rows)
        .await
        .map_err(|e| e.to_string())?;
    forward_terminal(stream, on_output);
    Ok(info)
}

/// Starts another shell in the Worktree and shows it in view slot `slot`'s Terminal panel.
#[tauri::command]
async fn new_terminal(
    core: State<'_, Core>,
    slot: String,
    worktree: PathBuf,
    cols: u16,
    rows: u16,
    on_output: Channel<Vec<TerminalOutput>>,
) -> CommandResult<TerminalInfo> {
    let (info, stream) = core
        .new_terminal(&slot, &worktree, cols, rows)
        .await
        .map_err(|e| e.to_string())?;
    forward_terminal(stream, on_output);
    Ok(info)
}

fn forward_terminal(mut stream: TerminalStream, on_output: Channel<Vec<TerminalOutput>>) {
    tauri::async_runtime::spawn(async move {
        while let Some(first) = stream.next().await {
            let mut batch = vec![first];
            batch.extend(std::iter::from_fn(|| stream.try_next()));
            if on_output.send(batch).is_err() {
                break;
            }
        }
    });
}

#[tauri::command]
fn terminal_input(core: State<'_, Core>, id: TerminalId, data: String) -> CommandResult<()> {
    core.terminal_input(id, &data).map_err(|e| e.to_string())
}

#[tauri::command]
fn resize_terminal(
    core: State<'_, Core>,
    id: TerminalId,
    cols: u16,
    rows: u16,
) -> CommandResult<()> {
    core.resize_terminal(id, cols, rows)
        .map_err(|e| e.to_string())
}

/// Runs the repo's Action `name` in the Worktree (restarting it if it runs there): its new shells.
#[tauri::command]
async fn run_action(
    core: State<'_, Core>,
    worktree: PathBuf,
    name: String,
) -> CommandResult<Vec<TerminalInfo>> {
    core.run_action(&worktree, &name)
        .await
        .map_err(|e| e.to_string())
}

/// Stops an Action's shell and runs its command again in a new one.
#[tauri::command]
async fn restart_terminal(core: State<'_, Core>, id: TerminalId) -> CommandResult<TerminalInfo> {
    core.restart_terminal(id).await.map_err(|e| e.to_string())
}

/// View slot `slot`'s Terminal panel is hidden; the shells keep running.
#[tauri::command]
fn hide_terminal(core: State<'_, Core>, slot: String) {
    core.hide_terminal(&slot);
}

/// Stops a shell and everything it started.
#[tauri::command]
async fn close_terminal(core: State<'_, Core>, id: TerminalId) -> CommandResult<()> {
    core.close_terminal(id).await;
    Ok(())
}

/// The open Workspace's Reminders, oldest first.
#[tauri::command]
fn reminders(core: State<'_, Core>) -> CommandResult<Vec<Reminder>> {
    core.reminders().map_err(|e| e.to_string())
}

/// `due`: when to notify, in ms since the Unix epoch.
#[tauri::command]
fn add_reminder(core: State<'_, Core>, text: String, due: Option<u64>) -> CommandResult<Reminder> {
    core.add_reminder(&text, due).map_err(|e| e.to_string())
}

/// Sets the time a reminder is due (`None` takes it away).
#[tauri::command]
fn set_reminder_due(core: State<'_, Core>, id: u64, due: Option<u64>) -> CommandResult<()> {
    core.set_reminder_due(id, due).map_err(|e| e.to_string())
}

/// Ticks a reminder off, or back on.
#[tauri::command]
fn set_reminder_done(core: State<'_, Core>, id: u64, done: bool) -> CommandResult<()> {
    core.set_reminder_done(id, done).map_err(|e| e.to_string())
}

#[tauri::command]
fn remove_reminder(core: State<'_, Core>, id: u64) -> CommandResult<()> {
    core.remove_reminder(id).map_err(|e| e.to_string())
}

/// Removes the reminders ticked off.
#[tauri::command]
fn clear_done_reminders(core: State<'_, Core>) -> CommandResult<()> {
    core.clear_done_reminders().map_err(|e| e.to_string())
}

/// The identifier the app had as Agent Editor, which names its old config and data folders.
const OLD_IDENTIFIER: &str = "dev.agent-editor.app";

/// Moves a folder from before the rename to Orchard into place, unless Orchard already has one.
fn adopt_old_dir(dir: Option<std::path::PathBuf>) {
    let Some(dir) = dir else { return };
    let Some(old) = dir.parent().map(|parent| parent.join(OLD_IDENTIFIER)) else {
        return;
    };
    if !dir.exists() && old.is_dir() {
        let _ = std::fs::rename(&old, &dir);
    }
}

fn main() {
    // Each Agent session's Claude Code starts this executable again as the Reminders' MCP server.
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some(editor_core::REMINDERS_MCP_ARG) {
        let stdin = std::io::stdin().lock();
        if let Err(err) = editor_core::serve_reminders_mcp(args, stdin, std::io::stdout()) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // A closed window's files are no longer open (however it closed).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<Core>().window_closed(window.label());
            }
        })
        // A (re)loading page has nothing open yet: its editors say again what they open.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                webview.state::<Core>().page_loading(webview.label());
            }
        })
        .setup(|app| {
            // On Windows both are the same folder, so the second finds it already moved.
            adopt_old_dir(app.path().app_config_dir().ok());
            adopt_old_dir(app.path().app_data_dir().ok());
            let core = Core::new(CoreConfig {
                settings_path: app
                    .path()
                    .app_config_dir()
                    .ok()
                    .map(|dir| dir.join("settings.toml")),
                // The benchmark starts from nothing each run (and leaves nothing behind).
                state_path: app
                    .path()
                    .app_data_dir()
                    .ok()
                    .filter(|_| !bench_mode())
                    .map(|dir| dir.join("state.json")),
                // Next to it, each Agent session's start and state changes (issue 47, for 46).
                session_log_path: app
                    .path()
                    .app_data_dir()
                    .ok()
                    .filter(|_| !bench_mode())
                    .map(|dir| dir.join("sessions.jsonl")),
                // And copies of the images sent in prompts, which the transcript shows.
                sent_images_path: app
                    .path()
                    .app_data_dir()
                    .ok()
                    .filter(|_| !bench_mode())
                    .map(|dir| dir.join("sent-images")),
                // And the Reminders, which each Agent session can add to through this executable
                // started as their MCP server.
                reminders_path: app
                    .path()
                    .app_data_dir()
                    .ok()
                    .filter(|_| !bench_mode())
                    .map(|dir| dir.join("reminders.json")),
                reminders_server: std::env::current_exe().ok().map(|exe| AdapterCommand {
                    program: exe,
                    args: vec![editor_core::REMINDERS_MCP_ARG.into()],
                    env: vec![],
                }),
                ..CoreConfig::new(adapter_command(app.path().app_data_dir().ok().as_deref()))
            });
            let mut events = core.subscribe();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tokio::sync::broadcast::error::RecvError;
                loop {
                    match events.recv().await {
                        Ok(event) => {
                            let _ = handle.emit("core-event", event);
                        }
                        // Fell behind (e.g. a noisy setup): skip what was missed, keep relaying.
                        Err(RecvError::Lagged(_)) => continue,
                        Err(RecvError::Closed) => break,
                    }
                }
            });
            app.manage(core);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            prerequisites,
            adapter_missing,
            install_adapter,
            default_workspace_path,
            open_workspace,
            workspace_for,
            create_repository,
            close_pop_outs,
            recent_workspaces,
            remove_recent_workspace,
            pick_folder,
            pick_files,
            new_session,
            new_session_in,
            worktrees,
            refresh_worktrees,
            create_worktree,
            merge_overview,
            removal_check,
            remove_worktree,
            branches,
            branches_as_fetched,
            suggest_branch_name,
            default_start_point,
            settings,
            open_repo_settings,
            repo_settings,
            claude_accounts,
            log_in_claude,
            claude_login_code,
            cancel_claude_login,
            new_claude_account,
            installed_fonts,
            installed_node,
            change_setting,
            read_file,
            find_definition,
            document_opened,
            document_changed,
            document_closed,
            open_documents,
            diff_with_disk,
            show_where_open,
            pop_out,
            collect_pop_out,
            update_pop_out,
            save_file,
            setups,
            retry_setup,
            start_anyway,
            send_prompt,
            queue_prompt,
            queued_prompt,
            take_queued_prompt,
            cancel_turn,
            attach_file,
            attach_data,
            sent_image,
            attach_clipboard_image,
            sessions,
            show_worktree,
            find_files,
            list_dir,
            close_tab,
            close_and_forget,
            clear_session,
            recent_sessions,
            reopen_session,
            other_conversations,
            open_conversation,
            reopen_last_closed,
            last_active_session,
            memory_usage,
            suspend_session,
            resume_session,
            answer_permission,
            pending_permission,
            edit_notes,
            remove_edit_note,
            git_status,
            git_stage,
            git_unstage,
            git_stage_all,
            git_unstage_all,
            git_commit,
            git_discard,
            git_fetch,
            git_push,
            git_pull,
            merge_from_origin,
            window_focused,
            switch_branch,
            abort_operation,
            changes_vs_base,
            set_base,
            diff_vs_base,
            diff_working,
            review,
            review_diff,
            commit_changes,
            commit_diff,
            create_pull_request,
            open_pull_request,
            pull_request_details,
            my_pull_requests,
            my_done_pull_requests,
            github_rate_limited_until,
            worktree_attention,
            review_requests,
            statistics,
            statistics_period,
            set_statistics_period,
            failing_check_prompt,
            review_feedback_prompt,
            code_rabbit_comments,
            claude_comments,
            code_rabbit_prompt,
            merge_conflicts,
            merge_conflict_prompt,
            rerun_checks,
            push_to_pull_request,
            open_code_review,
            code_review_diff,
            code_review_commit,
            code_review_commit_diff,
            add_review_comment,
            edit_review_comment,
            remove_review_comment,
            add_review_question,
            submit_review,
            reply_to_thread,
            set_review_file_viewed,
            code_review_new_commits,
            refresh_code_review,
            code_review_session,
            claude_review,
            ask_attachment,
            ask_attachment_in_worktree,
            is_review_worktree,
            set_permission_mode,
            transcript_page_before,
            notify_session,
            bench_mode,
            bench_mark,
            show_session,
            hide_tabs,
            pinned_worktrees,
            set_pinned,
            column_shares,
            set_column_shares,
            available_commands,
            session_usage,
            terminals,
            open_terminal,
            new_terminal,
            terminal_input,
            resize_terminal,
            hide_terminal,
            run_action,
            restart_terminal,
            close_terminal,
            reminders,
            add_reminder,
            set_reminder_due,
            set_reminder_done,
            notify_reminder,
            remove_reminder,
            clear_done_reminders
        ])
        .run(tauri::generate_context!())
        .expect("error while running the editor");
}
