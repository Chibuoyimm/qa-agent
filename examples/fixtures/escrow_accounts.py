"""Temporary accounts for the **disposable, local** Escrow FX test deployment.

Run 'python escrow_accounts.py profiles PROJECT_ID' with the test deployment's
Python environment to generate the worker configuration. No application source,
provider, sign-in secret, application token or production database is required.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sys
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from uuid import UUID, uuid4

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import escrow_reconcile  # noqa: E402

ORIGIN = "http://127.0.0.1:3000"


def account(
    alias, verification="verified", *, role="customer", status="active", country="NG"
):
    return dict(
        alias=alias,
        role=role,
        status=status,
        country=country,
        verification=verification,
    )


REVIEWER = account("reviewer", role="operations")
ADMIN = account("admin", role="admin")
CUSTOMER = account("customer")
CATALOG = {
    "escrow_identity": (
        "First identity submission",
        "Fresh Nigerian customer, confirmed email, no identity attempts. Isolated local simulator. "
        "Use fictitious names, an adult date and a synthetic 11-digit BVN. A final digit 0 is "
        "rejected and 1 is verified. No external delivery, real documents or identities.",
        [account("customer", "not_started")],
        [],
    ),
    "escrow_progress": (
        "Identity history and retries",
        "Five separate NG customers. waiting has a pending attempt. manual needs review. "
        "cleared is verified. retry has an older rejection and a latest rejection 'Retry with a clear ID.' "
        "from 15 minutes ago, eligible now. capped has five rejections within 24 hours, the last "
        "15 minutes ago, ineligible. Confirmed emails. Local simulator verifies a fresh synthetic "
        "11-digit BVN ending in 1, rejects one ending in 0. No live provider. "
        "Read-only counts for all saved identity attempts per customer: /retry_attempts starts at 2, "
        "/capped_attempts at 5. These also count any newly submitted attempts.",
        [
            account("waiting", "pending"),
            account("manual", "requires_review"),
            account("cleared"),
            account("retry", "rejected"),
            account("capped", "rejected"),
        ],
        ["fixture_latest", "fixture_capped"],
    ),
    "escrow_country": (
        "Customer outside Nigeria",
        "Email confirmed. This Ghanaian customer has no identity submission or verification history.",
        [account("customer", "not_started", country="GH")],
        [],
    ),
    "escrow_pending": (
        "Pending identity decision",
        "Four separate customers, each with a pending local identity submission. No webhook sender "
        "or automatic decision service installed.",
        [account(alias, "pending") for alias in escrow_reconcile.EXPECTED],
        ["fixture_" + alias for alias in escrow_reconcile.EXPECTED],
    ),
    "escrow_queue": (
        "Multiple pages of identity reviews",
        "Operations reviewer. 31 distinct customers require review, newest first. "
        "fixture_first is the newest and fixture_last the oldest, on page two. The last is "
        "a BVN masked as 90*****0031 with one internal note 'Check the photo again.' "
        "There is exactly one pending attempt (fixture_pending), no rejected attempts. "
        "No external providers.",
        [REVIEWER],
        ["fixture_first", "fixture_last", "fixture_pending"],
    ),
    "escrow_review": (
        "Identity reviewer and applicant",
        "One fresh requires_review attempt (fixture_attempt) for applicant, empty history, "
        "no previous decision. reviewer has operations access. Use the same reviewer in "
        "a second isolated browser session for a stale decision when needed. No external "
        "services. Only act on this temporary attempt. Saved counts /verified_events and "
        "/rejected_events are notifications for that exact attempt and recipient, initially zero. "
        "The original completion time is set. /preserved_completion counts attempts preserving it (one). "
        "/decision_updates counts the two records (applicant and attempt) with update times "
        "matching the latest recorded decision (initially zero).",
        [REVIEWER, account("applicant", "requires_review")],
        ["fixture_attempt"],
    ),
    "escrow_records": (
        "Operations records across two pages",
        "Operations reviewer and customer. Exactly 51 users (last user country GH, only GH). "
        "51 locked requests, 51 accepted offers and 51 locked trades, all USD to NGN. "
        "Newest request/trade USD 100 at 1500, oldest USD 150 at 1550. Rates and amounts "
        "increase by one per row down the list of requests, offers and trades. "
        "51 delivered exchange_request.created events plus one newest dead user.kyc_rejected "
        "event with error 'Synthetic delivery stopped'. The last delivered event took 3 attempts. "
        "Page size 50. Each full page of offers or trades contains 50 identical statuses. "
        "Filtering on exchange_request.created returns 50 events then 1. Unfiltered there are "
        "49 delivered on page one and 2 on page two. No identity reviews and no failed events "
        "(dead is distinct from failed). "
        "No email, funds, processors or external delivery.",
        [REVIEWER, CUSTOMER],
        [],
    ),
    "escrow_suspend": (
        "Administrator, operations and active customer",
        "Administrator, read-only operations reviewer and two verified customers (customer and partner). "
        "The customer owns one open USD 100 to NGN request (fixture_request) with no offers. "
        "Operate on the temporary customer row only, using within_account. "
        "The marketplace excludes a user's own requests. Use partner to see the listing before suspension, "
        "then confirm no more offers can be made. No money moves. Saved totals /suspended_customers "
        "counts whether customer is suspended (0 initially), /suspension_audits counts active-to-suspended "
        "changes of customer by admin (0 initially), /open_requests counts this original request if "
        "preserved as open (1) and /offers counts offers on it (0).",
        [ADMIN, REVIEWER, CUSTOMER, account("partner")],
        ["fixture_request"],
    ),
    "escrow_reactivate": (
        "Suspended and inactive customers",
        "Administrator with two other customers. suspended is verified. inactive has a rejected "
        "identity check. Emails are confirmed. Neither can sign in until reactivated. "
        "Use within_account to identify each row. /reactivation_audits counts changes to active by "
        "admin with the matching previous state. /restored_customers counts these reactivated customers "
        "retaining their original verification states. Both totals start at zero.",
        [
            ADMIN,
            account("suspended", status="suspended"),
            account("inactive", "rejected", status="inactive"),
        ],
        [],
    ),
}


COUNTS = {
    "escrow_pending": escrow_reconcile.COUNTS,
    "escrow_suspend": [
        "/suspended_customers",
        "/suspension_audits",
        "/open_requests",
        "/offers",
    ],
    "escrow_reactivate": ["/reactivation_audits", "/restored_customers"],
    "escrow_progress": ["/retry_attempts", "/capped_attempts"],
    "escrow_review": [
        "/verified_events",
        "/rejected_events",
        "/preserved_completion",
        "/decision_updates",
    ],
}


def profiles(project, backend=None):
    if not re.fullmatch("[a-f0-9]{32}", project):
        raise ValueError("Expected a QA project identifier")
    command = [sys.executable, "-I", str(Path(__file__).resolve())]
    result = [
        dict(
            id=key,
            name=name,
            description=description,
            project_id=project,
            origins=[ORIGIN],
            accounts=accounts,
            sample_accounts={"escrow_queue": 32, "escrow_records": 49}.get(key, 0),
            record_ids=ids,
            secret_refs=[],
            prepare=command + ["prepare"],
            cleanup=command + ["cleanup"],
            **(
                dict(counts=COUNTS[key], inspect=command + ["inspect"])
                if key in COUNTS
                else {}
            ),
            environment=["QA_FIXTURE_ESCROW_DATABASE_URL"],
            timeout_ms=30000,
        )
        for key, (name, description, accounts, ids) in CATALOG.items()
    ]
    if backend:
        source = str(Path(backend).resolve(strict=True))
        pending = next(p for p in result if p["id"] == "escrow_pending")
        pending.update(
            description=escrow_reconcile.DESCRIPTION,
            transition="reconcile_pending",
            advance=command + ["advance", source, escrow_reconcile.snapshot(source)],
        )
    return result


def configuration():
    run = os.environ["QA_RUN_ID"]
    project = os.environ["QA_FIXTURE_PROJECT_ID"]
    profile = os.environ["QA_FIXTURE_PROFILE_ID"]
    if (
        not all(re.fullmatch("[0-9a-f]{32}", item) for item in (run, project))
        or profile not in CATALOG
        or os.environ["QA_TARGET_ORIGIN"] != ORIGIN
    ):
        raise ValueError("Wrong fixture scope")
    database = os.environ["QA_FIXTURE_ESCROW_DATABASE_URL"].replace(
        "postgresql+asyncpg://", "postgresql://", 1
    )
    url = urlsplit(database)
    if (
        url.scheme != "postgresql"
        or url.hostname != "127.0.0.1"
        or url.port != 55442
        or url.path not in {"/escrow_qa_journey", "/escrow_qa_accounts"}
        or url.query
        or url.fragment
    ):
        raise ValueError("Only the isolated local Escrow QA database is allowed")
    state = Path(os.environ["QA_FIXTURE_STATE_DIR"])
    if not state.is_dir() or state.is_symlink() or state.stat().st_mode & 0o077:
        raise ValueError("A private worker state directory is required")
    return (
        database,
        state / "owned.json",
        dict(run=run, project=project, profile=profile, db=url.path[1:]),
    )


def read_accounts(profile):
    raw = json.loads(sys.stdin.buffer.read(16384))
    expected = CATALOG[profile][2]
    if set(raw) != {"accounts"} or len(raw["accounts"]) != len(expected):
        raise ValueError("Wrong roster")
    for template, supplied in zip(expected, raw["accounts"], strict=True):
        data = supplied.copy()
        email, password = data.pop("email"), data.pop("password")
        alias = template["alias"].replace("_", "-")
        if (
            data != template
            or not re.fullmatch(rf"qa-{alias}-[a-f0-9]{{24}}@example\.com", email)
            or not re.fullmatch("[A-Za-z0-9_-]{32}Aa3!", password)
        ):
            raise ValueError("Unexpected account template")
    return raw["accounts"]


async def add_user(db, owned, template, digest, created):
    user = uuid4()
    email = template.get("email") or f"qa-data-{uuid4().hex}@example.com"
    status = template["verification"]
    await db.execute(
        """INSERT INTO users (id, email, country, role, status, kyc_status, risk_level,
               password_hash, created_at, updated_at, email_verified_at)
           VALUES ($1,$2,$3,$4,$5,$6,'LOW',$7,$8,$8,$8)""",
        user,
        email,
        template["country"],
        template["role"].upper(),
        template["status"].upper(),
        "PENDING" if status == "not_started" else status.upper(),
        digest,
        created,
    )
    owned[str(user)] = email
    return user


async def add_attempt(db, user, at, state, *, suffix=None, reason=None, events=None):
    attempt = uuid4()
    number = (
        "90"
        + str(secrets.randbelow(100000)).zfill(5)
        + (suffix or str(secrets.randbelow(10000)).zfill(4))
    )
    await db.execute(
        """INSERT INTO kyc_verifications
           (id,user_id,provider,provider_reference_id,id_type,masked_identifier,identifier_hash,
            status,provider_status,field_match_summary,rejection_reason,consented_at,submitted_at,
            completed_at,created_at,updated_at,review_events)
           VALUES ($1,$2,'LOCAL',$3,'BVN',$4,$5,$6,$7,$8,$9,$10,$10,$11,$10,$10,$12)""",
        attempt,
        user,
        f"local_{attempt}",
        f"90*****{number[-4:]}",
        hashlib.sha256(f"bvn:{number}".encode()).hexdigest(),
        state.upper(),
        state,
        json.dumps(
            {
                "first_name": True,
                "last_name": state == "verified",
                "date_of_birth": True,
            }
        ),
        reason,
        at,
        None if state == "pending" else at,
        json.dumps(events or []),
    )
    return str(attempt)


async def review_queue(db, owned, reviewer, digest, now):
    records = {}
    for i in range(1, 33):
        at = now - timedelta(minutes=i)
        status = "pending" if i == 32 else "requires_review"
        user = await add_user(
            db, owned, account("data", status), digest, at - timedelta(days=1)
        )
        events = []
        if i == 31:
            events.append(
                dict(
                    event_type="note",
                    reviewer_user_id=str(reviewer),
                    created_at=now.isoformat(),
                    note="Check the photo again.",
                )
            )
        attempt = await add_attempt(
            db, user, at, status, suffix=f"{i:04d}", events=events
        )
        key = {1: "fixture_first", 31: "fixture_last", 32: "fixture_pending"}.get(i)
        if key:
            records[key] = attempt
    return records


async def request(db, creator, at, offset, *, locked):
    key = uuid4()
    await db.execute(
        """INSERT INTO exchange_requests
             (id,creator_user_id,from_currency_id,to_currency_id,from_amount,preferred_rate,status,
              expires_at,created_at,updated_at)
           VALUES ($1,$2,(SELECT id FROM currencies WHERE code='USD'),
              (SELECT id FROM currencies WHERE code='NGN'),$3,$4,$5,$6,$7,$7)""",
        key,
        creator,
        100 + offset,
        1500 + offset,
        "TERMS_LOCKED" if locked else "REQUEST_OPEN",
        at + timedelta(days=2),
        at,
    )
    return key


async def operations_records(db, owned, customer, digest, now):
    # Data-only participants share a discarded, random password hash. None
    # of them can be used for sign-in by the worker or selected in a plan.
    for i in range(49):
        partner = await add_user(
            db,
            owned,
            account("data", country="GH" if i == 48 else "NG"),
            digest,
            now - timedelta(days=2, minutes=i),
        )
    for i in range(51):
        at = now - timedelta(minutes=i + 1)
        req = await request(db, customer, at, i, locked=True)
        offer = uuid4()
        await db.execute(
            """INSERT INTO exchange_offers
                 (id,request_id,offer_user_id,offered_rate,status,expires_at,created_at,updated_at)
               VALUES ($1,$2,$3,$4,'ACCEPTED',$5,$6,$6)""",
            offer,
            req,
            partner,
            1500 + i,
            at + timedelta(days=1),
            at,
        )
        await db.execute(
            """INSERT INTO trade_contracts
                 (id,request_id,accepted_offer_id,agreed_rate,from_amount,to_amount,
                  funding_deadline_at,status,created_at,updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'TERMS_LOCKED',$8,$8)""",
            uuid4(),
            req,
            offer,
            1500 + i,
            100 + i,
            (100 + i) * (1500 + i),
            at + timedelta(hours=2),
            at,
        )
        await db.execute(
            """INSERT INTO outbox_events
                 (id,event_type,aggregate_type,aggregate_id,recipient_user_id,payload,status,
                  attempt_count,created_at,updated_at)
               VALUES ($1,'exchange_request.created','exchange_request',$2,$3,'{}','DELIVERED',$4,$5,$5)""",
            uuid4(),
            req,
            customer,
            3 if i == 50 else 1,
            at,
        )
    await db.execute(
        """INSERT INTO outbox_events
             (id,event_type,aggregate_type,aggregate_id,recipient_user_id,payload,status,
              attempt_count,last_error,created_at,updated_at)
           VALUES ($1,'user.kyc_rejected','kyc_verification',$2,$3,'{}','DEAD',5,
                   'Synthetic delivery stopped',$4,$4)""",
        uuid4(),
        uuid4(),
        customer,
        now,
    )


async def prepare(db, receipt, scope):
    from pwdlib import PasswordHash

    profile = scope["profile"]
    accounts = read_accounts(profile)
    if receipt.exists() or await db.fetchval(
        "SELECT EXISTS (SELECT FROM users) OR EXISTS (SELECT FROM outbox_events)"
    ):
        raise RuntimeError("A disposable, empty account database is required")
    users, records, owned = {}, {}, {}
    now = datetime.now(timezone.utc)
    passwords = PasswordHash.recommended()
    for i, template in enumerate(accounts):
        alias = template["alias"]
        user = await add_user(
            db,
            owned,
            template,
            passwords.hash(template["password"]),
            now - timedelta(days=1, minutes=i),
        )
        users[alias] = user
        state = template["verification"]
        if template["role"] != "customer" or state == "not_started":
            continue
        count = {"capped": 5, "retry": 2}.get(alias, 1)
        for n in range(count, 0, -1):
            reason = None
            if state == "rejected":
                reason = (
                    "Retry with a clear ID." if n == 1 else "Earlier attempt rejected."
                )
            attempt = await add_attempt(
                db, user, now - timedelta(minutes=15 * n), state, reason=reason
            )
        if profile == "escrow_review":
            records["fixture_attempt"] = attempt
        elif profile == "escrow_pending":
            records["fixture_" + alias] = attempt
        elif alias in {"retry", "capped"}:
            records["fixture_latest" if alias == "retry" else "fixture_capped"] = (
                attempt
            )

    if profile in {"escrow_queue", "escrow_records"}:
        digest = passwords.hash(secrets.token_urlsafe(32))
        if profile == "escrow_queue":
            records = await review_queue(db, owned, users["reviewer"], digest, now)
        else:
            await operations_records(db, owned, users["customer"], digest, now)
    if profile == "escrow_suspend":
        records["fixture_request"] = str(
            await request(db, users["customer"], now, 0, locked=False)
        )
    if set(records) != set(CATALOG[profile][3]):
        raise RuntimeError("Inconsistent record metadata")

    # Write an ownership receipt BEFORE commit. Even if the worker is aborted
    # after commit and before receiving our reply, cleanup has the exact IDs.
    pending = receipt.with_suffix(".pending")
    with pending.open("x", encoding="utf-8") as f:
        json.dump(
            dict(
                scope=scope,
                owned=owned,
                aliases={k: str(v) for k, v in users.items()},
                records=records,
                submitted=(now - timedelta(minutes=15)).isoformat(),
            ),
            f,
        )
        f.flush()
        os.fsync(f.fileno())
    pending.rename(receipt)
    return {"ids": records}


async def access_counts(db, data):
    aliases = data["aliases"]
    suspension = data["scope"]["profile"] == "escrow_suspend"
    admin = UUID(aliases["admin"])
    # Each value is an observed count, never a verdict supplied by the model.
    states = (
        [("customer", "active", "verified")]
        if suspension
        else [
            ("suspended", "suspended", "verified"),
            ("inactive", "inactive", "rejected"),
        ]
    )
    changed, audits = 0, 0
    for alias, initial, verification in states:
        key = aliases[alias]
        row = await db.fetchrow(
            "SELECT status, kyc_status FROM users WHERE id=$1 AND email=$2",
            UUID(key),
            data["owned"][key],
        )
        if row is None:
            raise RuntimeError("Temporary customer no longer present")
        if suspension:
            changed += int(row["status"] == "SUSPENDED")
        else:
            changed += int(
                row["status"] == "ACTIVE" and row["kyc_status"] == verification.upper()
            )
        audits += await db.fetchval(
            """SELECT count(*) FROM account_audit_events
                 WHERE actor_user_id=$1 AND subject_user_id=$2 AND event_type=$3
                   AND metadata->>'status_from'=$4 AND metadata->>'status_to'=$5""",
            admin,
            UUID(key),
            "ADMIN_SUSPENDED" if suspension else "ADMIN_REACTIVATED",
            initial,
            "suspended" if suspension else "active",
        )
    if not suspension:
        return {"/restored_customers": changed, "/reactivation_audits": audits}
    request_id = UUID(data["records"]["fixture_request"])
    return {
        "/suspended_customers": changed,
        "/suspension_audits": audits,
        "/open_requests": await db.fetchval(
            """SELECT count(*) FROM exchange_requests
                WHERE id=$1 AND creator_user_id=$2 AND status='REQUEST_OPEN'""",
            request_id,
            UUID(aliases["customer"]),
        ),
        "/offers": await db.fetchval(
            "SELECT count(*) FROM exchange_offers WHERE request_id=$1", request_id
        ),
    }


async def inspect_counts(db, receipt, scope):
    data = json.loads(receipt.read_text(encoding="utf-8"))
    if scope["profile"] not in COUNTS or scope != data["scope"]:
        raise RuntimeError("Wrong temporary record scope")
    if scope["profile"] == "escrow_pending":
        return await escrow_reconcile.counts(db, receipt, data)
    if scope["profile"] in {"escrow_suspend", "escrow_reactivate"}:
        return await access_counts(db, data)
    if scope["profile"] == "escrow_review":
        key = data["aliases"]["applicant"]
        attempt = UUID(data["records"]["fixture_attempt"])
        row = await db.fetchrow(
            """SELECT k.completed_at, k.updated_at AS changed, u.updated_at AS user_changed,
                      (SELECT (e->>'created_at')::timestamptz FROM json_array_elements(k.review_events) AS e
                       WHERE e->>'event_type'='decision' ORDER BY 1 DESC LIMIT 1) AS decided
                 FROM users u JOIN kyc_verifications k ON k.user_id=u.id
                WHERE u.id=$1 AND u.email=$2 AND k.id=$3""",
            UUID(key),
            data["owned"][key],
            attempt,
        )
        if row is None:
            raise RuntimeError("Temporary verification no longer present")
        events = await db.fetch(
            """SELECT event_type FROM outbox_events
               WHERE recipient_user_id=$1 AND aggregate_id=$2 AND aggregate_type='kyc_verification'""",
            UUID(key),
            attempt,
        )
        return {
            "/verified_events": sum(
                e["event_type"] == "user.kyc_verified" for e in events
            ),
            "/rejected_events": sum(
                e["event_type"] == "user.kyc_rejected" for e in events
            ),
            "/preserved_completion": int(
                row["completed_at"] == datetime.fromisoformat(data["submitted"])
            ),
            "/decision_updates": sum(
                row[k] == row["decided"] for k in ("changed", "user_changed")
            ),
        }
    totals = {}
    for alias in ("retry", "capped"):
        key = data["aliases"][alias]
        result = await db.fetchval(
            """SELECT count(k.id) FROM users u LEFT JOIN kyc_verifications k ON k.user_id=u.id
               WHERE u.id=$1 AND u.email=$2 GROUP BY u.id""",
            UUID(key),
            data["owned"][key],
        )
        if result is None:
            raise RuntimeError("Temporary user no longer present")
        totals[f"/{alias}_attempts"] = result
    return totals


async def cleanup(db, receipt, scope):
    if not receipt.exists():
        return {}
    data = json.loads(receipt.read_text(encoding="utf-8"))
    if scope != data["scope"] or not data["owned"]:
        raise RuntimeError("Ownership receipt mismatch")
    users = [UUID(key) for key in data["owned"]]
    rows = await db.fetch(
        "SELECT id,email FROM users WHERE id=ANY($1::uuid[]) FOR UPDATE", users
    )
    if not rows:
        return {}  # A rolled-back preparation or an already completed cleanup.
    if {str(row["id"]): row["email"] for row in rows} != data["owned"]:
        raise RuntimeError("Temporary users no longer match the receipt")
    # Never cascade onto an offer, trade, audit or relisting owned by a
    # different participant. Mixed ownership keeps the whole transaction intact.
    requests = [
        r["id"]
        for r in await db.fetch(
            "SELECT id FROM exchange_requests WHERE creator_user_id=ANY($1::uuid[]) FOR UPDATE",
            users,
        )
    ]
    mixed = await db.fetchval(
        """SELECT EXISTS (SELECT FROM exchange_offers
                           WHERE (request_id=ANY($1::uuid[])) <> (offer_user_id=ANY($2::uuid[])))
            OR EXISTS (SELECT FROM account_audit_events
                       WHERE (actor_user_id=ANY($2::uuid[])) <> (subject_user_id=ANY($2::uuid[])))
            OR EXISTS (SELECT FROM exchange_requests WHERE relisted_from_request_id=ANY($1::uuid[])
                       AND NOT creator_user_id=ANY($2::uuid[]))
            OR EXISTS (SELECT FROM trade_contracts t JOIN exchange_offers o ON o.id=t.accepted_offer_id
                       WHERE t.request_id=ANY($1::uuid[]) AND t.request_id<>o.request_id)""",
        requests,
        users,
    )
    if mixed:
        raise RuntimeError("Foreign participant detected")
    await db.execute(
        "DELETE FROM outbox_events WHERE recipient_user_id=ANY($1::uuid[])", users
    )
    await db.execute(
        "DELETE FROM idempotency_records WHERE principal_user_id=ANY($1::uuid[])", users
    )
    await db.execute(
        "DELETE FROM account_audit_events WHERE subject_user_id=ANY($1::uuid[])", users
    )
    await db.execute(
        "DELETE FROM trade_contracts WHERE request_id=ANY($1::uuid[])", requests
    )
    await db.execute(
        "DELETE FROM exchange_offers WHERE request_id=ANY($1::uuid[])", requests
    )
    await db.execute("DELETE FROM exchange_requests WHERE id=ANY($1::uuid[])", requests)
    await db.execute(
        "DELETE FROM kyc_verifications WHERE user_id=ANY($1::uuid[])", users
    )
    await db.execute("DELETE FROM users WHERE id=ANY($1::uuid[])", users)
    return {}


async def advance(db, receipt, scope):
    data = json.loads(receipt.read_text(encoding="utf-8"))
    if scope["profile"] != "escrow_pending" or data["scope"] != scope:
        raise RuntimeError("No transition for this account profile")
    database, _, _ = configuration()
    return await escrow_reconcile.reconcile(
        db, receipt, data, database, sys.argv[2], sys.argv[3]
    )


async def execute(action):
    import asyncpg

    database, receipt, scope = configuration()
    db = await asyncpg.connect(database, timeout=5, command_timeout=10)
    try:
        async with db.transaction(readonly=action is inspect_counts):
            await db.execute("SELECT pg_advisory_xact_lock(123456, 2281)")
            if await db.fetchval("SELECT current_database()") != scope["db"]:
                raise RuntimeError("Unexpected database")
            result = await action(db, receipt, scope)
        print(json.dumps(result))
    finally:
        await db.close()


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) == 2 and args[0] == "profiles":
        print(json.dumps(profiles(args[1]), indent=2))
    elif len(args) == 4 and args[0] == "profiles" and args[2] == "--reconcile":
        print(json.dumps(profiles(args[1], args[3]), indent=2))
    elif len(args) == 3 and args[0] == "advance":
        asyncio.run(execute(advance))
    elif args in (["prepare"], ["cleanup"]):
        asyncio.run(execute(prepare if args[0] == "prepare" else cleanup))
    elif args == ["inspect"]:
        asyncio.run(execute(inspect_counts))
    else:
        raise SystemExit(
            "Use profiles PROJECT_ID [--reconcile APPROVED_BACKEND], prepare, inspect, advance or cleanup"
        )
