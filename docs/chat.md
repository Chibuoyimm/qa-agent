# Testing conversations

Open **Test** inside a project and describe what should happen. Select the model name in the request to change models or connections. Switching models preserves your draft. Choose **Draft plan** to send your message and its context to the selected provider. The app can use ChatGPT, OpenCode Go, a configured model or a one-time provider key. The operator configures which options are available.

For a feature request, **Options → App access & exploration** controls whether the browser explores up to three pages before planning. You can also add context or select reviewed repository snapshots and browser observations under **Add context**. Only whole-app discovery and automatic setup require connected repositories.

Review expected outcomes, browser assertions and the target before approving a selection together. An edited expectation needs a corresponding change to the assertions. **Recent requests** returns you to the current decision. Earlier plan versions remain in the conversation.

## Answer questions about a plan

When a draft needs more information, choose **Answer questions** to focus the first unanswered field. You can answer any subset. **Update plan** sends your answers together in the same request with the selected model and context. If there are no proposed checks yet, the button says **Draft plan**. Commands quoted in an answer count as feedback. Neither action approves or runs checks.

Use **Reply in chat instead** to respond in one message. The chat draft and individual answers are saved separately in the current tab. Only reference names belong in answers about test accounts. Never paste a password or API key. For a correction, open **Assumptions to review** and choose **Correct an assumption in chat**.

The newest response opens after submission. You can reopen earlier questions and proposed checks in the conversation. Saved journey setup keeps its separate review and execution controls.

## Whole-app requests

Choose **Whole app** or type **“test the whole app end to end”** under **New request**. A new request can also use **Test scope → Whole app** with different wording. Each mode keeps its own draft. Connect repositories once under **Settings → Repositories**. GitHub and Azure Repos, multiple frontends, and multiple backends can participate in the same plan.

After consent, the agent inventories each repository at its configured ref, reads relevant files at a fixed commit, and infers user journeys. It combines related frontend and backend evidence in one plan. The review shows the files used, which journeys have proposed checks, and which journeys or requirements still lack coverage. A saved import used in place of a live read is labelled. The plan uses the project’s configured app URL and can reuse its saved browser access verification. Journeys that require another deployment should be flagged during review. Select the checks to approve and run together, then open results for the outcome of each check.

**Check for changes** reads the current revision from the Git provider. **Change revision** selects another branch, tag or commit for the next scan. **Pin commit** fixes the connection to the last checked commit. Branches are read on demand. Checking a revision leaves old plans, approvals and saved evidence intact. The commit read by the planner and the deployment tested by the browser may differ.

**Needs setup** lists journeys outside the checks ready to run. Search their names, source aliases, expected outcomes and prerequisites. **Copy setup request** includes a link to the specific item. Use Settings for credentials. **Save for later** tracks the journey in Coverage. **Save & prepare** asks for consent to look for setup, then stops for review. **Prepare & run…** requests separate permission to prepare and run that journey on the displayed target when ready. If information is missing, the agent asks for it. A follow-up to review-only preparation stays in review mode.

## Commands and results

In **Test**, “run a full check” asks whether to discover a new plan or repeat the approved checks. The **Approved checks** view lets you choose up to 50 saved checks per run. Typing “run all approved checks” offers to launch the full approved suite without a model call, subject to the same limit. The older standalone conversation still treats “full check” as the approved suite.

“Save the offer acceptance journey” saves a matching plan item. “Run the offer acceptance journey” uses its saved version. Ambiguous names open a picker. The app asks for setup or approval when necessary. With a result attached or available in the current request, “What did we test?” and “Why did this fail?” summarize the recorded evidence locally. **Explain result** sends no data to a model and starts no browser test.

The scope shown on a report belongs to that attempt. A passed run covers the selected checks. Omitted checks and journeys that needed setup remain visible, including after a recheck. **Coverage** shows open items from the latest whole-app plans alongside tracked journeys. Older approvals without a recorded selection are marked as such.

“Rerun failed checks” uses the latest run linked in this conversation. A result card's **Rerun failed checks** button selects that specific run. Only failed assertions are repeated; blocked, cancelled and infrastructure-error scenarios are not silently treated as failed assertions. The source run must have finished and belong to the same project. Expected outcomes remain unchanged. Review the action shown next to the message before sending.

Choose advisory or blocking mode before launching. Result cards poll the real run, show findings and expected outcomes, support cancellation and link to the complete report. A blocked or incomplete run is never described as passed. Losing a launch response does not prove that no run was queued; refresh the conversation to check its stored run reference.

## Storage and sharing

Each project has durable testing requests in PostgreSQL and a separate legacy conversation. Messages, validated proposals and run references survive browser reload and API restart. This is still the trusted operator-token pilot, not individual user accounts or tenant isolation. Worker tokens cannot access chat endpoints. The browser stores neither the operator token nor chat credentials in local/session storage.

