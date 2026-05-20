"""bug_post_message — Claude posts a message on a BugReport thread.

This is how Claude asks the user for clarification on a bug. The message
appears in the user's bug-catcher widget as an unread pill counter.
Status flips to AWAITING_USER_REPLY.

Usage:
    python manage.py bug_post_message --bug 42 --body "Can you tell me which page you were on when..."
    python manage.py bug_post_message --bug 42 --body-file /tmp/msg.txt
    python manage.py bug_post_message --bug 42 --body "..." --no-status-change

Also marks any prior USER messages on this bug as seen by Claude (so
app_open_bugs doesn't keep re-surfacing this bug as "user replied").
"""
import sys

from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from apps.bug_tracker.models import BugReport, BugReportMessage


class Command(BaseCommand):
    help = "Post a CLAUDE-author message on a BugReport thread."

    def add_arguments(self, parser):
        parser.add_argument("--bug", type=int, required=True, help="BugReport.id")
        parser.add_argument("--body", type=str, default="", help="Message body (or use --body-file)")
        parser.add_argument("--body-file", type=str, default="", help="Read message body from this file")
        parser.add_argument("--no-status-change", action="store_true",
                            help="Leave status unchanged (default: flip to AWAITING_USER_REPLY)")

    def handle(self, *args, **opts):
        body = opts["body"]
        if opts["body_file"]:
            with open(opts["body_file"]) as f:
                body = f.read()
        body = (body or "").strip()
        if not body:
            raise CommandError("--body (or --body-file) is required and must be non-empty.")

        try:
            bug = BugReport.objects.get(pk=opts["bug"])
        except BugReport.DoesNotExist:
            raise CommandError(f"BugReport {opts['bug']} not found.")

        # Mark any prior USER messages on this bug as seen by Claude (we
        # just processed them by posting this reply).
        BugReportMessage.objects.filter(
            bug=bug, author_role="USER", seen_by_claude_at__isnull=True,
        ).update(seen_by_claude_at=timezone.now())

        msg = BugReportMessage.objects.create(
            bug=bug,
            author_role="CLAUDE",
            author=None,
            body=body[:8000],
        )

        if not opts["no_status_change"]:
            bug.status = "AWAITING_USER_REPLY"
            bug.save(update_fields=["status", "updated_at"])

        sys.stdout.write(self.style.SUCCESS(
            f"Posted CLAUDE message #{msg.id} on BugReport #{bug.id}. Status: {bug.status}\n"
        ))
