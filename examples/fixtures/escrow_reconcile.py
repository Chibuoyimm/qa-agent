"""Optional, local reconciliation for the temporary Escrow identity accounts.

Only the operator may install the reviewed service snapshot. A plan supplies
no code, provider URL, event payload, file path, account ID or command argument.
"""

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
from uuid import UUID

# Words are public profile metadata. The check itself chooses the expectations.
DESCRIPTION = (
    "Four customers, each with one pending local attempt. Record IDs fixture_customer, "
    "fixture_denied, fixture_manual, fixture_waiting by alias. Installed transition "
    "reconcile_pending runs the pinned backend's real reconciliation twice with overlapping "
    "transactions, then repeats once. A local provider supplies verified for customer, rejected for "
    "denied, requires_review for manual, pending for waiting. The slower transaction returns "
    "conflicting final results for the first three after the first commit. No external services. "
    "Read back /pending_attempts, /completed_attempts (timestamp set), /matching_states "
    "(attempt and customer both in intended state), /all_events, and correct event counts "
    "/verified_events, /rejected_events, /manual_events tied to each attempt and recipient. "
    "After transition /first_updates, /late_updates, /repeat_updates measure reported changes, "
    "/preserved_attempts counts all 4 records retaining their state and times since the first commit."
)
COUNTS = [
    "/pending_attempts",
    "/completed_attempts",
    "/matching_states",
    "/all_events",
    "/verified_events",
    "/rejected_events",
    "/manual_events",
    "/first_updates",
    "/late_updates",
    "/repeat_updates",
    "/preserved_attempts",
]
EXPECTED = {
    "customer": "verified",
    "denied": "rejected",
    "manual": "requires_review",
    "waiting": "pending",
}


def snapshot(backend, destination=None):
    # Only import the exact Python source seen by the operator at installation.
    # A checkout update needs a new installation. Never import a sibling .env,
    # compiled file, plugin or module from a working tree during execution.
    root = Path(backend).resolve(strict=True)
    catalog = {}
    for path in sorted((root / "app").rglob("*.py")):
        if (
            not path.is_file()
            or path.is_symlink()
            or not path.resolve().is_relative_to(root)
        ):
            raise ValueError("A regular local service snapshot is required")
        key = path.relative_to(root).as_posix()
        content = path.read_bytes()
        catalog[key] = hashlib.sha256(content).hexdigest()
        if destination:
            target = destination / key
            target.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
            with target.open("xb") as stream:
                stream.write(content)
    if "app/services/kyc.py" not in catalog or "app/__init__.py" not in catalog:
        raise RuntimeError("The installed Escrow service is missing")
    return hashlib.sha256(json.dumps(catalog, sort_keys=True).encode()).hexdigest()


async def records(db, data):
    rows = await db.fetch(
        """SELECT k.id, k.provider_reference_id, k.user_id, u.email, k.status, k.completed_at,
                  k.updated_at, u.kyc_status, u.updated_at AS user_changed
             FROM kyc_verifications k JOIN users u ON u.id=k.user_id"""
    )
    if len(rows) != len(EXPECTED):
        raise RuntimeError("An isolated set of pending checks is required")
    by_id = {str(r["id"]): r for r in rows}
    result = {}
    for alias in EXPECTED:
        key = data["aliases"][alias]
        attempt = data["records"]["fixture_" + alias]
        row = by_id[attempt]
        if (
            str(row["user_id"]) != key
            or row["email"] != data["owned"][key]
            or row["provider_reference_id"] != "local_" + attempt
        ):
            raise RuntimeError("Unowned identity check")
        result[alias] = row
    return result


def versions(rows):
    return {
        alias: [
            str(row[k])
            for k in (
                "status",
                "completed_at",
                "updated_at",
                "kyc_status",
                "user_changed",
            )
        ]
        for alias, row in rows.items()
    }


