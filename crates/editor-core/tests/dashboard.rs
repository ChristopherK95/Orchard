//! Issue 43: what the Dashboard shows that the core works out — the Worktrees that need attention,
//! with real `git` and a bare origin, and what's asked of GitHub (a fake `gh` here).

mod support;

use std::path::{Path, PathBuf};
use std::process::Command;

use editor_core::{AttentionReason, Core, GitOperation, NewWorktree};
use support::*;

async fn new_worktree(core: &Core, name: &str) -> PathBuf {
    core.create_worktree(NewWorktree::NewBranch {
        name: name.into(),
        start_point: None,
    })
    .await
    .unwrap()
    .worktree
    .path
}

/// A commit in `dir` that writes `text` to `file`.
fn commit_file(dir: &Path, file: &str, text: &str) {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", "--", file]);
    commit(dir, &format!("write {file}"));
}

#[tokio::test(flavor = "multi_thread")]
async fn worktrees_needing_attention_are_listed_with_every_reason() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    // Pushed once, then one more commit and two files not committed.
    let a = new_worktree(&core, "a").await;
    git(&a, &["push", "--quiet", "-u", "origin", "a"]);
    commit(&a, "not pushed");
    std::fs::write(a.join("one.txt"), "1").unwrap();
    std::fs::write(a.join("two.txt"), "2").unwrap();

    // Never pushed, one commit since its Base.
    let b = new_worktree(&core, "b").await;
    commit(&b, "only here");

    // Left in the middle of a rebase that conflicts.
    let c = new_worktree(&core, "c").await;
    git(&c, &["checkout", "--quiet", "-b", "c-other"]);
    commit_file(&c, "x.txt", "other\n");
    git(&c, &["checkout", "--quiet", "c"]);
    commit_file(&c, "x.txt", "mine\n");
    let rebase = Command::new("git")
        .args(["rebase", "c-other"])
        .current_dir(&c)
        .output()
        .unwrap();
    assert!(!rebase.status.success(), "the rebase conflicts");

    // Tracking a branch origin has moved on from.
    setup.push_to_origin("d", "first");
    let d = core
        .create_worktree(NewWorktree::ExistingBranch {
            name: "origin/d".into(),
        })
        .await
        .unwrap()
        .worktree
        .path;
    setup.push_to_origin("d", "second");
    git(&d, &["fetch", "--quiet"]);

    let listed = core.worktree_attention(None).await.unwrap();
    let reasons = |path: &Path| {
        listed
            .iter()
            .find(|w| w.path == path)
            .map(|w| w.reasons.clone())
    };
    assert_eq!(
        reasons(&root),
        None,
        "the main checkout is clean and pushed"
    );
    assert_eq!(
        reasons(&a),
        Some(vec![
            AttentionReason::Uncommitted { files: 2 },
            AttentionReason::Unpushed { commits: 1 },
        ])
    );
    assert_eq!(
        reasons(&b),
        Some(vec![AttentionReason::NoUpstream { commits: 1 }])
    );
    assert!(
        reasons(&c).unwrap().contains(&AttentionReason::Operation {
            operation: GitOperation::Rebase
        }),
        "{listed:?}"
    );
    assert_eq!(
        reasons(&d),
        Some(vec![AttentionReason::Behind { commits: 1 }])
    );
    let a_row = listed.iter().find(|w| w.path == a).unwrap();
    assert_eq!(a_row.branch.as_deref(), Some("a"));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn review_requests_are_asked_of_gh_for_the_user_directly() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let gh = FakeGh::new(
        r#"cat <<'JSON'
{"data":{"viewer":{"login":"me"},"search":{"nodes":[
  {"number":3,"title":"Fix it","url":"https://github.com/o/r/pull/3","author":{"login":"ann"},
   "headRefName":"fix","latestReviews":{"nodes":[]},
   "timelineItems":{"nodes":[{"createdAt":"2026-10-08T12:00:00Z","requestedReviewer":{"login":"me"}}]},
   "commits":{"nodes":[]}}]}}}
JSON"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let requests = core.review_requests(&root).await.unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].number, 3);
    assert_eq!(requests[0].author, "ann");
    assert_eq!(
        requests[0].requested_at.as_deref(),
        Some("2026-10-08T12:00:00Z")
    );
    assert!(!requests[0].re_requested);

    let args = gh.args();
    assert_eq!(&args[..2], ["api", "graphql"], "{args:?}");
    assert!(
        args.iter().any(|a| a.contains("user-review-requested:@me")
            && a.contains("draft:false")
            && a.contains("is:open")),
        "{args:?}"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn failing_check_logs_are_asked_of_gh_per_failed_job() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    // The failed job's link says job 1; the run's jobs say it's 777.
    let gh = FakeGh::new(
        r#"case "$1 $2" in
"pr view") cat <<'JSON'
{"title":"Fix the parser","statusCheckRollup":[
  {"__typename":"CheckRun","name":"test","workflowName":"CI","status":"COMPLETED","conclusion":"FAILURE",
   "detailsUrl":"https://github.com/o/r/actions/runs/55/job/1","startedAt":"2026-10-08T12:00:00Z"},
  {"__typename":"CheckRun","name":"lint","workflowName":"CI","status":"COMPLETED","conclusion":"SUCCESS",
   "detailsUrl":"https://github.com/o/r/actions/runs/55/job/2","startedAt":"2026-10-08T12:00:00Z"}]}
JSON
;;
"run view")
  case "$*" in
  *--log-failed*) printf 'test\tRun tests\tassertion failed: parse("1+")\n' ;;
  *) printf '777\ttest\n778\tlint\n' ;;
  esac
