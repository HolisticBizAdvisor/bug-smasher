from django.conf import settings
from django.db import models


class BugReport(models.Model):
    """In-app bug report filed via the floating bug-catcher widget.

    V2 adds screenshot capture, multi-message thread (BugReportMessage),
    regression tracking, and Claude-Code-aware status enum.

    Lifecycle:
      NEW (just filed) → AWAITING_CLAUDE_REVIEW (Claude sees it on next
      app_open_bugs pull) → either FIXED, AWAITING_USER_REPLY (Claude
      needs more info), WONTFIX, or REGRESSION (recurrence of an earlier
      FIXED bug — regression_of points at the prior). When AWAITING_USER_REPLY
      and the user replies, status flips back to AWAITING_CLAUDE_REVIEW.

    DB tables involved (referenced in CLAUDE.md):
      bug_tracker_bugreport          (this model)
      bug_tracker_bugreportmessage   (thread messages)
    """

    STATUS_CHOICES = [
        ("NEW", "New"),
        ("AWAITING_CLAUDE_REVIEW", "Awaiting Claude review"),
        ("AWAITING_USER_REPLY", "Awaiting user reply"),
        ("TRIAGED", "Triaged"),
        ("FIXED", "Fixed"),
        ("REGRESSION", "Regression (recurrence)"),
        ("WONTFIX", "Won't fix"),
    ]
    OPEN_STATUSES = ("NEW", "AWAITING_CLAUDE_REVIEW", "AWAITING_USER_REPLY", "TRIAGED")

    AUTHOR_ROLE_CLAUDE = "CLAUDE"
    AUTHOR_ROLE_USER = "USER"
    AUTHOR_ROLE_REVIEWER = "REVIEWER"

    reporter = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="bug_reports",
    )
    page_url = models.CharField(max_length=2000, blank=True, default="")
    body = models.TextField(help_text="Initial free-form bug description from the reporter.")
    env_label = models.CharField(max_length=16, blank=True, default="", db_index=True)
    user_agent = models.CharField(max_length=512, blank=True, default="")

    screenshot_data_url = models.TextField(
        blank=True,
        default="",
        help_text=(
            "Optional base64 'data:image/png;base64,...' screenshot of the page captured "
            "via html2canvas at report time. Empty = no screenshot. Stored verbatim; can be "
            "rendered in <img src> as-is. Purged to '' when the bug is closed FIXED/WONTFIX "
            "(screenshot_note holds the textual description for future recall)."
        ),
    )
    screenshot_note = models.TextField(
        blank=True,
        default="",
        help_text=(
            "Claude-authored textual description of what the original screenshot showed. "
            "Populated when the bug is closed and the screenshot_data_url is purged to "
            "reclaim disk. Searchable record for regression detection on visual symptoms."
        ),
    )

    status = models.CharField(max_length=24, choices=STATUS_CHOICES, default="NEW", db_index=True)

    # Regression tracking — when a user re-reports a previously FIXED bug,
    # the new BugReport gets status=REGRESSION and regression_of points at
    # the prior bug. Forces Claude (per CLAUDE.md rule) not to repeat the
    # same fix approach.
    regression_of = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="regressions",
    )

    # Legacy V1 single-reply fields (kept for any existing rows; new flow uses
    # BugReportMessage). Safe to ignore for V2 work — do not write to these.
    reviewer_reply = models.TextField(blank=True, default="")
    replied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="bug_reports_replied",
    )
    replied_at = models.DateTimeField(null=True, blank=True)
    reply_seen_at = models.DateTimeField(null=True, blank=True)

    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["status", "-created_at"]),
            models.Index(fields=["reporter", "-created_at"]),
        ]

    def __str__(self):
        who = self.reporter.email if self.reporter_id else "anonymous"
        return f"BugReport #{self.pk} by {who} ({self.status})"

    @property
    def unread_for_user_count(self) -> int:
        """Messages on this bug from non-USER authors that the user hasn't
        seen yet. Drives the pill counter on the widget."""
        return self.messages.filter(
            seen_by_user_at__isnull=True,
        ).exclude(author_role=self.AUTHOR_ROLE_USER).count()


class BugReportMessage(models.Model):
    """One message in a bug's back-and-forth thread.

    The original BugReport.body is the implicit first message from the
    user; subsequent USER/CLAUDE/REVIEWER messages live here.
    """

    AUTHOR_ROLE_CHOICES = [
        ("USER", "User"),
        ("CLAUDE", "Claude Code"),
        ("REVIEWER", "Human reviewer"),
    ]

    bug = models.ForeignKey(BugReport, on_delete=models.CASCADE, related_name="messages")
    author_role = models.CharField(max_length=12, choices=AUTHOR_ROLE_CHOICES)
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="bug_messages",
        help_text="Null when author_role=CLAUDE (Claude doesn't have a User row).",
    )
    body = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    seen_by_user_at = models.DateTimeField(null=True, blank=True)
    seen_by_claude_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["created_at"]
        indexes = [
            models.Index(fields=["bug", "created_at"]),
        ]

    def __str__(self):
        preview = (self.body or "").replace("\n", " ")[:60]
        return f"BugMsg #{self.pk} bug={self.bug_id} [{self.author_role}] {preview}"
