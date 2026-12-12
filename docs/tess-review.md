# Tess Review

The existing GitHub Actions connector handles manual reviews. Use `machine=github` on public repositories. The automatic cycle below is an integration component. It needs a GitHub-hosted runner with supervised Tess sessions, provider metadata, trusted configuration and a persistent journal. The existing manual workflow does not provision these for it. Keep enforcement off until the complete cycle has passed a pilot.

The automatic cycle accepts only public repositories owned by a personal account. Set `owner` to that account’s login. Organization accounts cannot issue personal tags or confirm owner exceptions. Keep the two project directories separate, with neither inside the other. Give it a dedicated empty directory for `reviewProject`. Even a hidden `.git` directory makes it ineligible, so keep the manual Mac watcher’s workspace separate. The CLI passes only runtime paths and locale settings to `t3`. Isolate the Tess server from GitHub credentials too.

## Start with one PR

1. Use Node 22+, GitHub CLI signed in as the repository owner, and Tess with the `t3` CLI. The GitHub account needs read access to code and Actions plus permission to write comments and commit statuses. Use a separate empty Tess project with **approval-required** mode and the default model you want to make reviewer choices. No checkout of PR code is required. A new review thread receives only a startup handshake until its mode and identity are checked.
2. Copy [the example](../tools/tess-review/config.example.json) to `~/.config/tess-review/config.json` in a private folder (mode 700). Set both project paths and the exact owner and repo. Use `only: [42]` for a pilot. An empty list enrolls no PRs. Remove the field to include all open PRs. Explicit PR numbers on the command line override this filter. Serialize jobs for each PR.
3. Run `./tess-review providers` and check the allowed providers before any dispatch. Run `./tess-review inspect OWNER/REPO 42` for a read-only check. This prints the head, tier, CI result, screenshot availability, author match and eligible reviewer count.
4. Invoke `./tess-review tick OWNER/REPO 42` only in the trusted GitHub-hosted job. The CLI refuses local and self-hosted execution. Never load code or policy from the PR into a privileged job. Keep evidence and the journal private. Do not schedule the cycle on a developer machine.

## Choosing a reviewer

Tess Review reads this machine's provider status snapshots from the Tess caches folder at selection and again at dispatch. Override the folder with `cacheDir` per repo and use `./tess-review providers OWNER/REPO` to inspect that catalog. List each repository once, regardless of capitalization. When provider sync is enabled, the destination must first refresh its own status. No credentials or sync grants are copied. The inventory may include stale instances. Missing, disabled, stale (over 30 minutes), signed-out and exhausted instances are blocked. Unknown quota remains unknown.

The wildcard allows current and future providers for ordinary reviews except NVIDIA routes, Nemotron models and the paid OpenCode Go subscription. Free OpenCode Zen models remain available. Manual tags cannot override these exclusions. For private work restrict `allowed` to approved entries such as `["codex/*","claudeAgent/claude-opus-5-5"]`. Only exact `instance/model` entries in `vision` or `strong` qualify for visual or sensitive reviews respectively. These lists describe capabilities and permission to spend. The chooser gets the eligible models, settings, quota and task type. There is no ranking or fallback. An invalid choice stops the review. Independence uses Tess driver identity and model family names. Sensitive reviews require a recognized family for both models. Map otherwise unknown model IDs using `"families":{"vendor/alias":"gpt"}`. Use the same family across providers. Ordinary reviews can only detect aliases they recognize.

The author comes from the linked Tess creator thread, preferring a unique creator over other links. For an ambiguous PR set a trusted local entry such as `"authors":{"42":{"head":"FULL_SHA","instance":"codex","model":"gpt-6.3-astra"}}`. Use `"instance":"none"` only for human work. A manual author without a linked thread cannot receive fixes.

## Manual tags and exceptions