;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let prompt = core.failing_check_prompt(&root, 12).await.unwrap();
    assert!(prompt.contains("CI / test"), "{prompt}");
    assert!(
        prompt.contains(r#"assertion failed: parse("1+")"#),
        "{prompt}"
    );
    assert!(!prompt.contains("lint"), "{prompt}");
    // (The fake keeps the last call's arguments: the log's.)
    assert_eq!(
        gh.args(),
        ["run", "view", "55", "--job", "777", "--log-failed"]
    );
    // It remembers every call too: the PR's checks, the run's jobs, the log.
    assert_eq!(gh.calls().len(), 3);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn review_threads_are_asked_of_gh_with_their_resolved_state() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let gh = FakeGh::new(
        r#"case "$1 $2" in
"pr view") cat <<'JSON'
{"title":"Fix the parser","reviews":[
  {"author":{"login":"ann"},"state":"CHANGES_REQUESTED","body":"Split it up.","submittedAt":"2026-10-08T12:00:00Z"}]}
JSON
;;
"api graphql") cat <<'JSON'
{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[
  {"isResolved":false,"path":"src/parse.rs","line":7,"originalLine":7,
   "comments":{"nodes":[{"author":{"login":"ann"},"body":"Why a loop here?"}]}}]}}}}}
JSON
;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let prompt = core.review_feedback_prompt(&root, 12).await.unwrap();
    assert!(prompt.contains("Split it up."), "{prompt}");
    assert!(prompt.contains("src/parse.rs:7"), "{prompt}");
    assert!(prompt.contains("Why a loop here?"), "{prompt}");
    // (The fake keeps the last call's arguments: the threads'.)
    let args = gh.args();
    assert_eq!(&args[..2], ["api", "graphql"], "{args:?}");
    assert!(args.iter().any(|a| a == "number=12"), "{args:?}");
    assert!(args.iter().any(|a| a.contains("isResolved")), "{args:?}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_failing_check_whose_log_cant_be_read_is_named_without_it() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    // The run is still going: its jobs are there, its failed log isn't yet.
    let gh = FakeGh::new(
        r#"case "$1 $2" in
"pr view") cat <<'JSON'
{"title":"Fix the parser","statusCheckRollup":[
  {"__typename":"CheckRun","name":"test","workflowName":"CI","status":"COMPLETED","conclusion":"FAILURE",
   "detailsUrl":"https://github.com/o/r/actions/runs/55/job/1","startedAt":"2026-10-08T12:00:00Z"}]}
JSON
;;
"run view")
  case "$*" in
  *--log-failed*) echo 'run 55 is still in progress; logs will be available when it is complete' >&2; exit 1 ;;
  *) printf '1\ttest\n' ;;
  esac
