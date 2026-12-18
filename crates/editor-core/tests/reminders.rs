//! The Reminders: each Workspace's list of things the user means to do later, added on the
//! Dashboard or by an Agent session through the editor's MCP server.

mod support;

use std::path::Path;

use editor_core::{
    serve_reminders_mcp, AdapterCommand, Core, CoreConfig, CoreError, CoreEvent, Reminder,
    REMINDERS_MCP_ARG,
};
use serde_json::{json, Value};
use support::*;

const ECHO: &str = r#"{"turns":[]}"#;

fn reminders_path(fake: &FakeAgent) -> std::path::PathBuf {
    fake.state_path().with_file_name("reminders.json")
}

/// A core keeping its Reminders in the fake agent's temp folder, and giving its sessions the
/// Reminders' MCP server; a second one made the same way is the editor after a restart.
fn core_with_reminders(fake: &FakeAgent) -> Core {
    Core::new(CoreConfig {
        reminders_path: Some(reminders_path(fake)),
        reminders_server: Some(AdapterCommand {
            program: "/opt/orchard/orchard".into(),
            args: vec![REMINDERS_MCP_ARG.into()],
            env: vec![],
        }),
        ..CoreConfig::new(fake.command())
    })
}

fn texts(reminders: &[Reminder]) -> Vec<(&str, bool)> {
    reminders
        .iter()
        .map(|r| (r.text.as_str(), r.done))
        .collect()
}

