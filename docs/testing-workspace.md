# Testing workspace

The main navigation is **Test, Coverage, Results, Settings**. Conversations, approvals and runs are persisted by the API. A browser refresh clears the operator access token but retains the task URL and server-side history. Draft messages and review edits use tab-local session storage; provider keys and the operator token are never stored there. Model preferences contain only provider, access mode, model and profile identifiers.

## Choose what to test

- **New request** accepts a feature, a journey, or an expected outcome. Choose **Options** for an existing journey, the sign-in check, or exploration settings. QA Agent checks the repositories, setup and previous approved tests for this project. **Add context** lets you include requirements or a specific revision.
- **Whole app** starts a separate draft that finds journeys across the project’s connected repositories. Edit the prompt to add priorities. Switching between the two drafts preserves your text in this browser tab.
- **Approved checks** shows the saved checks and the target. Clear any checks you want to skip, then run the selection in advisory mode. This path uses the saved assertions and makes no model request. Select up to 50 checks per run.

The current model is visible next to **Draft plan** on desktop and above the request controls on smaller screens. Select the model name to change models or connections. Changing models preserves your draft. **Draft plan** sends the message and its context to the selected provider. Whole-app discovery and automatic setup still ask you to confirm access to source code.

## Discover journeys without a prompt

In **Settings → Repositories**, choose **Set up discovery**, review what the model will receive, then turn it on for the project. When a scan starts, choose **View progress** or come back later. Use **Check for changes** after a branch moves. See [what triggers a scan](repository-context.md#automatic-journey-discovery).

Open **Coverage → Discovered**. Expand a journey to inspect the expected outcome, steps and source evidence. **Ready for review** means a draft has executable steps. It says nothing about whether those steps pass. **Needs setup** lists missing prerequisites. **Already tracked** includes matching saved journeys and approved checks, so it can overlap the first two groups.

- Choose **Review & run** for one journey or **Review full plan** to select several. Check the target and expected outcomes before approval.
- Choose **Save** to keep a journey under **Tracked journeys**. For a journey that needs setup, **Save & prepare** opens the saved journey so you can ask QA Agent to prepare it.

## Test a journey

1. In **Test**, describe the behavior in your own words and choose **Draft plan**. In one-time key mode, enter the key for this request. **Find relevant source** is optional.
2. Expand the evidence summary to check which source files, browser observations and previous tests informed the plan. If private access is missing, use **Set up sign-in**. A failed verification keeps the previous verified default in place.
3. If a business decision is still open, answer directly under the question, then choose **Update plan** or **Draft plan**. Partial answers are fine. You can also [reply in chat](chat.md#answer-questions-about-a-plan). Never paste credentials into the chat.
4. Review the target, release policy and proposed outcomes. Complete journeys summarize the participants and test data, with exact assertions grouped by stage. Editing prose alone blocks approval until the plan is revised. Use “Revise plan in chat” for a new requirement, or edit an exact checked value directly; this updates its executable assertion and expectation summary. Revised checks require a fresh review before approval, including after reload. Deselect checks as needed, then approve and run the selected plan. Batch approval is atomic and idempotent, so a network retry reuses the saved checks.
5. Follow the run in the conversation or open its full report. Blocked checks, execution errors and unfinished checks remain separate from assertion failures.

“Run all approved checks” shows how many existing approved checks it will run. It does not discover or certify every possible feature. Advisory is the default; blocking mode remains available under App access & exploration. Existing project-level conversations and the standalone proposal/editor tools are available in Settings → App & access.

## Find sign-in from your repositories

Connect the repositories containing the login screen and authentication code in **Settings → Repositories**. In **App & access**, choose **Sign-in required**. Check the connected repositories and AI connection, then choose **Share & find sign-in**. This authorizes sharing file inventories and relevant source contents with the selected provider for this lookup. Each live source is read at a single commit. Expand the file list to see the revisions, fallback snapshots and gaps.

Review the local page, account and password labels, submit button and the heading, link or button that appears after sign-in. QA Agent asks for missing details. If it finds several screens, choose one. Use **Edit steps** to correct a suggestion or **Set up manually** to skip the model. A one-time code, external single sign-on or a multi-page login requires a compatible test login or a separate approved setup.

Use a dedicated test account. The worker reads `QA_TEST_EMAIL` and `QA_TEST_PASSWORD` locally. Keep the actual credentials out of the UI, repository and prompts. **Share setup with an engineer** prepares a handoff without credentials.

**Approve & verify sign-in** opens the app in a fresh browser. The browser checks the field types and rejects a confirmation that was already visible before submission. A successful check becomes the default for new requests. These setup checks are separate from Coverage and “Run all approved checks”. Previously created regular scenarios keep their existing behavior.

## Evidence, review and recheck

Failed reports open with the first failed check, its stage and participant when recorded, expected and observed evidence, skipped steps and test-data cleanup. Screenshots, browser recordings and finding review are available there. Passing reports summarize verified outcomes. Expand the timeline for individual steps. Release-triggered reports link to the repository files and revisions recorded for that deployment. A teammate with workspace access can open the same snapshot from the copied link after unlocking their session. Older runs may lack step records. Missing evidence is reported explicitly. To serve media, the API and worker must share the same `QA_ARTIFACT_DIR`; use an absolute path when their working directories differ. Media requires the operator bearer token, supports range requests, and cannot escape that directory through symlinks. The UI loads authenticated blobs rather than putting tokens into media URLs.

A finding review can record a decision, an optional owner and a note without changing the result or expectation. “Works as intended” requires a reason. Choosing **Draft plan** with a report attached shares a limited set of outcomes and assertion comparisons with the selected provider. It does not apply a code fix.

Results use the journey/request name, and history groups rechecks with their source runs. Search by journey, request title or check name, or filter groups by outcome. “What changed?” compares each result with the source: fixed, still failing, new failure, passing, or unverified. The original finding’s review and owner remain visible as context; a recheck can have its own review.

Discussing a report attaches that specific attempt. Adding, replacing, or removing the report does not send a request. Removing the attachment keeps your message in its current draft. A failed-only rerun uses its frozen failed checks even when a newer attempt exists. Starting a new request clears the attachment.

After deploying a fix, choose **Recheck a deployment** and provide the actual allowed app origin. Rechecks copy the original approved snapshot verbatim, retain a link to the original run, and can use a different deployment target. Both API and worker allowlists still apply. Rechecking does not mutate the app's default target or weaken assertions.

### Visual UX review

Visual UX reviews are off by default until you send a selection or opt in for a project. The original local screenshots and recordings stay separate.

**Review one run.** Open a finished run in **Results → Visual UX review**. Select **Choose screens**, enlarge the previews, deselect sensitive images and confirm the connection and model. Use **Send screens for review** to submit the selection.

**Review new runs automatically.** Open **Settings → AI connections → Set up automatic reviews** or use the same control in a report. Choose a connected ChatGPT account or a workspace model that accepts images. Select **Turn on automatic reviews**. This authorizes the server to send masked screenshots without a preview prompt after every new run in that project, including rechecks and deployments. Usage counts against the chosen plan or workspace. A one-time key works only for manual reviews.

- Use test data that is safe to share with the provider. The setting covers all targets in the project. If each image needs human approval, keep automatic reviews off.
- QA Agent groups identical masked screenshots and reviews every distinct image in batches of up to 12 images and 12 MiB each. For example, 32 small screenshots take three model requests of 12, 12 and 8. Each batch uses the chosen connection. On a linked recheck, screenshots from previously flagged steps come first. Failed checks and final states get first choice of the remaining space. **Results** shows the running count, findings and their original evidence in one report, even if you close the browser between batches.
- Projects enabled under the earlier 12-screen limit keep that limit until you choose **Review every screen** and save. A change applies to future runs. To review an older run with the current connection, open its **Visual UX review**, choose **Review all … screens** and confirm **Start review**. This sends the entire distinct set again, preserves earlier reports and leaves all browser results and release decisions unchanged.
- Cancelled runs and interrupted workers never submit partial progress. A worker that finishes with no masked screens records a skipped review. If a file is missing or its contents changed, an all-screen review skips it and continues with the rest. If the model request fails, the review stops. In either case Results shows the gap and keeps findings from completed batches. Use **Try again** to select remaining screenshots or start a new full review.
- **Turn off** stops new submissions and cancels unsent reviews. A request already submitted to a provider may finish. Changing the connection or model also cancels unsent work. Existing reports keep their findings. The setting never applies retroactively, even if a run was still executing when you turned it on.

**Following a finding through a fix**

The header reports what the latest review saw. **Open** shows everything still outstanding across reviews of this run and its linked rechecks. The filters separate new findings, repeat sightings and earlier issues awaiting verification. Each finding keeps the highest priority reported so far. Expand it to see the supporting screenshots. **Earlier reviews** retains the original wording and severity from each pass.

- **New review** and **Review all … screens** use saved images. Reviewing a run again can identify a missed issue. A quiet review, an unavailable image or a failed batch cannot close an issue.
- After deploying a change, choose **Recheck for fixes** beside the open findings or **Recheck a deployment** in the report. Both run the same approved checks and capture fresh evidence. For an older automatic setup, choose **Enable fix verification** and save before the recheck. You can also submit the new screens for manual review.
- **Results** shows how many previously flagged steps have a new screenshot. Expand a partial count to see the missing check and step numbers. A captured step can still be awaiting verification if the review cannot confirm the fix.
- **Verified fixed** requires a completed comparison with changed pixels at every affected check and step. Each matching step must pass and the model must describe the visible fix in the same state. QA Agent compares the earlier images locally. If a file has expired, a comparison is inconclusive or a shared screenshot was rechecked in only one of several affected checks, the issue stays open. Open a verified fix to compare the earlier and current screens side by side.
- A matching recurrence reopens the finding. Earlier reports retain their own results. A separate test request starts its own history. Use a linked recheck to verify a deployment against a particular report.

**What the model sees**

- The worker saves up to four additional 1280 × 720 PNGs per check. On a linked recheck it reserves space for the exact steps tied to open findings, giving higher priority findings first choice if more than four steps compete. A repeat visit keeps its step number even when the masked image matches an earlier visit. The model sees those pixels once. Other slots sample states such as the last assertion before a redirect. These images cannot demonstrate keyboard behavior, content outside the viewport or a mobile layout.
- The worker masks standard free-text fields, selects, editable regions, embedded frames and elements marked `data-qa-private`. It also tries to cover visible email addresses, UUIDs, long hexadecimal identifiers and exact copies of test secrets used in fill steps. **Masking is incomplete by design.** Names, identifiers, reference numbers, custom controls, canvas content and other sensitive data can remain visible. Inspect previews before sharing manually. Original screenshots and recordings can contain entered values.
- Identical images share one preview with all matching checks and steps. For manual selection, submit 1–12 distinct images per request, up to 3 MiB per PNG and 12 MiB total. **New review** selects the next unreviewed images first. Automatic batches use the same per-request limits. QA Agent groups repeated findings across batches within a review. A group opens on its highest-priority example. Choose a screen in that group to see its own observation, suggestion and source steps. The header distinguishes the number of findings from the number of observations. A recheck keeps its own review records and links to earlier evidence for open findings. Older runs without masked images require a new browser run.
- Use an image-capable model through the connected ChatGPT plan or a configured OpenAI, Anthropic or Google connection. API connections can use workspace credentials or a one-time key. Model availability and image support depend on the account. OpenCode Go's text-only integration is excluded. No automatic retries or provider changes occur.
- The request includes review instructions, an output schema and numbered images. Later batches can include up to 32 KiB of earlier finding titles and observations from this review for comparison. When comparing previous findings, QA Agent also includes up to 16 related titles and observations per batch, capped at 16 KiB. It matches them to the selected images by capture or by approved check and step. Descriptions go to the chosen model in the same request. Older images stay local. Issues outside this budget stay open unless verified in a later review. The reviewer does not receive the plan, repository contents, original media or the browser session. The model receives any information visible in the selected pixels. Usage counts against the selected connection. The previews and submitted images use the same validated PNG encoding.
- The model supplies a short label for each submitted image and up to eight suggestions per batch. It can link repeated observations about one problem on the same component. For reports without explicit links, QA Agent can also group identical observations and close wording matches that name the same visible control. Different issues can still look alike, so check the examples before deciding what to change. Select a finding to see its observation, likely impact, suggested change and source image. Check the evidence before acting. These assessments can miss issues or be wrong. They never change the functional outcome, approval, coverage or release gate.
- The API stores review status, provider, model, selected image IDs, labels and suggestions with the run. Screens remain in the shared evidence directory. Deleting evidence makes its previews unavailable. A lost or invalid model response is shown as unavailable, separate from a completed review with zero findings.

## Coverage

Coverage counts each unique check once. Choose **All targets** for project history or a deployment URL for that target alone. Each check shows the latest attempt and links to its evidence. An inconclusive attempt leaves the last conclusive pass or failure, its target, date and report available. The outcome counts filter the list.

Add important journeys before writing checks to make gaps visible. A journey with no recorded attempt appears as untested. A journey with only inconclusive attempts remains visible separately. Browser exploration alone does not count as a test run. **Test this journey** opens a separate draft so you can return to an unfinished general request.

## API additions

- Project-scoped `journeys`, `coverage`, and `tasks` endpoints
- `GET /api/projects/{id}/access` reads the saved default verification; `POST` with `discovery_id` saves a completed, same-project browser observation. It stores no credentials. A discovery started with `save_access_default` records verification intent immediately. The newest requested successful check becomes the default when it completes. Migration 010 adds pending verification metadata.
- Task-scoped `discovery`, `chat`, `approve`, and `runs` endpoints
- Run-scoped `recheck`, `reviews`, and authenticated `artifacts/{scenario_id}/{index}` endpoints
- `GET /api/runs/{run_id}/screens/{digest}` returns a masked preview recorded in `results[].review_screens`. This requires the operator token. The digest identifies the original masked capture. The server checks that digest and re-encodes the pixels without file metadata before preview or submission.
- `POST /api/runs/{run_id}/screen-reviews` requires the operator token, a 32-character lowercase hexadecimal `request_id`, `provider`, `model`, `credential_mode` and `consent: true`. For manual selection, supply ordered `screen_ids`. For an explicit review of a finished run using its project’s current all-screen settings, send `all_screens: true` instead of `screen_ids`, match the saved connection and model, and omit one-time credentials. A new background review returns HTTP 202. Use `chatgpt_profile_id` for the active ChatGPT profile or the usual one-time provider headers for BYOK. The server accepts no image paths, remote URLs or uploaded bytes. Retrying an identical request ID returns the recorded attempt. A run allows one pending review at a time. Interrupted attempts expire after four minutes. Use a new ID to start another review.
- `GET /api/projects/{id}/screen-review-settings` returns the project's saved connection or `{"enabled":false}`. Use `PUT` on that path with `enabled: true`, `all_screens: true`, `consent: true`, `provider`, `model`, `credential_mode` (`managed` or `chatgpt`) and, for ChatGPT, `chatgpt_profile_id`. Send `{"enabled":false}` to disable. Both operations require the operator token. Omitting `all_screens` retains the earlier one-batch limit. The setting stores no provider key or access token.
- Send `compare_findings: true` with an explicit review or the automatic settings to include relevant earlier descriptions and check for visible fixes. The web app discloses this in the confirmation. Older grants and API callers that omit it continue to track issues locally without sending earlier review descriptions. Migration 020 keeps the permission and validated comparisons separately from the raw suggestions.
- `GET /api/runs/{run_id}` and the project run list include `screen_issues` when there are tracked findings. Each has a stable `id`, `priority`, `first_seen`, `last_seen` and `evidence`. All statuses except `fixed` count as open (`new`, `repeated`, `reopened`, `unverified`). A verified issue includes `proof` with the visible change. Preview each example using its own `run_id` and `screen_id`. The numbered `screen` is local to its source review. No finding or fix changes the browser verdict or release gate.
- Migration 018 snapshots an opt-in version on new runs. Completion and the automatic review reservation commit together. Migration 019 records the all-screen choice and progress. A server claims one batch at a time, rechecks authorization before submission and saves the batch before releasing the next one. Queued work survives restarts. Each claimed batch has its own four-minute timeout. An interrupted claim is never replayed automatically.
- Run responses expose `screen_reviews` in reverse chronological order. New-run reviews include `automatic: true`. Explicit full reviews include `requested: true`. `batch_sizes` lists successful batch sizes. `screen_labels` grows as batches finish. A blank label marks an unavailable image and preserves its position. Pending work that is waiting for a consumer includes `queued: true`. Check `reason` for a skipped or failed attempt. A finding's `screen` is a one-based position in the selected `screen_ids` and `screen_labels` arrays. Match that ID back to the run's review captures to locate the one-based step. Migration 017 stores attempts separately from the original test results.
- `findings` contains the original observations in batch order. An optional `same_as` points to an earlier observation using its one-based index in `findings`. When duplicates are found, `finding_groups` lists every group, including singletons. For example, `[[3,1],[2]]` means that observations 3 and 1 describe the same issue, with 3 as the primary example, and observation 2 stands alone. Follow each observation’s `screen` value to reach the image. If `finding_groups` is absent, show each observation separately. Groups are computed when reading the review, so earlier reports keep the original evidence.

Task and recheck creation use a 32-character hexadecimal `request_id` for retry identity. A changed payload with a reused identity conflicts. Task approval requires a proposal turn from that same task. Legacy API endpoints remain supported. Migration 007 adds the task/journey associations without replacing existing projects, checks, chat, or run snapshots.

The API also rejects a task approval that changes the proposed expected outcome while retaining the same assertions. This catches prose-only edits; it is not a semantic proof that arbitrary prose matches edited code. Review the displayed executable assertions before approval.

## Browser targets

Checks can target an existing `test_id`, an exact field label (`locator: {"label":"Password"}`), or an exact role and accessible name (`locator: {"role":"button","name":"Sign in"}`). Each step accepts one target. Arbitrary CSS, XPath, scripts, and positional fallbacks are unsupported. Existing approved snapshots using test IDs remain valid.

Discovery includes visible headings and publishes an accessible locator only after Playwright confirms that it uniquely resolves to the observed control. Unnamed or duplicate controls may still appear as observations without an executable locator. The planner must ask for missing context rather than invent a target. Execution uses exact matches and rejects ambiguous actions; it never selects the first matching control. Editing a locator changes the assertion definition and remains subject to plan review.

The runner supports navigation, fill, click, native select changes, visible/absent assertions, exact text, and complete journeys described below. Email-inbox actions are not supported. Discovery is bounded to five pages and does not certify an entire app.

## Complete journeys

In **Test → New request**, enter the request and choose **Complete journey** under **Test scope**. Describe the business outcome for all participants, attach reviewed source context or browser observations, and select a fresh-data profile if an engineer has configured one for this exact target origin. The agent returns one ordered plan with named stages, participant aliases, fixed expectations, and preparation/cleanup steps. Missing routes, controls or expectations become questions before approval. Review the entire plan, then choose **Approve & run journey** once.

The worker keeps a separate browser context for each participant. Switching back preserves that participant’s cookies and session. Created IDs flow forward automatically; amounts, currencies, statuses and other business expectations stay fixed. A failed required step stops later dependent steps, which appear as **Not run**. Results group the recorded steps by stage and retain separate participant recordings. **Run journey again** uses the same approved definition with a new run ID and fresh browser sessions; a selected profile prepares fresh owned data each time.

A complete journey supports up to 200 ordered steps and five named participants; ordinary checks retain their 50-step limit. Planning can take up to six minutes; the worker has a ten-minute run limit. Runs remain leased and durable, and are not automatically replayed after a crash.

### Engineer-installed fresh data

Set `QA_FIXTURE_CONFIG` to the same absolute JSON path for the API and worker, then restart both. [The profile example](../examples/fixtures/profiles.example.json) shows the configuration. Use exact allowed origins. The API only exposes each profile’s ID, name, description, origins and `QA_TEST_` credential reference names. Prepare/cleanup argument arrays and environment values never go to the planner or web client.

The worker runs configured argument arrays directly, without a shell. The model cannot supply a command. Hooks receive `QA_RUN_ID`, `QA_TARGET_ORIGIN`, a private `QA_FIXTURE_STATE_DIR`, minimal process settings, and only the profile’s listed `QA_FIXTURE_` environment references. Preparation emits JSON of the form `{"env":{"QA_TEST_EMAIL":"..."}}` for exactly its registered references. Those values stay in that run’s memory. Do not log credentials or return unregistered fields. Hook output is bounded to 64 KiB, stderr is not recorded, and hook timeouts are at most 60 seconds.

Hooks must derive ownership from the run ID, tolerate partial preparation, and make cleanup idempotent. Cleanup runs after success, required-step failure, graceful shutdown or cancellation. A cleanup failure makes the journey an error and remains visible in Results. Cancellation stays cancelled even when its final cleanup report arrives. An abrupt machine failure or killed worker cannot guarantee cleanup: inspect the saved run, clean records for that run ID using the trusted hook, and then create a new run. Unfinished stages are not evidence that cleanup succeeded.

The included [Escrow FX hook](../examples/fixtures/escrow.py) only permits the disposable local database `escrow_qa_journey` on port 55442. It prepares two synthetic, email-verified customers; the browser must perform KYC and marketplace mutations. Cleanup refuses to remove records involving an unowned participant. It is an example for that app’s schema, not a general database reset routine. The profile requires the escrow repository’s Python environment and migrations. It does not test live email, KYC or payments.

Fresh-data preparation happens only inside an approved run. Automatic pre-plan exploration is skipped when a fresh-data profile is selected; attach source context or previously reviewed observations. Complete journeys cannot serve as discovery sign-in setup, since that would execute their business mutations before journey approval.

### Ordered step contract

- `phase` labels a stage; `use_actor` switches to its `value` alias.
- `prepare_fixture` must be first and `cleanup_fixture` last, with the same selected profile ID in `value`.
- `capture_id` waits for a known URL prefix ending `/` and stores the single identifier segment in `save_as`. It waits for the URL to change from the page before the preceding click/navigation, so a creation route such as `/requests/new` cannot be mistaken for the new record ID.
- `capture_json` reads an identifier JSON pointer (`id` or `*_id`) from a same-origin GET and saves it in `save_as`.
- Later paths and literal fill values may use `{{identifier}}`; `{{run_id}}` is predefined. References must be declared earlier and cannot be overwritten.
- `assert_path` matches the exact pathname on the approved origin. A redirect to `/login?returnTo=%2Fapp` matches `/login`. Query parameters and fragments are ignored during this comparison and remain prohibited in the expected path. Record ID capture still requires a URL without either.
- `assert_invalid` requires one visible field selected by label, role and accessible name, or test ID. It checks the browser’s native invalid state or `aria-invalid="true"`.
- `assert_alert` takes only an exact message in `value`. It waits for this text in a visible alert or a visible element inside it. This works when an alert has no accessible name or includes a separate reference number. A matching paragraph elsewhere on the page cannot satisfy the check.
- `assert_absent` checks a named control is hidden or absent. `select_option` uses the native option value.
- `assert_page_text` requires a unique visible match for the complete phrase in `value`, with whitespace normalized.
- `assert_print` clicks the chosen control and observes a call to the current page's print function without opening a print dialog.
- `assert_http_status` uses an exact same-origin GET path and one expected `value` of `200`, `401`, `403`, `404`, `410` or `422`. It rejects redirects and discards the body.
- `click_with_failure` clicks a control while simulating a network failure (`network`) or temporary outage (`503`) for browser fetch or XHR requests matching the specified origin and path. The step requires a matching request. Unrelated writes are blocked during the simulation. The next deliberate navigation, click or input restores normal traffic for that actor. Check the visible response before retrying. Use only in an approved test environment.
- `assert_json` checks a scalar JSON pointer against a fixed `value`, or an earlier identifier via `value_ref`. `assert_json_number` compares a fixed decimal exactly, including API decimal strings with trailing zeros. Observed business values cannot become dynamic expectations.

Read-only JSON checks run through the browser with the current actor’s authenticated cookies, reject redirects, and limit the response to 64 KiB. Navigate the actor to the target app before reading JSON. Paths stay on the approved target origin. They do not persist raw responses, credentials or captured identifier values in results.

`POST /api/worker/runs/{id}/progress` records bounded step progress using the existing lease token and frozen scenario snapshot. It cannot approve a plan, renew a lease or change a run’s final outcome. A cancelled or expired worker has a short window to record final cleanup only. Existing run/scenario JSON storage carries the ordered steps; no separate workflow service or migration is needed.
