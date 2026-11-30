//! A repo's Agent sessions run under the Claude account its settings choose (`claude_config_dir`),
//! so a work repo can use the company's account beside personal repos on the user's own.

mod support;

use editor_core::{ClaudeAccount, CoreEvent, LoginState, SessionState, SettingChange};
use support::*;

const ECHO: &str = r#"{"turns":[]}"#;

/// The `CLAUDE_CONFIG_DIR` each fake agent process started with, in order.
fn started_with(fake: &FakeAgent) -> Vec<Option<String>> {
    fake.log()
        .iter()
        .filter(|m| m.get("started").is_some())
        .map(|m| m["claudeConfigDir"].as_str().map(str::to_owned))
        .collect()
}

async fn current_account(core: &editor_core::Core) -> ClaudeAccount {
    let accounts = core.claude_accounts().await.unwrap();
    let current: Vec<_> = accounts.into_iter().filter(|a| a.current).collect();
    assert_eq!(current.len(), 1, "{current:?}");
    current.into_iter().next().unwrap()
}

/// The next `ClaudeLogin` state.
async fn login_state(events: &mut tokio::sync::broadcast::Receiver<CoreEvent>) -> LoginState {
    next_event(events, "a Claude login state", |event| match event {
        CoreEvent::ClaudeLogin { state, .. } => Some(state),
        _ => None,
    })
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn the_agent_runs_under_the_repos_claude_account() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let work = tempfile::tempdir().unwrap();
    std::fs::write(
        work.path().join(".claude.json"),
        r#"{"oauthAccount":{"emailAddress":"me@work.com","organizationName":"Work"}}"#,
    )
    .unwrap();
    let core = core_with_settings(&fake, "");
    core.open_workspace(repo.path()).await.unwrap();
    core.change_setting(SettingChange::ClaudeConfigDir {
        path: Some(work.path().display().to_string()),
    })
    .await
    .unwrap();

    let account = current_account(&core).await;
    assert_eq!(account.config_dir, work.path());
    assert!(!account.default);
    assert_eq!(account.email.as_deref(), Some("me@work.com"));

    core.new_session().await.unwrap();
    assert_eq!(
        started_with(&fake),
        [Some(work.path().display().to_string())]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_stays_on_its_account_after_the_setting_changes() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let work = tempfile::tempdir().unwrap();
    let work_dir = Some(work.path().display().to_string());
    let core = core_with_settings(&fake, "");
    core.open_workspace(repo.path()).await.unwrap();
    core.change_setting(SettingChange::ClaudeConfigDir {
        path: work_dir.clone(),
    })
    .await
    .unwrap();
    let mut events = core.subscribe();
    let on_work = core.new_session().await.unwrap();
    core.send_prompt(on_work, "one").await.unwrap();
    states_until(&mut events, on_work, SessionState::Idle).await;

    // Back to the default account: new sessions get an adapter of their own.
    core.change_setting(SettingChange::ClaudeConfigDir { path: None })
        .await
        .unwrap();
    assert!(current_account(&core).await.default);
    let on_default = core.new_session().await.unwrap();
    assert_eq!(started_with(&fake), [work_dir.clone(), None]);
    assert_eq!(
        core.session_info(on_work).unwrap().state,
        SessionState::Idle,
        "the work account's adapter still runs its session"
    );

    // Its conversation is under the work account, so that's where it's resumed.
    core.suspend_session(on_work).await.unwrap();
    core.send_prompt(on_work, "two").await.unwrap();
    states_until(&mut events, on_work, SessionState::Idle).await;
    assert_eq!(started_with(&fake), [work_dir.clone(), None, work_dir]);
    assert_eq!(fake.received("session/resume").len(), 1);
    assert_eq!(
        core.session_info(on_default).unwrap().state,
        SessionState::Idle
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restored_tab_is_resumed_on_the_account_it_was_started_with() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let work = tempfile::tempdir().unwrap();
    let work_dir = Some(work.path().display().to_string());
    let core_with_both = || {
        editor_core::Core::new(editor_core::CoreConfig {
            settings_path: Some(fake.settings_path()),
            state_path: Some(fake.state_path()),
            ..editor_core::CoreConfig::new(fake.command())
        })
    };
    std::fs::write(fake.settings_path(), "").unwrap();
    {
        let core = core_with_both();
        core.open_workspace(repo.path()).await.unwrap();
        core.change_setting(SettingChange::ClaudeConfigDir {
            path: work_dir.clone(),
        })
        .await
        .unwrap();
        let mut events = core.subscribe();
        let id = core.new_session().await.unwrap();
        core.send_prompt(id, "one").await.unwrap();
        states_until(&mut events, id, SessionState::Idle).await;
        core.change_setting(SettingChange::ClaudeConfigDir { path: None })
            .await
            .unwrap();
    }

    let core = core_with_both();
    core.open_workspace(repo.path()).await.unwrap();
    let id = core.sessions()[0].id;
    let mut events = core.subscribe();
    core.send_prompt(id, "two").await.unwrap();
    states_until(&mut events, id, SessionState::Idle).await;
    assert_eq!(started_with(&fake).last(), Some(&work_dir));
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_logs_in_to_the_repos_account_with_the_code_from_the_login_page() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let work = tempfile::tempdir().unwrap();
    let work_dir = work.path().join("account");
    let core = core_with_settings(&fake, "");
    core.open_workspace(repo.path()).await.unwrap();
    core.change_setting(SettingChange::ClaudeConfigDir {
        path: Some(work_dir.display().to_string()),
    })
    .await
    .unwrap();
    assert_eq!(current_account(&core).await.email, None, "not connected");

    let mut events = core.subscribe();
    core.log_in_claude().await.unwrap();
    assert_eq!(
        login_state(&mut events).await,
        LoginState::Waiting { url: None }
    );
    assert_eq!(
        login_state(&mut events).await,
        LoginState::Waiting {
            url: Some("https://claude.example/oauth/authorize?code=true".into())
        }
    );
    core.claude_login_code("me@work.com");
    assert_eq!(login_state(&mut events).await, LoginState::Done);
    let account = current_account(&core).await;
    assert_eq!(account.config_dir, work_dir, "its folder was made for it");
    assert_eq!(account.email.as_deref(), Some("me@work.com"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_login_says_why_and_a_cancelled_one_stops() {
    let repo = git_repo();
    let fake = FakeAgent::new(ECHO);
    let work = tempfile::tempdir().unwrap();
    let core = core_with_settings(&fake, "");
    core.open_workspace(repo.path()).await.unwrap();
    core.change_setting(SettingChange::ClaudeConfigDir {
        path: Some(work.path().display().to_string()),
    })
    .await
    .unwrap();
    let mut events = core.subscribe();

    core.log_in_claude().await.unwrap();
    core.claude_login_code("fail");
    let failed = loop {
        match login_state(&mut events).await {
            LoginState::Waiting { .. } => continue,
            other => break other,
        }
    };
    assert_eq!(
        failed,
        LoginState::Failed {
            message: "Login failed: invalid code".into()
        }
    );

    core.log_in_claude().await.unwrap();
    core.cancel_claude_login();
    let cancelled = loop {
        match login_state(&mut events).await {
            LoginState::Waiting { .. } => continue,
            other => break other,
        }
    };
    assert_eq!(cancelled, LoginState::Cancelled);
    assert_eq!(current_account(&core).await.email, None);
}