/// Runs the MCP server over `requests` (one JSON-RPC message each), as an Agent session's Claude
/// Code would: its replies.
fn mcp(file: &Path, workspace: &Path, worktree: &Path, requests: &[Value]) -> Vec<Value> {
    let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
    let mut output = Vec::new();
    let args = [
        "--file",
        &file.display().to_string(),
        "--workspace",
        &workspace.display().to_string(),
        "--worktree",
        &worktree.display().to_string(),
    ]
    .map(String::from);
    serve_reminders_mcp(args, input.as_bytes(), &mut output).unwrap();
    String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn call(id: u64, tool: &str, arguments: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": tool, "arguments": arguments } })
}

fn text_of(reply: &Value) -> &str {
    reply["result"]["content"][0]["text"].as_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_user_adds_ticks_off_and_removes_reminders_and_they_outlive_a_restart() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    core.open_workspace(repo.path()).await.unwrap();
    let mut events = core.subscribe();

    let first = core
        .add_reminder("  Ask Sam about the release  ", None)
        .unwrap();
    assert_eq!(first.text, "Ask Sam about the release", "trimmed");
    assert_eq!(first.worktree, None, "the user added it");
    let announced = next_event(&mut events, "the new reminder", |e| match e {
        CoreEvent::RemindersChanged { reminders } => Some(reminders),
        _ => None,
    })
    .await;
    assert_eq!(texts(&announced), [("Ask Sam about the release", false)]);

    let second = core.add_reminder("Bump the lockfile", None).unwrap();
    core.add_reminder("Write the changelog", None).unwrap();
    assert!(matches!(
        core.add_reminder("   ", None),
        Err(CoreError::Reminders(_))
    ));
    core.set_reminder_done(first.id, true).unwrap();
    core.remove_reminder(second.id).unwrap();
    assert!(matches!(
        core.remove_reminder(second.id),
        Err(CoreError::UnknownReminder)
    ));
    assert_eq!(
        texts(&core.reminders().unwrap()),
        [
            ("Ask Sam about the release", true),
            ("Write the changelog", false)
        ]
    );

    drop(core);
    let restarted = core_with_reminders(&fake);
    restarted.open_workspace(repo.path()).await.unwrap();
    restarted.clear_done_reminders().unwrap();
    assert_eq!(
        texts(&restarted.reminders().unwrap()),
        [("Write the changelog", false)]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn each_workspace_has_its_own_reminders() {
    let (one, two) = (git_repo(), git_repo());
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);

    core.open_workspace(one.path()).await.unwrap();
    core.add_reminder("For the first repo", None).unwrap();
    core.open_workspace(two.path()).await.unwrap();
    assert!(core.reminders().unwrap().is_empty());
    core.add_reminder("For the second repo", None).unwrap();

    core.open_workspace(one.path()).await.unwrap();
    assert_eq!(
        texts(&core.reminders().unwrap()),
        [("For the first repo", false)]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_reminders_file_there_are_none_to_add() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with(&fake);
    core.open_workspace(repo.path()).await.unwrap();

    assert!(core.reminders().unwrap().is_empty());
    assert!(matches!(
        core.add_reminder("Anything", None),
        Err(CoreError::NoRemindersFile)
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn each_agent_session_is_given_the_reminders_mcp_server() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    let root = core.open_workspace(repo.path()).await.unwrap().root;

    core.new_session().await.unwrap();

    let new = fake.received("session/new");
    let servers = &new[0]["params"]["mcpServers"];
    assert_eq!(
        servers,
        &json!([{
            "name": "orchard",
            "command": "/opt/orchard/orchard",
            "args": [
                REMINDERS_MCP_ARG,
                "--file", reminders_path(&fake),
                "--workspace", root,
                "--worktree", root,
            ],
            "env": [],
        }])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_reminders_server_sessions_get_no_mcp_servers() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with(&fake);
    core.open_workspace(repo.path()).await.unwrap();

    core.new_session().await.unwrap();

    assert_eq!(
        fake.received("session/new")[0]["params"]["mcpServers"],
        json!([])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_adds_lists_and_completes_reminders_and_the_editor_shows_them() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    let root = core.open_workspace(repo.path()).await.unwrap().root;
    core.add_reminder("Mine", None).unwrap();
    let mut events = core.subscribe();

    let replies = mcp(
        &reminders_path(&fake),
        &root,
        &root,
        &[
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "claude-code", "version": "2" } } }),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            call(
                3,
                "add_reminder",
                json!({ "text": "Rotate the staging token" }),
            ),
            call(
                8,
                "add_reminder",
                json!({ "text": "Bad time", "at": "tomorrow" }),
            ),
            call(4, "list_reminders", json!({})),
            call(5, "complete_reminder", json!({ "id": 1 })),
            call(6, "complete_reminder", json!({ "id": 99 })),
            json!({ "jsonrpc": "2.0", "id": 7, "method": "resources/list" }),
        ],
    );

    assert_eq!(replies.len(), 8, "none to the notification: {replies:?}");
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(replies[0]["result"]["serverInfo"]["name"], "orchard");
    let tools: Vec<&str> = replies[1]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tools,
        ["add_reminder", "list_reminders", "complete_reminder"]
    );
    assert_eq!(
        text_of(&replies[2]),
        "Added reminder #2: Rotate the staging token"
    );
    assert_eq!(
        replies[3]["result"]["isError"], true,
        "a time that isn't one"
    );
    assert!(
        text_of(&replies[4]).starts_with("#1 [ ] Mine\n#2 [ ] Rotate the staging token\n(It's ")
    );
    assert_eq!(text_of(&replies[5]), "Reminder #1 is done.");
    assert_eq!(replies[6]["result"]["isError"], true);
    assert_eq!(replies[7]["error"]["code"], -32601);

    // The editor sees the file change and shows what the Agent did.
    let shown = next_event(&mut events, "the Agent's reminder", |e| match e {
        CoreEvent::RemindersChanged { reminders } if reminders.len() == 2 && reminders[0].done => {
            Some(reminders)
        }
        _ => None,
    })
    .await;
    assert_eq!(
        texts(&shown),
        [("Mine", true), ("Rotate the staging token", false)]
    );
    assert_eq!(
        shown[1].worktree.as_deref(),
        Some(root.as_path()),
        "added by an Agent there"
    );
    let added = next_event(&mut events, "the Agent's reminder as news", |e| match e {
        CoreEvent::ReminderAdded { reminder } => Some(reminder),
        _ => None,
    })
    .await;
    assert_eq!(added.text, "Rotate the staging token");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_the_user_adds_is_no_news() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    core.open_workspace(repo.path()).await.unwrap();
    let mut events = core.subscribe();

    core.add_reminder("Mine", None).unwrap();
    core.add_reminder("Marker", Some(now_millis())).unwrap();

    let first_news = next_event(&mut events, "news", |e| match e {
        CoreEvent::ReminderAdded { reminder } => Some((false, reminder.text)),
        CoreEvent::ReminderDue { reminder } => Some((true, reminder.text)),
        _ => None,
    })
    .await;
    assert_eq!(first_news, (true, "Marker".into()), "only the due one");
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

async fn next_due(events: &mut tokio::sync::broadcast::Receiver<CoreEvent>) -> Reminder {
    next_event(events, "a due reminder", |e| match e {
        CoreEvent::ReminderDue { reminder } => Some(reminder),
        _ => None,
    })
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_notifies_once_when_its_time_comes() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    core.open_workspace(repo.path()).await.unwrap();
    let mut events = core.subscribe();

    let soon = core
        .add_reminder("Check the deploy", Some(now_millis() + 300))
        .unwrap();
    core.add_reminder("Later", Some(now_millis() + 3_600_000))
        .unwrap();
    core.add_reminder("No time", None).unwrap();
    let done = core
        .add_reminder("Already done", Some(now_millis() + 100))
        .unwrap();
    core.set_reminder_done(done.id, true).unwrap();

    let due = next_due(&mut events).await;
    assert_eq!(due.id, soon.id);
    assert!(core.reminders().unwrap()[0].notified);

    // Not again after a restart; again once given a new time.
    drop(core);
    let restarted = core_with_reminders(&fake);
    let mut events = restarted.subscribe();
    restarted.open_workspace(repo.path()).await.unwrap();
    restarted
        .set_reminder_due(soon.id, Some(now_millis() + 200))
        .unwrap();
    let due = next_due(&mut events).await;
    assert_eq!(due.id, soon.id, "only the one given a new time: {due:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_due_while_the_editor_was_closed_notifies_when_its_workspace_opens() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    // Written as an Agent's MCP server would, with no editor running.
    let root = {
        let core = core_with_reminders(&fake);
        core.open_workspace(repo.path()).await.unwrap().root
    };
    mcp(
        &reminders_path(&fake),
        &root,
        &root,
        &[call(
            1,
            "add_reminder",
            json!({ "text": "Missed", "in_minutes": 0 }),
        )],
    );

    let core = core_with_reminders(&fake);
    let mut events = core.subscribe();
    core.open_workspace(repo.path()).await.unwrap();

    assert_eq!(next_due(&mut events).await.text, "Missed");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_gives_a_reminder_a_time_from_now_or_a_clock_time() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let core = core_with_reminders(&fake);
    let root = core.open_workspace(repo.path()).await.unwrap().root;
    let mut events = core.subscribe();
    let before = now_millis();

    let replies = mcp(
        &reminders_path(&fake),
        &root,
        &root,
        &[
            call(
                1,
                "add_reminder",
                json!({ "text": "Soon", "in_minutes": 0.005 }),
            ),
            call(
                2,
                "add_reminder",
                json!({ "text": "At three", "at": "2099-12-18T16:00:00+01:00" }),
            ),
        ],
    );

    assert!(
        text_of(&replies[1]).contains("(due 2099-12-18T15:00Z, in "),
        "{replies:?}"
    );
    let listed = core.reminders().unwrap();
    assert!(listed[0].due.unwrap() >= before + 300);
    assert_eq!(next_due(&mut events).await.text, "Soon");
}