;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let prompt = core.failing_check_prompt(&root, 12).await.unwrap();
    assert!(prompt.contains("CI / test"), "{prompt}");
    assert!(
        prompt.contains("https://github.com/o/r/actions/runs/55/job/1"),
        "{prompt}"
    );
    assert!(prompt.contains("still in progress"), "{prompt}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_whose_folder_is_gone_doesnt_hide_the_others() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    core.open_workspace(&setup.repo()).await.unwrap();

    let gone = new_worktree(&core, "gone").await;
    let kept = new_worktree(&core, "kept").await;
    commit(&kept, "only here");
    // Deleted outside the editor, so git still has it.
    std::fs::remove_dir_all(&gone).unwrap();

    let listed = core.worktree_attention(None).await.unwrap();
    assert!(listed.iter().any(|w| w.path == kept), "{listed:?}");
    assert!(!listed.iter().any(|w| w.path == gone), "{listed:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_worktrees_named_as_changed_are_read_again() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    core.open_workspace(&setup.repo()).await.unwrap();

    let a = new_worktree(&core, "a").await;
    let b = new_worktree(&core, "b").await;
    let listed = core.worktree_attention(None).await.unwrap();
    assert!(listed.is_empty(), "{listed:?}");

    std::fs::write(a.join("one.txt"), "1").unwrap();
    std::fs::write(b.join("one.txt"), "1").unwrap();
    let paths = |listed: &[editor_core::WorktreeAttention]| {
        listed.iter().map(|w| w.path.clone()).collect::<Vec<_>>()
    };

    // Only `b` is read again; `a` is as it was last read.
    let listed = core.worktree_attention(Some(&[b.clone()])).await.unwrap();
    assert_eq!(paths(&listed), [b.clone()]);

    // Then `a` too, listed in the Worktrees' order.
    let listed = core.worktree_attention(Some(&[a.clone()])).await.unwrap();
    assert_eq!(paths(&listed), [a.clone(), b.clone()]);

    // Asking for all reads every one again.
    std::fs::remove_file(a.join("one.txt")).unwrap();
    let listed = core.worktree_attention(None).await.unwrap();
    assert_eq!(paths(&listed), [b]);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn code_rabbits_open_comments_are_counted_and_read() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let gh = FakeGh::new(
        r#"case "$*" in
"pr list"*"--state open"*) cat <<'JSON'
[{"number":12,"title":"Fix the parser","url":"u12","state":"OPEN","isDraft":false,"headRefName":"fix","baseRefName":"main",
  "reviewDecision":"","latestReviews":[{"author":{"login":"coderabbitai"},"state":"COMMENTED","body":"Actionable comments posted: 1"}],
  "reviewRequests":[],"statusCheckRollup":[],"mergeable":"MERGEABLE","updatedAt":"2026-10-08T12:00:00Z","mergedAt":null,"closedAt":null},
 {"number":13,"title":"Other","url":"u13","state":"OPEN","isDraft":false,"headRefName":"other","baseRefName":"main",
  "reviewDecision":"","latestReviews":[],"reviewRequests":[],"statusCheckRollup":[],"mergeable":"MERGEABLE",
  "updatedAt":"2026-10-07T12:00:00Z","mergedAt":null,"closedAt":null}]
JSON
;;
"pr list"*) echo '[]' ;;
"api graphql"*"pr12: pullRequest"*) cat <<'JSON'
{"data":{"repository":{"pr12":{"number":12,"reviewThreads":{"nodes":[
  {"isResolved":false,"comments":{"nodes":[{"author":{"login":"coderabbitai"}}]}}]}},
 "pr13":{"number":13,"reviewThreads":{"nodes":[]}}}}}
