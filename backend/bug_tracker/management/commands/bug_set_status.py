"""bug_set_status — Claude updates a BugReport's status.

Common usage:
    # Marking fixed — --note + --screenshot-note (the latter required iff
    # the bug carries a screenshot; the image is purged to reclaim disk):
    python manage.py bug_set_status --bug 42 --status FIXED \\
        --note "Fixed in commit a3382a3. Please hard-refresh and re-test. File a new bug via the ladybug widget if anything is still off." \\
        --screenshot-note "Showed /schedule with the New Appointment modal; ack 'cannot be scheduled until intake is complete' was firing for a Med Mgmt session, which is now psych-eval-only."

    # Marking a regression of a prior FIXED bug:
    python manage.py bug_set_status --bug 99 --status REGRESSION --regression-of 42 \\
        --note "Same symptom as #42. Trying a different fix path: ..."

    # Won't fix:
    python manage.py bug_set_status --bug 17 --status WONTFIX \\
        --note "Working as designed — see CLAUDE.md X policy."

Allowed status values: NEW, AWAITING_CLAUDE_REVIEW, AWAITING_USER_REPLY,
TRIAGED, FIXED, REGRESSION, WONTFIX.

Screenshot-purge rule (per the maintainer 2026-05-11 PM): when --status FIXED or
WONTFIX and the row's screenshot_data_url is non-empty, --screenshot-note
is REQUIRED — the note is stored in BugReport.screenshot_note (text
field) and the raw base64 PNG is cleared so the test DB stays lean.
"""
import sys

from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from apps.bug_tracker.models import BugReport, BugReportMessage


ALLOWED_STATUSES = {s for s, _ in BugReport.STATUS_CHOICES}
PURGE_STATUSES = {"FIXED", "WONTFIX"}


class Command(BaseCommand):
    help = "Update BugReport status + optionally post a CLAUDE note + purge screenshot."

    def add_arguments(self, parser):
        parser.add_argument("--bug", type=int, required=True)
        parser.add_argument("--status", type=str, required=True,
                            help="One of: " + ", ".join(sorted(ALLOWED_STATUSES)))
        parser.add_argument("--note", type=str, default="",
                            help="Optional note that posts as a CLAUDE message on the thread.")
        parser.add_argument("--regression-of", type=int, default=0,
                            help="When --status=REGRESSION, the prior FIXED bug this recurs from.")
        parser.add_argument(
            "--screenshot-note",
            type=str,
            default="",
            help=(
                "Textual description of what the bug's screenshot showed. REQUIRED when "
                "closing FIXED/WONTFIX if a screenshot is attached — the description is "
                "stored on BugReport.screenshot_note and the raw base64 image is purged."
            ),
        )
        parser.add_argument(
            "--keep-screenshot",
            action="store_true",
            help=(
                "Escape hatch: don't purge the screenshot on FIXED/WONTFIX. Use sparingly "
                "(e.g. when the visual context is still actively useful)."
            ),
        )

    def handle(self, *args, **opts):
        new_status = (opts["status"] or "").strip().upper()
        if new_status not in ALLOWED_STATUSES:
            raise CommandError(
                f"Unknown status {new_status!r}. Allowed: {sorted(ALLOWED_STATUSES)}"
            )
        try:
            bug = BugReport.objects.get(pk=opts["bug"])
        except BugReport.DoesNotExist:
            raise CommandError(f"BugReport {opts['bug']} not found.")

        if new_status == "REGRESSION":
            if not opts["regression_of"]:
                raise CommandError("--regression-of <prior-bug-id> is required when --status=REGRESSION.")
            try:
                prior = BugReport.objects.get(pk=opts["regression_of"])
            except BugReport.DoesNotExist:
                raise CommandError(f"regression_of bug {opts['regression_of']} not found.")
            bug.regression_of = prior

        # Screenshot-purge enforcement: on FIXED/WONTFIX with a screenshot
        # present, --screenshot-note is mandatory unless --keep-screenshot.
        screenshot_note = (opts.get("screenshot_note") or "").strip()
        purge_screenshot = False
        if new_status in PURGE_STATUSES and bug.screenshot_data_url and not opts.get("keep_screenshot"):
            if not screenshot_note:
                raise CommandError(
                    f"Bug #{bug.id} has a screenshot attached. Pass --screenshot-note '<short "
                    f"description of what the image showed>' so we can purge the base64 PNG "
                    f"and keep a textual record. Or --keep-screenshot to leave the image in "
                    f"place."
                )
            purge_screenshot = True

        update_fields = ["status", "updated_at"]
        if bug.regression_of_id:
            update_fields.append("regression_of")
        if screenshot_note:
            bug.screenshot_note = (bug.screenshot_note + "\n\n" + screenshot_note).strip() if bug.screenshot_note else screenshot_note
            update_fields.append("screenshot_note")
        if purge_screenshot:
            bug.screenshot_data_url = ""
            update_fields.append("screenshot_data_url")
        bug.status = new_status
        bug.save(update_fields=update_fields)

        note = (opts["note"] or "").strip()
        if note:
            BugReportMessage.objects.create(
                bug=bug,
                author_role="CLAUDE",
                author=None,
                body=note[:8000],
            )
            BugReportMessage.objects.filter(
                bug=bug, author_role="USER", seen_by_claude_at__isnull=True,
            ).update(seen_by_claude_at=timezone.now())

        bits = [f"BugReport #{bug.id} -> status={bug.status}"]
        if bug.regression_of_id:
            bits.append(f"regression_of={bug.regression_of_id}")
        if note:
            bits.append(f"note appended ({len(note)} chars)")
        if purge_screenshot:
            bits.append("screenshot purged to disk-friendly textual note")
        sys.stdout.write(self.style.SUCCESS(" | ".join(bits) + "\n"))