The owner can post a new, unedited, single-line comment. If an observed tag changes or disappears, post a new tag for that revision. The runner saves a digest when it first observes a tag and checks it again before sending the diff. GitHub timestamps cannot distinguish same-second edits made before the first observation. Replace FULL_SHA with all 40 lowercase characters. Both forms work with autoReview disabled. The second pins a choice and skips the chooser. The shorter @review alias works too.

```text
@tess-review run FULL_SHA
@tess-review run FULL_SHA provider=claudeAgent model=claude-opus-5-5 effort=high
```

The original `@tess-review approach` and `@tess-review pr` tags still use the existing connector and its own catalog. The automatic cycle processes `run` when configured. A comment cannot grant an exception. When the owner explicitly asks to skip review for one revision, offer the Mac button with the command below. Dropping `--pick` asks for the full SHA in a terminal instead.

```sh
./tess-review bypass OWNER/REPO 42 FULL_SHA --pick "Owner checked this change locally"
```

Cancel is the default. The command verifies the GitHub login, the configured CI requirement and the revision, posts the reason publicly and sets the review status. The latest Tess Review status on this head must be a success issued by the owner for this PR. Its digest must match an unedited owner audit comment naming both commits. A newer status or a missing or edited audit invalidates the exception. It can recover an exception without access to the Mac journal. Keep the reason free of personal details. A new head or changed base requires a fresh decision. This never overrides other branch protections.

## Evidence and corrections

- The automatic cycle reads `requireCi` and `omitDiffPaths` from the target’s default branch. Set `requireCi` to `false` only for projects without required CI. This skips the workflow check and requires a reviewer even for documentation.
- The runner uses the same pinned base and head for the GitHub comparison file list and raw diff. An incomplete file list requires manual review. The hosted reviewer sees the names of omitted files. It has no checkout for inspecting excerpts. A sensitive omission, an omitted rename, a mismatch with the changed-file list, an ambiguous diff header or an entirely omitted diff requires manual review.
- With CI required, documentation passes on green CI unless manually tagged or visual. Sensitive work requires an approved independent approach on the issue. Record `"reviewBot":"BOT_LOGIN"` and `"approaches":{"42":{"head":"FULL_SHA","issue":17,"comment":12345}}` in local policy. The job checks the bot comment and issue.
- For UI work place distinct, sanitized `before.png` and `after.png` under `~/.config/tess-review/OWNER/REPO/evidence/42/FULL_SHA/`. Use real paths, up to 12 MB each. The reviewer must open both, describe what changed and return the pair digest. The digest detects replacement. It cannot prove the model actually viewed the files. Missing proof blocks the review. The job never opens the live app.
- A failed normal review can request fixes from the same idle, linked author on the same branch. The author thread must be in Supervised (`approval-required`) mode. The job checks again immediately before delivery. Busy authors wait. Forks and sensitive changes receive no automatic edits. A request is reserved before delivery, once per commit and twice per PR by default (maximum five). A new push gets a new review. The author still needs existing permission to push.
- If the Mac stops before the owner status reaches GitHub, check the audit comment and confirm again on the Mac. A hosted runner cannot recover an unpublished local decision.
- A timeout may mean work started. Inspect the review thread before posting a fresh tag. A hard stop can leave a numbered lock directory next to the journal. Verify the worker is gone before clearing that empty lock. Keep the journal to prevent repeat sends. Oversized or binary diffs and possible secrets require manual inspection.

## Enforcing approval and rollback

After validating approval, rejection, a new push and an owner exception on the pilot, enroll every PR before enabling enforcement. `./tess-review ruleset` prints the proposed GitHub branch rules. Inspect them before using an authorized administrator account to create the ruleset. Preserve existing CI and review rules.

```sh
./tess-review ruleset | gh api --method POST repos/OWNER/REPO/rulesets --input -
```

This requires a PR and the Tess Review status on an up-to-date branch. GitHub commit statuses are shared by PRs with the same head. Accounts able to write statuses can also publish this context. For strict separation use a dedicated GitHub App as the only trusted check source before relying on it across other writers. Disable only the new ruleset before retiring the hosted job so new commits are not left waiting. Existing connectors remain usable.