JSON
;;
"api graphql"*) cat <<'JSON'
{"data":{"repository":{"pullRequest":{"title":"Fix the parser","reviewThreads":{"nodes":[
  {"isResolved":false,"isOutdated":false,"path":"src/parse.rs","line":7,"originalLine":7,
   "comments":{"nodes":[{"databaseId":101,"url":"u","author":{"login":"coderabbitai"},
     "body":"_⚠️ Potential issue_\n\n**Guard against an empty input.**"}]}}]}}}}}
JSON
;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let prs = core.my_pull_requests(&root).await.unwrap();
    let counts: Vec<_> = prs
        .iter()
        .map(|p| (p.number, p.code_rabbit_comments))
        .collect();
    assert_eq!(counts, [(12, 1), (13, 0)]);

    let feedback = core.code_rabbit_comments(&root, 12).await.unwrap();
    assert_eq!(feedback.comments.len(), 1);
    assert_eq!(
        feedback.comments[0].headline,
        "Guard against an empty input."
    );
    // (The fake keeps the last call's arguments: the threads'.)
    let args = gh.args();
    assert!(args.iter().any(|a| a == "number=12"), "{args:?}");
    let prompt = editor_core::code_rabbit_prompt(&feedback, &[101]);
    assert!(prompt.contains("src/parse.rs:7"), "{prompt}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn prs_are_listed_when_code_rabbits_comments_cant_be_read() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let gh = FakeGh::new(
        r#"case "$*" in
"pr list"*"--state open"*) cat <<'JSON'
[{"number":12,"title":"Fix the parser","url":"u12","state":"OPEN","isDraft":false,"headRefName":"fix","baseRefName":"main",
  "reviewDecision":"","latestReviews":[],"reviewRequests":[],"statusCheckRollup":[],"mergeable":"MERGEABLE",
  "updatedAt":"2026-10-08T12:00:00Z","mergedAt":null,"closedAt":null}]
JSON
;;
"pr list"*) echo '[]' ;;
"api graphql"*) echo 'GraphQL: something went wrong' >&2; exit 1 ;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let prs = core.my_pull_requests(&root).await.unwrap();
    assert_eq!(prs.len(), 1);
    assert_eq!(prs[0].code_rabbit_comments, 0);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_prs_merge_conflicts_are_worked_out_from_origins_branches() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    // Pushed after the Workspace's clone was made: only a fetch brings them.
    let seed = setup.root().join("seed");
    commit_file(&seed, "x.txt", "start\n");
    git(&seed, &["push", "--quiet", "origin", "main"]);
    git(&seed, &["checkout", "--quiet", "-b", "fix"]);
    commit_file(&seed, "x.txt", "fixed\n");
    git(&seed, &["push", "--quiet", "origin", "fix"]);
    git(&seed, &["checkout", "--quiet", "-b", "clean", "main"]);
    commit_file(&seed, "y.txt", "new\n");
    git(&seed, &["push", "--quiet", "origin", "clean"]);
    git(&seed, &["checkout", "--quiet", "main"]);
    commit_file(&seed, "x.txt", "changed on main\n");
    git(&seed, &["push", "--quiet", "origin", "main"]);
    let gh = FakeGh::new(
        r#"case "$*" in
"pr view 12"*) echo '{"title":"Fix the parser","headRefName":"fix","baseRefName":"main"}' ;;
"pr view 13"*) echo '{"title":"Add y","headRefName":"clean","baseRefName":"main"}' ;;
esac"#,
    );
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let conflicts = core.merge_conflicts(&root, 12).await.unwrap();
    assert_eq!(
        (conflicts.head.as_str(), conflicts.base.as_str()),
        ("fix", "main")
    );
    assert_eq!(conflicts.files.len(), 1, "{conflicts:?}");
    assert_eq!(conflicts.files[0].path, "x.txt");
    assert_eq!(conflicts.files[0].kind.as_deref(), Some("content"));
    let prompt = editor_core::merge_conflict_prompt(&conflicts);
    assert!(prompt.contains("git merge origin/main"), "{prompt}");
    assert!(prompt.contains("## x.txt"), "{prompt}");

    let clean = core.merge_conflicts(&root, 13).await.unwrap();
    assert_eq!(clean.files, []);
}

