# QA Agent

A QA workspace for understandable, evidence-backed browser testing of SaaS applications.

Go controls projects, approved scenarios, and durable runs. TypeScript/Playwright executes browser checks. A web workspace explains coverage, findings, and missing checks.

This is an early local pilot for a trusted operator and controlled targets, not a production multi-tenant service. The first proof checks a sample dashboard against known paid, refunded, and cancelled orders. The deliberately faulty build displays the same wrong value as its API; independent expectations still catch it.

Read [the engineering instructions](AGENTS.md), [product research](docs/planning/research-and-product-plan.md), and [the first milestone contract](docs/milestone-1.md).

## Run locally

Prerequisites: Go 1.27.1 (CI version), Node 24.10.0, npm, Docker with Compose. The Go module declares the minimum supported Go language version.

```sh
cp .env.example .env
set -a
. ./.env
set +a
make install
make db
```

Before starting services, set `QA_ARTIFACT_DIR` in `.env` to an absolute directory on this machine that both the API and worker can access. In four terminals, load `.env` as above and run each process:

```sh
make server  # Go API at http://127.0.0.1:8080
make sample  # controlled target at http://127.0.0.1:4174
make worker  # executes leased scenarios and saves browser evidence
make web     # workspace at http://127.0.0.1:5173
```

Run `node scripts/seed.mjs` once to create a sample project and its six reviewed scenarios. Each invocation creates a new project; it does not reset existing projects. The script prints a usable CLI command. Open the web workspace and enter the local `QA_API_TOKEN`. It remains in tab memory and clears on reload.

The `.env.example` database and sample login values are explicitly synthetic local fixtures. Use distinct random API and worker tokens for a shared development machine. Never commit `.env`, customer credentials, browser state, or generated evidence. Target origins must be explicitly configured in both API and worker `QA_ALLOWED_ORIGINS`.

To see the revenue defect, stop the sample and restart it with `QA_SAMPLE_DEFECT=1 make sample`. The approved expectation remains 140000; the broken dashboard displays 230000. The assertion fails without changing its expectation.

## Testing workspace

Use **Test** to describe a journey, review the proposed checks, and approve a plan. **Results** provides real screenshots, recordings, finding review and deployment rechecks with frozen expectations. **Coverage** counts unique checks and names untested journeys. App access, AI connections, GitHub/Azure Repos, exploration and releases are under **Settings**. [Flow, evidence configuration and API details](docs/testing-workspace.md).

Set `QA_ARTIFACT_DIR` to the same absolute directory for API and worker so browser evidence can open in Results. Credentials remain in their existing protected locations.

