"""app_open_bugs — emit JSON for Claude Code's bug-log session check.

Lists every bug currently needing Claude's attention:
  - status in NEW or AWAITING_CLAUDE_REVIEW
  - has at least one unseen USER reply (covers AWAITING_USER_REPLY -> user
    replied case so Claude sees the reply on the very next pull)

Output is a single JSON object on stdout — designed to be `python -c` /
pipe-friendly. Stderr carries human-readable status.

Usage (from host):
    sudo -i -u myapp-prod-svc podman exec -i myapp-prod-backend \\
        python manage.py app_open_bugs

Options:
    --include-fixed       also include recently-FIXED bugs (for regression
                          detection — Claude should grep newly-arrived bugs
                          for similarity to these and mark recurrences)
    --reporter EMAIL      scope to one reporter (default: all)
    --limit N             cap output (default 50)
"""
import json
import sys
from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from apps.bug_tracker.models import BugReport, BugReportMessage


class Command(BaseCommand):
    help = "Emit JSON of bug reports needing Claude attention (for Claude Code session startup)."

    def add_arguments(self, parser):
        parser.add_argument("--include-fixed", action="store_true",
                            help="Also include recently FIXED bugs (regression detection).")
        parser.add_argument("--reporter", type=str, default="",
                            help="Scope to one reporter email.")
        parser.add_argument("--limit", type=int, default=50)
        parser.add_argument("--fixed-window-days", type=int, default=30)

    def handle(self, *args, **opts):
        from django.db.models import Q
        attention_statuses = ["NEW", "AWAITING_CLAUDE_REVIEW", "AWAITING_USER_REPLY"]
        qs = BugReport.objects.select_related("reporter", "regression_of").prefetch_related("messages")

        # Bugs Claude needs to look at: status flagged for attention, OR
        # an unseen USER message exists on an AWAITING_USER_REPLY bug
        # (which means the user replied since Claude last looked).
        attention = qs.filter(
            Q(status__in=attention_statuses)
            | Q(messages__author_role="USER", messages__seen_by_claude_at__isnull=True)
        ).distinct().order_by("-updated_at")

        if opts["reporter"]:
            attention = attention.filter(reporter__email=opts["reporter"])

        attention = attention[: max(1, opts["limit"])]

        out = {
            "generated_at": timezone.now().isoformat(),
            "attention": [self._serialize(b, opts) for b in attention],
        }

        if opts["include_fixed"]:
            since = timezone.now() - timedelta(days=opts["fixed_window_days"])
            fixed = qs.filter(status="FIXED", updated_at__gte=since).order_by("-updated_at")[:30]
            out["recently_fixed"] = [self._serialize(b, opts, include_screenshot=False) for b in fixed]

        sys.stdout.write(json.dumps(out, indent=2, default=str))
        sys.stdout.write("\n")
        sys.stderr.write(
            f"app_open_bugs: {len(out['attention'])} bug(s) need attention"
            + (f", {len(out.get('recently_fixed', []))} recently fixed" if opts["include_fixed"] else "")
            + "\n"
        )

    def _serialize(self, b: BugReport, opts, include_screenshot: bool = True) -> dict:
        msgs = list(b.messages.all().order_by("created_at"))
        return {
            "id": b.id,
            "status": b.status,
            "reporter": b.reporter.email if b.reporter_id else None,
            "page_url": b.page_url,
            "env_label": b.env_label,
            "body": b.body,
            "screenshot_data_url": b.screenshot_data_url if include_screenshot else "",
            "has_screenshot": bool(b.screenshot_data_url),
            "regression_of_id": b.regression_of_id,
            "created_at": b.created_at.isoformat(),
            "updated_at": b.updated_at.isoformat(),
            "messages": [
                {
                    "id": m.id,
                    "author_role": m.author_role,
                    "body": m.body,
                    "created_at": m.created_at.isoformat(),
                    "seen_by_user_at": m.seen_by_user_at.isoformat() if m.seen_by_user_at else None,
                    "seen_by_claude_at": m.seen_by_claude_at.isoformat() if m.seen_by_claude_at else None,
                    "needs_claude_attention": (
                        m.author_role == "USER" and m.seen_by_claude_at is None
                    ),
                }
                for m in msgs
            ],
        }