/// A `gh` listing the user's open PRs from the file `open` in its folder (a JSON list, changed
/// between reads), and one merged PR.
#[cfg(unix)]
fn listing_gh() -> (FakeGh, PathBuf) {
    let gh = FakeGh::new(
        r#"case "$*" in
"pr list"*"--state open"*) cat "$(dirname "$0")/open" ;;
"pr list"*) echo '[{"number":3,"title":"Old","url":"u3","state":"MERGED","headRefName":"old","baseRefName":"main","updatedAt":"2026-10-01T12:00:00Z","mergedAt":"2026-10-01T12:00:00Z","closedAt":"2026-10-01T12:00:00Z"}]' ;;
"api graphql"*) echo '{"data":{"search":{"nodes":[]}}}' ;;
esac"#,
    );
    let open = gh.path().with_file_name("open");
    (gh, open)
}

#[cfg(unix)]
fn open_pr(number: u64) -> String {
    format!(
        r#"{{"number":{number},"title":"T","url":"u","state":"OPEN","isDraft":false,"headRefName":"b{number}","baseRefName":"main",
  "reviewDecision":"","latestReviews":[],"reviewRequests":[],"statusCheckRollup":[],"mergeable":"MERGEABLE",
  "updatedAt":"2026-10-08T12:00:00Z","mergedAt":null,"closedAt":null}}"#
    )
}

#[cfg(unix)]
fn closed_reads(gh: &FakeGh) -> Vec<Vec<String>> {
    gh.calls()
        .into_iter()
        .filter(|call| {
            call.starts_with(&["pr".into(), "list".into()]) && call.contains(&"closed".into())
        })
        .collect()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn merged_and_closed_prs_are_read_only_when_asked_for() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let (gh, open) = listing_gh();
    std::fs::write(&open, format!("[{},{}]", open_pr(1), open_pr(2))).unwrap();
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let numbers =
        |prs: Vec<editor_core::MyPullRequest>| prs.iter().map(|p| p.number).collect::<Vec<_>>();
    assert_eq!(numbers(core.my_pull_requests(&root).await.unwrap()), [1, 2]);
    assert!(closed_reads(&gh).is_empty());

    assert_eq!(
        numbers(core.my_done_pull_requests(&root).await.unwrap()),
        [3]
    );
    // (Done PRs show neither checks nor reviews: they aren't asked for.)
    let reads = closed_reads(&gh);
    assert_eq!(reads.len(), 1);
    assert!(
        !reads[0].iter().any(|a| a.contains("statusCheckRollup")),
        "{reads:?}"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn gh_is_not_run_again_until_githubs_rate_limit_resets() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let reset = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 600;
    let gh = FakeGh::new(&format!(
        r#"case "$*" in
"api rate_limit"*) echo {reset} ;;
*) echo 'GraphQL: API rate limit already exceeded for user ID 1.' >&2; exit 1 ;;
esac"#
    ));
    let core = core_with_gh(&fake, &gh);
    let root = core.open_workspace(&setup.repo()).await.unwrap().root;

    let error = core.review_requests(&root).await.unwrap_err().to_string();
    assert!(
        error.contains("rate limit") && error.contains("10 min"),
        "{error}"
    );
    let ran = gh.calls().len();

    let error = core.my_pull_requests(&root).await.unwrap_err().to_string();
    assert!(error.contains("rate limit"), "{error}");
    assert_eq!(
        gh.calls().len(),
        ran,
        "gh wasn't run while the limit is used up"
    );

    // (Milliseconds since the epoch, for the countdown.)
    let until = core.github_rate_limited_until().unwrap();
    assert_eq!(until / 1000, reset);
}