App context, source file contents, transient keys and workspace headers are not stored in chat. OpenCode and ChatGPT retain their existing protected connection storage. Messages themselves are saved, so never paste credentials into the message field. Composer drafts, including application context and source selection, remain in this browser tab’s session storage across navigation and reload. Closing the tab removes that recovery copy. Transient provider keys and the operator token are excluded; full source context is not recovered from server-side chat history.

Choosing **Draft plan**, **Update plan** or **Send message** shares the current message, application context, selected reviewed sources and up to eight successful drafting exchanges from the latest 20 turns with the selected provider. Whole-app discovery and automatic setup require separate confirmation before the agent reads connected repositories. Ordinary drafting history is limited to 12,000 bytes; complete-journey exchanges can use up to 48,000 bytes. Whole older/oversized exchanges are omitted. The assembled context must fit the existing 60,000-byte limit. For older or large discussions, include relevant details in the current message. Drafting may include an attached result or the most recent run from the request. The local explanation command reads only the selected result and its plan. Previous proposals are labelled unapproved evidence, not verified business expectations.

## API

- `POST /api/projects/{id}/tasks` accepts a named journey, an existing journey ID, or `project_wide: true` for a request spanning journeys.
- `POST /api/projects/{id}/tasks/{task_id}/chat` accepts `{request_id, prompt, explain_run}` for local result summaries. For setup, include `review_only: true` in `resolve_and_run` to stop for approval. The run-capable mode requires explicit sharing consent and the project target.
- `POST /api/projects/{id}/repository-sources/{source}/revision` accepts `{previous_ref, ref}`. The server checks the provider using the saved connection. A stale ref returns a conflict.

- `GET /api/projects/{id}/chat` returns `{turns,has_older}`, oldest-to-newest within the latest 20 turns. `?before=<positive sequence>` loads an earlier page.
- `POST /api/projects/{id}/chat` accepts the existing proposal input plus `request_id` (32 lowercase hexadecimal characters). It returns one persisted turn with a validated proposal. The existing 128 KiB body, two provider-call slots, 90-second model deadline and strict proposal validation apply; HTTP requests have a 95-second deadline. A request reserves one pending drafting turn per project without holding a database transaction during inference. Failures/cancellation close the turn as an error using a fresh bounded cleanup context. Pending turns from a process interruption expire after 100 seconds when chat is read or a new request starts.
- `POST /api/projects/{id}/chat/runs` accepts `{request_id,prompt,action,mode,scenario_ids?,source_run_id?}`. Actions are `all_approved`, `selected` and `rerun_failed`. The run and conversation turn are committed in one transaction. A completed request with the same ID and JSON fingerprint returns its original turn; changed inputs conflict. The client does not retry automatically. There is no model-controlled run action.

## Verification

Go tests exercise real PostgreSQL persistence, pagination, pending recovery, concurrent replay producing one run, approval and project boundaries, failed-only reruns and unchanged expectations. HTTP tests use a synthetic provider transport to verify follow-up history, transient-key exclusion, consent, quota failure and cancellation without browser execution.

The browser harness uses synthetic model replies for chat questions and drafts. Saving/reviewing checks, execution commands, durable run conversation, healthy/blocked/faulty browser runs, failed-only reruns and complete reports use the real API, PostgreSQL and Playwright worker. Screenshots cover desktop/mobile. Actual inference through a user's live model connection remains a separate check; no OpenCode subscription key is assumed.

On 3 October 2026, a live smoke test in the retained **Chat demo** project used the connected ChatGPT subscription and `gpt-5.6-sol`. It produced one unapproved revenue draft using synthetic requirements. Its secret references, paths, selectors and independent 140000 expectation were reviewed before explicit approval. Launching that check from chat completed through the real local API, PostgreSQL and Playwright worker with a passed result. No OpenCode key or inference was used.

## Planning failures and recovery

A failed drafting turn saves a bounded failure category and a useful next action. It distinguishes an interrupted or timed-out request, an incomplete response, invalid response format, invalid plan steps, response size limits, usage limits and account/configuration problems. Invalid-plan details name validation rules and step numbers without copying model-supplied values. Raw provider bodies, partial model output, connection keys and full input context are never saved as failure diagnostics. Migration 009 adds optional failure metadata; older error turns remain readable.

**Review and retry** restores the failed message to the composer and keeps the browser’s currently saved context and selections for review. It does not call AI or queue tests. Review the connection, model, context and selected sources, re-enter any one-time provider key, and choose **Draft plan** to send the request again. Usage/account/configuration failures direct the user to review the AI connection first. Context sent only through the API, or lost when the tab was closed, must be supplied again; server history cannot reconstruct it.

There are no automatic inference retries. Replaying an existing request ID returns its saved outcome; an explicit new request uses a new ID. Retrying cannot approve a partial response or execute a plan. The resulting draft still needs approval. Errors survive reload and API restart, and interrupted requests recover from the existing pending timeout without replacing a completed plan.