async def counts(db, receipt, data):
    rows = await records(db, data)
    report_path = receipt.with_name("reconciliation.json")
    report = json.loads(report_path.read_text()) if report_path.exists() else {}
    actual = versions(rows)
    events = await db.fetch(
        """SELECT aggregate_type, aggregate_id, recipient_user_id, event_type
             FROM outbox_events WHERE recipient_user_id=ANY($1::uuid[])
                OR aggregate_id=ANY($2::uuid[])""",
        [UUID(k) for k in data["owned"]],
        [r["id"] for r in rows.values()],
    )
    result = {
        "/pending_attempts": sum(r["status"] == "PENDING" for r in rows.values()),
        "/completed_attempts": sum(
            r["completed_at"] is not None for r in rows.values()
        ),
        "/matching_states": sum(
            rows[k]["status"] == rows[k]["kyc_status"] == expected.upper()
            for k, expected in EXPECTED.items()
        ),
        "/all_events": len(events),
        "/preserved_attempts": sum(
            report.get("versions", {}).get(alias) == state
            for alias, state in actual.items()
        ),
        "/first_updates": report.get("first", 0),
        "/late_updates": report.get("late", 0),
        "/repeat_updates": report.get("repeat", 0),
    }
    for alias, key in (
        ("customer", "/verified_events"),
        ("denied", "/rejected_events"),
        ("manual", "/manual_events"),
    ):
        result[key] = sum(
            e["aggregate_type"] == "kyc_verification"
            and e["aggregate_id"] == rows[alias]["id"]
            and e["recipient_user_id"] == rows[alias]["user_id"]
            and e["event_type"] == "user.kyc_" + EXPECTED[alias]
            for e in events
        )
    return result


async def reconcile(db, receipt, data, database, backend, pinned):
    rows = await records(db, data)
    if any(
        r["status"] != "PENDING" or r["kyc_status"] != "PENDING" for r in rows.values()
    ):
        raise RuntimeError("Reconciliation requires untouched temporary accounts")
    work = receipt.with_name("service")
    work.mkdir(mode=0o700)
    if snapshot(backend, work) != pinned:
        raise RuntimeError("Reinstall the approved service snapshot")
    os.chdir(work)
    url = database.replace("postgresql://", "postgresql+asyncpg://", 1)
    os.environ.update(
        APP_DATABASE_URL=url,
        APP_NOTIFICATION_PROVIDER="logging",
        APP_KYC_PROVIDER="local",
    )
    sys.path.insert(0, str(work))
    from app.domain.enums import KycProvider, KycVerificationStatus
    from app.infrastructure.database.session import engine
    from app.integrations.youverify import KycProviderResult
    from app.services.kyc import KycService

    by_ref = {row["provider_reference_id"]: alias for alias, row in rows.items()}
    started, release = asyncio.Event(), asyncio.Event()

    class LocalDecision:
        def __init__(self, late=False):
            self.late = late

        async def retrieve_identity(self, *, provider_reference_id, id_type):
            # Refuse any request outside this run's exact four attempts.
            alias = by_ref[provider_reference_id]
            status = EXPECTED[alias]
            if self.late:
                started.set()
                await release.wait()
                if status != "pending":
                    status = "rejected" if status == "verified" else "verified"
            return KycProviderResult(
                provider=KycProvider.LOCAL,
                provider_reference_id=provider_reference_id,
                status=KycVerificationStatus(status),
                provider_status=status,
                field_match_summary={
                    "first_name": True,
                    "last_name": True,
                    "date_of_birth": True,
                },
                rejection_reason="Local test decision."
                if status == "rejected"
                else None,
            )

    try:
        # The slow call has read its pending batch before the other starts.
        # Its stale decision reaches the real service after the winner commits.
        async with asyncio.timeout(15), asyncio.TaskGroup() as group:
            late = group.create_task(
                KycService(provider=LocalDecision(True)).reconcile_pending(limit=4)
            )
            await started.wait()
            service = KycService(provider=LocalDecision())
            first = await service.reconcile_pending(limit=4)
            committed = versions(await records(db, data))
            release.set()
        repeat = await service.reconcile_pending(limit=4)
        with receipt.with_name("reconciliation.json").open("x") as f:
            json.dump(
                dict(
                    first=first, late=late.result(), repeat=repeat, versions=committed
                ),
                f,
            )
        return {}
    finally:
        await engine.dispose()
