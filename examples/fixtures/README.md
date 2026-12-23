# Temporary accounts for approved checks

Install profiles on the QA Agent host once per test deployment. QA Agent can then propose a roster from the available profiles when it prepares a journey or drafts a test. The project, target and profile determine which accounts are available. A model cannot supply credentials, install code, choose new permissions or point a profile at another target.

Open **Coverage → Discovered**, expand a journey and inspect **temporary accounts**. The list shows each participant, country, role, verification state and any access restriction. Some profiles add sample records to exercise filtering and pagination. Approval is separate from preparation. Every execution gets a fresh set of accounts.

## Local Escrow example

Use an isolated, migrated test database on `127.0.0.1:55442` named `escrow_qa_journey` or `escrow_qa_accounts`. Start Escrow with this same database, the local identity simulator and logging-only notifications. The UI must use `http://127.0.0.1:3000`. Keep real users, background senders, live credentials and other test suites off this instance. The adapter refuses to prepare accounts when the user or event tables are occupied.

1. Review [the account adapter](escrow_accounts.py) against the test deployment’s schema. Use the backend Python environment with its pinned dependencies, including `asyncpg` and `pwdlib`. The account adapter does not import Escrow code for ordinary operations.
2. From the QA Agent repository, use that interpreter to generate the private configuration. Set `PROJECT_ID` to the 32-character lowercase hexadecimal QA Agent project ID. Write to a new private file outside source control.

   ```sh
   umask 077
   accounts_file=$(mktemp)
   "$ESCROW_PYTHON" -I examples/fixtures/escrow_accounts.py profiles "$PROJECT_ID" > "$accounts_file"
   ```

3. To test pending decisions, optionally append `--reconcile "$TRUSTED_ESCROW_BACKEND"` to the generator command before redirection. Use a reviewed, read-only copy of the matching backend revision with its `app/` directory. The generator pins the Python source digest. [The simulator](escrow_reconcile.py) checks a private copy of that source before loading the local reconciliation service. It supplies competing local outcomes and a repeat call. A changed snapshot requires a fresh installation. This exercises the service without live identity verification, callback delivery or real documents.
4. Merge the generated array with existing profiles, preserving unrelated entries. Set `QA_FIXTURE_CONFIG` to the same private absolute file on the API and worker, and include the test origin in `QA_ALLOWED_ORIGINS`. Give only the worker `QA_FIXTURE_ESCROW_DATABASE_URL` for the dedicated database. Keep the adapter files and interpreter at their configured absolute paths. Restart both processes.
5. Prepare a journey and check the roster before approval. Use **Refresh setup for this journey** if an old draft references a changed account profile. A saved journey retains its earlier steps until you review and save a replacement.

| Profile | Starting conditions |
| --- | --- |
| `escrow_identity` | Eligible customer with no identity submission |
| `escrow_progress` | Pending, manual review, verified, rejected with another attempt available, rejected at the limit |
| `escrow_country` | Customer outside the supported country |
| `escrow_pending` | Four pending applications, with optional local reconciliation |
| `escrow_queue` | Operations reviewer and 32 sample accounts split across review states |
| `escrow_review` | Operations reviewer and one applicant awaiting review |
| `escrow_records` | Reviewer, customer and 49 extra accounts with two pages of marketplace and delivery records |
| `escrow_suspend` | Administrator, operations reviewer, customer with an open request and trading partner |
| `escrow_reactivate` | Administrator and two customers with suspended or inactive access |

## Adapter contract

- Configure a short profile `id`, one `project_id`, one exact origin (HTTPS or local loopback), `accounts` and an empty `secret_refs` list. A roster contains 1–10 unique aliases with `role`, `verification`, `status` and optional two-letter `country`. Declare extra non-login records with `sample_accounts`. The API and worker derive the same versioned ID from the roster, extra account count, target, project, record bindings and simulation name. Changing these invalidates older selections. Change the base ID when changing the routine’s meaning.
- Provide fixed `prepare` and `cleanup` argument arrays. The worker passes the base profile ID and project via `QA_FIXTURE_PROFILE_ID` and `QA_FIXTURE_PROJECT_ID`, plus the [standard hook environment](../../docs/testing-workspace.md#engineer-installed-fresh-data). Only preparation gets the JSON object `{"accounts":[...]}` on standard input. Each entry contains the declared fields plus a generated email and password. Verify the full roster. Never log the input, store raw passwords or grant access to existing accounts.
- Return `{"ids":{}}` from preparation, optionally filling the map with exactly the declared `record_ids` (names beginning with `fixture_`, UUID values). The credential names `QA_TEST_<ALIAS>_EMAIL` and `QA_TEST_<ALIAS>_PASSWORD` are scoped to this one check. Use only isolated test addresses and password fields. Raw videos and final screenshots are disabled for roster checks. Review images use the worker’s masking rules.
- For independent totals, declare `counts` and a fixed read-only `inspect` command. Return a JSON object with exactly these keys and integer values from 0 to 99999. Optional `transition` and `advance` allow a single named local simulation. No model-supplied text becomes a command argument. Successful advancement emits `{}`.
- Write a private ownership receipt before committing data. Cleanup must verify the run, target, account IDs, ownership and related participants before making changes. It must tolerate a rolled-back preparation or prior successful cleanup. The worker tries cleanup even after an assertion failure or cancellation. It keeps the receipt if removal fails and reports the error.
- A worker on the same host checks its private temporary directory for matching orphan receipts older than 15 minutes. If cleanup cannot establish ownership, stop other runs and inspect the receipt and linked records. Keep receipts until the operator confirms cleanup. Never reset a shared database to resolve a blocked check.

The earlier [two-customer Escrow profile](escrow.py) uses the original credential-returning interface. It can coexist with these profiles.