**Results** also shows [UX notes](docs/chat.md#ux-notes-on-error-messages) when the browser spots developer-facing error messages. A check can pass and still suggest clearer wording. These local observations leave the release decision unchanged.

[Visual UX reviews](docs/testing-workspace.md#visual-ux-review) are manual by default. Open **Results → Choose screens** to inspect masked previews and send a selection. To review each new run automatically, open **Settings → AI connections → Set up automatic reviews** for the project. Pick an image-capable model and confirm. QA Agent reviews all distinct masked screenshots in batches of up to 12 per model request and groups repeated findings into one report. Select a screen within a finding to inspect each occurrence and its test steps. Visual issues stay open across reviews until a linked deployment recheck shows a visible fix at each affected step. To compare earlier findings with an existing automatic setup, choose **Enable fix verification**. This lets the model review brief descriptions of relevant prior issues with the selected screenshots. For projects enabled under the old limit, select **Review every screen** to opt in. Names and other sensitive page content can remain visible. Use a test environment with safe data.

## Release pipelines

Use `bin/qa release --manifest release.json --timeout 10m --json` to wait for a deployment, import its exact frontend/backend revisions, run approved checks, and return the gate. The **Settings → Releases** page shows the deployment URL, commits, frozen expectations, and findings. A stable deployment key lets pipeline retries resume the original run without executing actions again. See [the manifest, API, and GitHub Actions setup](docs/deployment-qa.md), including a reusable workflow example.

For a standalone run against the project's default URL:

```sh
go build -o bin/qa ./cmd/qa
QA_API_BASE_URL=https://your-private-qa-api.example \
  bin/qa run --project PROJECT_ID --scenarios SCENARIO_ID,SCENARIO_ID \
  --mode blocking --timeout 5m
```

Supply `QA_API_TOKEN` through your pipeline's secret environment. Advisory is the default mode. Exit codes:

| Code | Meaning |
|---|---|
| 0 | All selected checks passed, or an advisory run completed with a warning |
| 1 | A blocking run failed, was blocked, encountered an execution error, or was cancelled |
| 2 | Configuration, transport, timeout, or an inconsistent/incomplete API decision |

The CLI does not cancel a remote run merely because the client times out. It prints the run ID so the operator can inspect or cancel it. Approved assertions are snapshotted when a run is created. Expired worker leases become errors; the pilot does not automatically repeat potentially state-changing actions.

## Verify the implementation

```sh
make check
TEST_DATABASE_URL="$DATABASE_URL" go test -race ./...
make integration
```

`QA_PROOF_GITHUB=1 make integration` additionally verifies the complete release command with live public GitHub imports. Normal CI seeds the external repository snapshots locally and verifies the real release API, database, browser worker, and CLI resume path; command tests cover new-import/readiness boundaries with HTTP fixtures.

`make integration` builds the API and CLI, starts a disposable PostgreSQL container and healthy/faulty sample servers on temporary ports, and runs real Chromium checks. It verifies deployment records and gates, retry reuse, run-specific targets, saved source review, missing secrets, approval rejection, cancellation, persistence across API restart, CLI exit codes, and the web-to-worker flow. It removes the processes/container it creates and retains synthetic evidence in ignored `artifacts/integration-*` directories. Database unit/integration tests use temporary schemas and remove them afterward.

The GitHub Actions workflow runs the same checks on pushes and pull requests. No paid model calls or customer credentials are required. The browser integration uses a simulated model response to verify screen selection, the link to the exact preview and the saved explanation.

## Structure

| Path | Responsibility |
|---|---|
| `cmd/server` | Process configuration and HTTP server lifecycle |
| `cmd/qa` | Release-pipeline client |
| `internal/qa` | Typed scenarios, validation, persistence and run transitions |
| `internal/httpapi` | Authenticated HTTP boundary |
| `internal/planner` | OpenAI, Anthropic and Gemini proposal generation and output validation |
| `migrations` | Embedded pilot schema; applied idempotently at startup |
| `worker` | Playwright execution, leases and local evidence |
| `web` | Project, coverage, scenario and result workspace |
| `sample` | Synthetic target, fixed business data and defect switch |
| `scripts` | Sample setup and full integration proof |

## Repository context and browser discovery

**Settings → Repositories** imports selected files from a public or private GitHub or Azure Repos repository into an immutable snapshot. Choose a frontend/backend role and branch/tag/ref, describe what to test, and let the agent find relevant files using your chosen AI connection. The AI sees file names and sizes for this search; imported contents stay available for review before sharing in Chat. In **Test → Add context**, select reviewed snapshots from any mix of frontend and backend repositories for one plan. The plan records each selected commit, and all sources share the 60,000-byte context limit. Manual exact-path import remains available. Choose GitHub or Azure Repos as the provider. Azure DevOps Services uses a `https://dev.azure.com/organization/project/_git/repository` URL and an optional Code (Read) personal access token. Snapshot import tokens are used for that request only. Each snapshot records the resolved commit SHA and a content hash; the complete content is reviewable before model sharing. Re-sync creates a new snapshot. The deployed app may differ from that source revision, so it remains evidence rather than an expected-outcome oracle. See [repository limits](docs/repository-context.md).

**Settings → App exploration** schedules a bounded browser visit independently of model access. Choose a starting path, a one-to-five-page limit, and optionally an approved setup scenario for login. The worker runs that exact setup, then follows eligible same-origin links while blocking write requests. It collects visible controls, headings and text; it does not collect form values, cookies or browser storage. Observations persist and can be reviewed and included in a proposal. A completed discovery is not a passed test. [Discovery boundaries and API](docs/discovery.md) explain limitations, cancellation and leases.

Pipelines can schedule discovery as well:

```sh
bin/qa discover --project PROJECT_ID --start-path /dashboard \
  --setup-scenario APPROVED_LOGIN_SCENARIO_ID --max-pages 3 --json
```

`--json` writes the terminal discovery object to stdout and progress to stderr. Exit 0 means observation completed, 1 means error/cancellation, and 2 means client or transport failure. This command does not change approved checks or decide a release gate.

## Testing chat

To discover journeys without a prompt, open **Settings → Repositories → Set up discovery** and choose a model for this project. QA Agent scans existing repositories and updates the suggestions when you connect a repository or bring in a new revision. In **Coverage → Discovered**, expand a journey to see its evidence, save it for later, or review one check or the full plan before running. See [how discovery works](docs/repository-context.md#automatic-journey-discovery).

Choose **Prepare missing setup** to have QA Agent investigate the unfinished journeys in the background. You can leave the page and come back, or pause and resume. The report separates complete drafts from partial checks and explains remaining blockers. To [prepare gaps automatically](docs/repository-context.md#preparing-missing-setup) after future scans, enable the option in the project's discovery settings. Preparation uses extra model requests and leaves execution for your approval.

Open **Test** to describe a feature. Select the current model to change it or open **Options** for journey and browser settings. To discover sign-in, connect the frontend and backend under **Settings → Repositories**. Choose **Sign-in required** in **Settings → App & access**, then follow [the sign-in review](docs/testing-workspace.md#find-sign-in-from-your-repositories).

Choose **Whole app** or type **“test the whole app end to end”** to plan across the connected repositories. Review the proposed checks together, prepare blocked journeys separately and see the exact scope in **Results**. **Coverage** remembers open items even before you save a journey.

Use **Approved checks** to repeat a selection or type **“run all approved checks”** to repeat the existing suite. Ask **“What did we test?”** for a summary from recorded evidence. **Save & prepare** stops for review. **Prepare & run…** lets you explicitly authorize execution once the selected journey’s setup is ready. See [the chat workflow, limits and verification](docs/chat.md).

## AI proposals

For local ChatGPT subscription access, set `QA_CHATGPT_ENABLED=true`, restart the API, and choose **ChatGPT subscription → Continue with ChatGPT** in the proposal panel. Models come from the connected account; no API key is needed. See [connection setup, limits, and verification](docs/chatgpt-subscription.md).

For OpenCode’s own Go / Go Plus subscription, enable the dedicated local connection and select **OpenCode Go** in the proposal panel. Connect its Go key once and choose a model from its catalog. See [setup, billing settings, isolation, and verification](docs/opencode-go.md).

Configure the model allowlist for each provider you want to use: `QA_OPENAI_MODELS`, `QA_ANTHROPIC_MODELS`, or `QA_GEMINI_MODELS`. Use exact model IDs supporting the documented structured-output format and restart the API. Choose the provider and model in the form, then supply an API key for that request. Anthropic also has an optional workspace ID field for keys that require it. Server-managed access uses the corresponding `QA_OPENAI_API_KEY`, `QA_ANTHROPIC_API_KEY`, or `QA_GEMINI_API_KEY`; a managed multi-workspace Anthropic key also uses `QA_ANTHROPIC_WORKSPACE_ID`. Both paths use the same provider implementation; this pilot does not implement credit purchases or customer billing.

In **Test**, ask for a behavior such as “can we test sign in?” and choose **Draft plan**. QA Agent checks the connected repositories, existing setup and previous approved checks. Expand the evidence summary to see what it used. The selected provider can receive relevant source, browser observations, setup metadata and earlier test expectations. See [what is shared](docs/chat.md#storage-and-sharing). You can add [requirements](docs/sample-app-context.md) or pin a reviewed snapshot. A new plan stays unapproved until you review it. Transient BYOK keys stay out of persistence and logs; OpenCode stores its connection key in a protected local directory. Use HTTPS if accessing the API beyond localhost.

Proposal calls have a 90-second deadline and a two-call concurrency limit. API-key calls have a 6000-output-token cap; the ChatGPT subscription preview omits that unsupported field and bounds the response stream to 2 MiB. Provider errors, refusals and incomplete/invalid output are failures, not fabricated drafts. QA Agent does not retry or switch providers. OpenCode sessions stop when the runtime reports a retry; see its connection contract. See [the proposal contract](docs/ai-proposals.md) for details. Automated provider tests use a fake HTTP transport; the integration UI check simulates generation and saves through the real database. Live model quality and account/model access require a connected eligible ChatGPT account or a configured provider key, and are not established by those tests.

[Temporary test accounts](examples/fixtures/README.md) support project-specific roles, verification states and automatic cleanup in a dedicated test environment. Each application needs a trusted setup routine.

Automatic repository webhooks, broader interactive exploration, hosted browser isolation, encrypted customer secret storage, tenant accounts, billing, and hosted commercial subscription access remain separate work. The browser pilot supports one main page and `data-testid` selectors; iframe requests, popups and WebSockets return explicit errors. Configured-scenario counts are not claims of complete application coverage.

Stop local development processes with Ctrl+C and run `docker compose down` when finished. The Compose database volume is retained for your next session.
