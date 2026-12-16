//! The Dashboard's "Rebase" on a PR row: fetch the PR's base from origin and merge it into the
//! PR's Worktree, then push it, against a temp bare origin.

mod support;

use std::path::{Path, PathBuf};

use editor_core::{Core, MergeOutcome};
use support::*;

async fn open(core: &Core, repo: &Path) -> PathBuf {
    git(repo, &["config", "user.name", "Test"]);
    git(repo, &["config", "user.email", "test@example.com"]);
    core.open_workspace(repo).await.unwrap().root
}

fn commit_file(dir: &Path, file: &str, text: &str, message: &str) {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    commit(dir, message);
}

#[tokio::test(flavor = "multi_thread")]
async fn merges_the_fetched_base_into_the_branch() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    let root = open(&core, &setup.repo()).await;
    git(&root, &["checkout", "--quiet", "-b", "feature"]);
    commit(&root, "mine");
    // Not fetched yet: the merge fetches it first.
    let theirs = setup.push_to_origin("main", "theirs");

    assert_eq!(
        core.merge_from_origin(&root, "main", false).await.unwrap(),
        MergeOutcome::Merged {
            pulled: 0,
            commits: 1,
            to: "origin/feature".into()
        }
    );
    git(&root, &["merge-base", "--is-ancestor", &theirs, "HEAD"]);
    // The merge went up to the PR's branch on origin.
    assert_eq!(
        rev_parse(&setup.root().join("origin.git"), "feature"),
        rev_parse(&root, "HEAD")
    );
    assert_eq!(
        core.merge_from_origin(&root, "main", false).await.unwrap(),
        MergeOutcome::UpToDate { pulled: 0 }
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn conflicts_leave_the_merge_in_progress_and_name_the_files() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    let root = open(&core, &setup.repo()).await;
    git(&root, &["checkout", "--quiet", "-b", "feature"]);
    commit_file(&root, "a.txt", "mine\n", "mine");
    let seed = setup.root().join("seed");
    git(&seed, &["checkout", "--quiet", "main"]);
    commit_file(&seed, "a.txt", "theirs\n", "theirs");
    git(&seed, &["push", "--quiet", "origin", "main"]);

    assert_eq!(
        core.merge_from_origin(&root, "main", false).await.unwrap(),
        MergeOutcome::Conflicts {
            pulled: 0,
            files: vec!["a.txt".into()]
        }
    );
    assert!(
        root.join(".git/MERGE_HEAD").exists(),
        "merge left in progress"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_behind_its_remote_is_pulled_before_the_merge() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    let root = open(&core, &setup.repo()).await;
    git(&root, &["checkout", "--quiet", "-b", "feature"]);
    git(
        &root,
        &["push", "--quiet", "--set-upstream", "origin", "feature"],
    );
    // Someone else pushed to the PR's branch, and main moved on too.
    let theirs = setup.push_to_origin("feature", "theirs on feature");
    setup.push_to_origin("main", "theirs on main");

    let outcome = core.merge_from_origin(&root, "main", false).await.unwrap();
    assert!(
        matches!(
            outcome,
            MergeOutcome::Merged {
                pulled: 1,
                commits: 1,
                ..
            }
        ),
        "{outcome:?}"
    );
    git(&root, &["merge-base", "--is-ancestor", &theirs, "HEAD"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_diverged_from_its_remote_is_left_alone() {
    let setup = RepoWithOrigin::new();
    let fake = FakeAgent::new(r#"{"turns":[]}"#);
    let core = core_with(&fake);
    let root = open(&core, &setup.repo()).await;
    git(&root, &["checkout", "--quiet", "-b", "feature"]);
    git(
        &root,
        &["push", "--quiet", "--set-upstream", "origin", "feature"],
    );
    setup.push_to_origin("feature", "theirs");
    commit(&root, "mine");
    let mine = rev_parse(&root, "HEAD");
    setup.push_to_origin("main", "theirs on main");

    assert_eq!(
        core.merge_from_origin(&root, "main", false).await.unwrap(),
        MergeOutcome::Diverged {
            ahead: 1,
            behind: 1
        }
    );
    assert_eq!(rev_parse(&root, "HEAD"), mine, "no pull, no merge");
}
