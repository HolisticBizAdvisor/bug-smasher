# Bug Smasher — Autonomous Claude-Code-Backed Bug Triage

> **Quick share for a dev friend.** This is a working production design for an in-app
> bug reporting feature that uses Claude Code to autonomously triage, clarify,
> and (when scope permits) fix reported bugs — escalating to email when a
> change is too substantial to ship without human review.
>
> Stack: Django REST + React + headless Claude Code CLI under cron.
> The pattern works for any web app where you have shell access for a cron job
> and want LLM-driven bug triage without sitting at the keyboard.

## How it works in 60 seconds

```
┌──────────────────────────────────────────────────────────────────────────┐
│  USER FLOW                                                                │
│  ─────────                                                                │
│  Logged-in user clicks the floating ladybug → modal opens →              │
│  fills out "Issue" + "Expected" → optional html2canvas screenshot →      │
│  POSTs to /api/bug-tracker/report/.                                       │
│                                                                           │
│  Bug lands in DB as BugReport row with status=NEW.                       │
└──────────────────────────────────────────────────────────────────────────┘
                                    │
                                    │  (~ 2 min later, max)
                                    ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  AUTONOMOUS TRIAGE LOOP                                                  │
│  ──────────────────────                                                  │
│  cron → bug-triage-tick.sh (every 2 min):                          │
│     ├─ pulls open bugs from prod + test envs via                         │
│     │  `python manage.py app_open_bugs`                                │
│     ├─ decides whether to fire a full run                                │
│     │   • >=20 min since last run, OR                                    │
│     │   • >=5 new bugs since last run                                    │
│     │   AND at least one open bug                                        │
│     └─ if YES → bug-triage-run.sh fires:                           │
│          spawns `claude -p <triage-prompt.md>` with bypassPermissions    │
│          model: claude-opus-4-7, timeout 30 min                          │
└──────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  CLAUDE'S DECISION PER BUG (one of 5 paths)                              │
│  ─────────────────────────                                               │
│  A. REGRESSION   — recurrence of a recently FIXED bug; uses different    │
│                    code path. `bug_set_status --status REGRESSION`       │
│  B. CLARIFY      — bug is ambiguous; posts a question on the thread     │
│                    (`bug_post_message`). Status flips to                 │
│                    AWAITING_USER_REPLY; user sees a pill counter on      │
│                    the widget; their reply re-arms Claude.               │
│  C. MINOR FIX    — touches 1-3 files, <150 LoC, no models/auth/infra:   │
│                    Claude edits code → commits as bug-crusher author →   │
│                    deploys dev→test→prod → `bug_set_status FIXED`        │
│                    with a retest message → audit row in app-journal.       │
│  D. WONTFIX      — working-as-designed or unreproducible; closes with    │
│                    an explanation message.                               │
│  E. ESCALATE     — anything bigger than MINOR. Plan filed to app-journal,  │
│                    bug parked as TRIAGED with a reference to the plan,   │
│                    email fires to maintainer@example.com via Mailgun     │
│                    with PHI-safe metadata only.                          │
└──────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  REPORTER GETS A REPLY                                                   │
│  ────────────────────                                                    │
│  Same widget surfaces Claude's messages as a thread. Pill counter on     │
│  the ladybug shows unread reply count. User can reply inline; their      │
│  reply re-flips status to AWAITING_CLAUDE_REVIEW.                        │
│                                                                           │
│  Admin dashboard (SYSTEM_ADMIN only) shows EVERY bug across the          │
│  platform with full message thread, screenshot, metric tiles.            │
└──────────────────────────────────────────────────────────────────────────┘
```

The autonomy boundary lives entirely in the triage prompt — Claude reads it
each session and uses it to decide MINOR vs SUBSTANTIAL. The hard ceilings
are: 1-3 files, <150 LoC, no migrations, no auth/permissions, no integrations,
no infra. Everything else escalates.

What follows is the complete source for each piece.

---

## Table of contents

- [1. Data model](#1-data-model)
- [2. REST API](#2-rest-api)
- [3. Patient-facing widget (BugCatcher.jsx)](#3-patient-facing-widget-bugcatcherjsx)
- [4. Admin dashboard (BugDashboard.jsx)](#4-admin-dashboard-bugdashboardjsx)
- [5. Management commands — Claude's CLI surface](#5-management-commands--claudes-cli-surface)
  - [5.1 `app_open_bugs` — what Claude sees on session start](#51-app_open_bugs--what-claude-sees-on-session-start)
  - [5.2 `bug_post_message` — Claude asks the user for clarification](#52-bug_post_message--claude-asks-the-user-for-clarification)
  - [5.3 `bug_set_status` — Claude closes / escalates / regression-tags a bug](#53-bug_set_status--claude-closes--escalates--regression-tags-a-bug)
- [6. Autonomous triage infrastructure](#6-autonomous-triage-infrastructure)
  - [6.1 The cron entry](#61-the-cron-entry)
  - [6.2 `bug-triage-tick.sh` — the gate](#62-bug-triage-ticksh--the-gate)
  - [6.3 `bug-triage-run.sh` — the launcher](#63-bug-triage-runsh--the-launcher)
  - [6.4 The triage prompt (full text)](#64-the-triage-prompt-full-text)
- [7. Email escalation snippet](#7-email-escalation-snippet)
- [8. Reproducing this in your own project](#8-reproducing-this-in-your-own-project)

---

## 1. Data model

Two Django models. `BugReport` is the bug itself; `BugReportMessage` is one
row per message in the user ⇄ Claude thread. The original bug body is the
implicit first user message; replies live in the message table.

```python
# backend/apps/bug_tracker/models.py
from django.conf import settings
from django.db import models


class BugReport(models.Model):
    """In-app bug report filed via the floating bug-catcher widget.

    Lifecycle:
      NEW (just filed) → AWAITING_CLAUDE_REVIEW (Claude sees it on next
      app_open_bugs pull) → either FIXED, AWAITING_USER_REPLY (Claude
      needs more info), WONTFIX, or REGRESSION (recurrence of an earlier
      FIXED bug — regression_of points at the prior). When AWAITING_USER_REPLY
      and the user replies, status flips back to AWAITING_CLAUDE_REVIEW.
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
        "self", on_delete=models.SET_NULL, null=True, blank=True,
        related_name="regressions",
    )

    # Legacy V1 single-reply fields (kept for any existing rows; new flow uses
    # BugReportMessage). Safe to ignore for V2 work — do not write to these.
    reviewer_reply = models.TextField(blank=True, default="")
    replied_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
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
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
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
```

Key design notes:

- **`author_role` enum** — `USER` / `CLAUDE` / `REVIEWER`. Claude doesn't have a Django User row, so `author` FK is null on CLAUDE messages. The role is what drives UI styling, "unread" semantics, and what `app_open_bugs` exposes back to Claude.
- **Two seen-at timestamps per message** — `seen_by_user_at` (user opened the thread; Claude marks via `bug_post_message`) and `seen_by_claude_at` (Claude marks USER messages seen as it acts on them so they don't re-surface).
- **Screenshot lifecycle** — `screenshot_data_url` is a raw base64 PNG, stored inline (no S3 dep). On bug close, Claude is required to author a textual `screenshot_note` and the raw image gets purged. Keeps test DBs lean while preserving searchable visual context.
- **Regression FK** — `regression_of` makes recurrences first-class. The triage prompt forbids re-using the same fix path on a regression, so this surfaces the constraint to Claude.

### Initial migration

```python
# backend/apps/bug_tracker/migrations/0001_initial.py
import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True
    dependencies = [migrations.swappable_dependency(settings.AUTH_USER_MODEL)]
    operations = [
        migrations.CreateModel(
            name='BugReport',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False)),
                ('page_url', models.CharField(blank=True, default='', max_length=2000)),
                ('body', models.TextField()),
                ('env_label', models.CharField(blank=True, default='', max_length=16)),
                ('user_agent', models.CharField(blank=True, default='', max_length=512)),
                ('status', models.CharField(choices=[
                    ('NEW', 'New'), ('TRIAGED', 'Triaged'), ('REPLIED', 'Replied'),
                    ('RESOLVED', 'Resolved'), ('WONTFIX', "Won't fix"),
                ], db_index=True, default='NEW', max_length=12)),
                ('reviewer_reply', models.TextField(blank=True, default='')),
                ('replied_at', models.DateTimeField(blank=True, null=True)),
                ('reply_seen_at', models.DateTimeField(blank=True, null=True)),
                ('created_at', models.DateTimeField(auto_now_add=True, db_index=True)),
                ('updated_at', models.DateTimeField(auto_now=True)),
                ('replied_by', models.ForeignKey(blank=True, null=True,
                    on_delete=django.db.models.deletion.SET_NULL,
                    related_name='bug_reports_replied', to=settings.AUTH_USER_MODEL)),
                ('reporter', models.ForeignKey(blank=True, null=True,
                    on_delete=django.db.models.deletion.SET_NULL,
                    related_name='bug_reports', to=settings.AUTH_USER_MODEL)),
            ],
            options={
                'ordering': ['-created_at'],
                'indexes': [
                    models.Index(fields=['status', '-created_at'], name='bug_tracker_status_6530d9_idx'),
                    models.Index(fields=['reporter', '-created_at'], name='bug_tracker_reporte_0624c1_idx'),
                ],
            },
        ),
    ]
```

(Subsequent migrations `0002`/`0003` add the message model, regression FK, screenshot fields, and the Claude-aware status enum — straightforward AlterField/CreateModel additions.)

---

## 2. REST API

The REST surface is small. Five public endpoints (auth-gated) for the reporter
widget, plus one admin endpoint for the dashboard. No public-write endpoints —
both the widget and dashboard require a logged-in non-CLIENT user.

```python
# backend/apps/bug_tracker/urls.py
from django.urls import path
from .views import (
    all_bugs_dashboard, attach_screenshot, mark_reply_seen,
    my_reports, reply, report_bug, thread,
)

urlpatterns = [
    path("report/", report_bug, name="bug-tracker-report"),
    path("my/", my_reports, name="bug-tracker-my-reports"),
    path("all/", all_bugs_dashboard, name="bug-tracker-all"),
    path("<int:pk>/thread/", thread, name="bug-tracker-thread"),
    path("<int:pk>/reply/", reply, name="bug-tracker-reply"),
    path("<int:pk>/screenshot/", attach_screenshot, name="bug-tracker-screenshot"),
    # Legacy V1 endpoint (kept for any cached SPAs):
    path("<int:pk>/seen/", mark_reply_seen, name="bug-tracker-mark-seen"),
]
```

### Views

```python
# backend/apps/bug_tracker/views.py
"""Bug-tracker REST endpoints.

Endpoints (all under /api/bug-tracker/):
  POST /report/                  file a new bug report
  GET  /my/                      caller's bug list + unread Claude-reply count
  GET  /<pk>/thread/             full thread for one of caller's bugs
                                 (auto-marks Claude/reviewer messages as
                                  seen by the user)
  POST /<pk>/reply/              user adds a reply message; status flips
                                 to AWAITING_CLAUDE_REVIEW
  POST /<pk>/screenshot/         attach (or replace) the base64 screenshot
                                 separately from the initial /report/ POST
  POST /<pk>/seen/               (legacy V1 single-reply seen marker)
  GET  /all/                     admin-only dashboard feed
"""
from __future__ import annotations

from django.conf import settings
from django.utils import timezone
from rest_framework import status as drf_status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from .models import BugReport, BugReportMessage
from .serializers import (
    BugReportCreateSerializer, BugReportListSerializer,
    BugReportThreadSerializer, BugReportMessageSerializer,
)


SCREENSHOT_MAX_BYTES = 6 * 1024 * 1024  # 6MB cap on a base64-encoded PNG


def _feature_enabled() -> bool:
    return bool(getattr(settings, "BUG_TRACKER_ENABLED", False))


def _gate(request):
    if not _feature_enabled():
        return Response({"error": "Bug tracker is not enabled in this environment."},
                        status=drf_status.HTTP_403_FORBIDDEN)
    # Staff-only: client accounts never hit the bug-tracker endpoints. The
    # floating widget is also gated client-side via /api/auth/me/, but
    # defend in depth here so a CLIENT can't POST directly either.
    user_role = getattr(request.user, "role", "") or ""
    if user_role == "CLIENT":
        return Response({"error": "Bug tracker is not available for client accounts."},
                        status=drf_status.HTTP_403_FORBIDDEN)
    return None


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def report_bug(request):
    err = _gate(request)
    if err:
        return err
    serializer = BugReportCreateSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    obj = BugReport.objects.create(
        reporter=request.user,
        body=serializer.validated_data["body"].strip()[:8000],
        page_url=serializer.validated_data.get("page_url", "")[:2000],
        env_label=(serializer.validated_data.get("env_label") or "").strip().upper()[:16],
        user_agent=serializer.validated_data.get("user_agent", "")[:512],
    )
    screenshot = serializer.validated_data.get("screenshot_data_url") or ""
    if screenshot and len(screenshot) <= SCREENSHOT_MAX_BYTES and screenshot.startswith("data:image/"):
        obj.screenshot_data_url = screenshot
        obj.save(update_fields=["screenshot_data_url", "updated_at"])
    return Response(
        {"id": obj.id, "created_at": obj.created_at.isoformat(), "status": obj.status},
        status=drf_status.HTTP_201_CREATED,
    )


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def my_reports(request):
    err = _gate(request)
    if err:
        return err
    bugs = (BugReport.objects.filter(reporter=request.user)
            .order_by("-created_at")[:50])
    data = BugReportListSerializer(bugs, many=True).data
    # Sum of unread Claude/reviewer messages across all caller's bugs —
    # drives the master pill counter on the floating widget.
    unread_total = (
        BugReportMessage.objects.filter(
            bug__reporter=request.user,
            seen_by_user_at__isnull=True,
        )
        .exclude(author_role=BugReport.AUTHOR_ROLE_USER)
        .count()
    )
    return Response({"reports": data, "unread_replies": unread_total})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def thread(request, pk):
    err = _gate(request)
    if err:
        return err
    try:
        bug = BugReport.objects.get(pk=pk, reporter=request.user)
    except BugReport.DoesNotExist:
        return Response({"error": "Not found"}, status=drf_status.HTTP_404_NOT_FOUND)

    # Mark any non-USER messages on this bug as seen by the user.
    BugReportMessage.objects.filter(
        bug=bug, seen_by_user_at__isnull=True,
    ).exclude(author_role=BugReport.AUTHOR_ROLE_USER).update(seen_by_user_at=timezone.now())

    return Response(BugReportThreadSerializer(bug).data)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def reply(request, pk):
    err = _gate(request)
    if err:
        return err
    try:
        bug = BugReport.objects.get(pk=pk, reporter=request.user)
    except BugReport.DoesNotExist:
        return Response({"error": "Not found"}, status=drf_status.HTTP_404_NOT_FOUND)

    body = (request.data.get("body") or "").strip()
    if not body:
        return Response({"error": "body is required"}, status=drf_status.HTTP_400_BAD_REQUEST)

    msg = BugReportMessage.objects.create(
        bug=bug,
        author_role=BugReport.AUTHOR_ROLE_USER,
        author=request.user,
        body=body[:8000],
    )
    # Flip status so Claude knows this bug is ready for re-review.
    bug.status = "AWAITING_CLAUDE_REVIEW"
    bug.save(update_fields=["status", "updated_at"])

    return Response(BugReportMessageSerializer(msg).data, status=drf_status.HTTP_201_CREATED)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def attach_screenshot(request, pk):
    err = _gate(request)
    if err:
        return err
    try:
        bug = BugReport.objects.get(pk=pk, reporter=request.user)
    except BugReport.DoesNotExist:
        return Response({"error": "Not found"}, status=drf_status.HTTP_404_NOT_FOUND)

    data_url = (request.data.get("screenshot_data_url") or "")
    if not data_url:
        return Response({"error": "screenshot_data_url is required"}, status=drf_status.HTTP_400_BAD_REQUEST)
    if not data_url.startswith("data:image/"):
        return Response({"error": "must be a data:image/... URL"}, status=drf_status.HTTP_400_BAD_REQUEST)
    if len(data_url) > SCREENSHOT_MAX_BYTES:
        return Response({"error": f"screenshot too large (>{SCREENSHOT_MAX_BYTES} bytes)"},
                        status=drf_status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    bug.screenshot_data_url = data_url
    bug.save(update_fields=["screenshot_data_url", "updated_at"])
    return Response({"ok": True, "bytes": len(data_url)})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def all_bugs_dashboard(request):
    """Admin-only read-only dashboard feed: every BugReport with its full
    thread, screenshot, and metadata. SYSTEM_ADMIN role required."""
    user_role = getattr(request.user, "role", "") or ""
    if user_role != "SYSTEM_ADMIN" and not getattr(request.user, "is_superuser", False):
        return Response({"error": "SYSTEM_ADMIN role required."},
                        status=drf_status.HTTP_403_FORBIDDEN)

    status_filter = (request.query_params.get("status") or "").strip().upper()
    qs = (BugReport.objects
            .select_related("reporter", "replied_by", "regression_of")
            .prefetch_related("messages", "messages__author")
            .order_by("-created_at"))
    if status_filter and status_filter != "ALL":
        if status_filter == "OPEN":
            qs = qs.filter(status__in=list(BugReport.OPEN_STATUSES))
        else:
            qs = qs.filter(status=status_filter)

    out = []
    for b in qs:
        out.append({
            "id": b.id,
            "status": b.status,
            "reporter": b.reporter.email if b.reporter_id else "(anonymous)",
            "reporter_name": (
                f"{b.reporter.first_name} {b.reporter.last_name}".strip()
                if b.reporter_id else ""
            ),
            "env_label": b.env_label,
            "page_url": b.page_url,
            "user_agent": b.user_agent,
            "body": b.body,
            "screenshot_data_url": b.screenshot_data_url,
            "screenshot_note": b.screenshot_note,
            "has_screenshot": bool(b.screenshot_data_url),
            "regression_of_id": b.regression_of_id,
            "created_at": b.created_at.isoformat(),
            "updated_at": b.updated_at.isoformat(),
            "messages": [
                {
                    "id": m.id,
                    "author_role": m.author_role,
                    "author_email": m.author.email if m.author_id else None,
                    "body": m.body,
                    "created_at": m.created_at.isoformat(),
                    "seen_by_user_at": m.seen_by_user_at.isoformat() if m.seen_by_user_at else None,
                    "seen_by_claude_at": m.seen_by_claude_at.isoformat() if m.seen_by_claude_at else None,
                }
                for m in b.messages.all().order_by("created_at")
            ],
        })
    return Response({"count": len(out), "bugs": out})
```

### Serializers

```python
# backend/apps/bug_tracker/serializers.py
from rest_framework import serializers
from .models import BugReport, BugReportMessage


class BugReportCreateSerializer(serializers.ModelSerializer):
    screenshot_data_url = serializers.CharField(
        required=False, allow_blank=True, allow_null=True, trim_whitespace=False,
    )

    class Meta:
        model = BugReport
        fields = ["body", "page_url", "env_label", "user_agent", "screenshot_data_url"]
        extra_kwargs = {
            "body": {"required": True, "allow_blank": False},
            "page_url": {"required": False, "allow_blank": True},
            "env_label": {"required": False, "allow_blank": True},
            "user_agent": {"required": False, "allow_blank": True},
        }


class BugReportMessageSerializer(serializers.ModelSerializer):
    class Meta:
        model = BugReportMessage
        fields = ["id", "author_role", "body", "created_at", "seen_by_user_at"]
        read_only_fields = fields


class BugReportListSerializer(serializers.ModelSerializer):
    body_preview = serializers.SerializerMethodField()
    has_screenshot = serializers.SerializerMethodField()
    unread_count = serializers.IntegerField(source="unread_for_user_count", read_only=True)

    class Meta:
        model = BugReport
        fields = [
            "id", "body_preview", "page_url", "env_label", "status",
            "has_screenshot", "unread_count", "created_at", "updated_at",
        ]
        read_only_fields = fields

    def get_body_preview(self, obj) -> str:
        body = (obj.body or "").replace("\n", " ").strip()
        return body[:140] + ("…" if len(body) > 140 else "")

    def get_has_screenshot(self, obj) -> bool:
        return bool(obj.screenshot_data_url)


class BugReportThreadSerializer(serializers.ModelSerializer):
    has_screenshot = serializers.SerializerMethodField()
    messages = BugReportMessageSerializer(many=True, read_only=True)

    class Meta:
        model = BugReport
        fields = [
            "id", "body", "page_url", "env_label", "status",
            "screenshot_data_url", "has_screenshot",
            "created_at", "updated_at", "messages",
        ]
        read_only_fields = fields

    def get_has_screenshot(self, obj) -> bool:
        return bool(obj.screenshot_data_url)
```

---

## 3. Patient-facing widget (`BugCatcher.jsx`)

A floating ladybug FAB that opens a 3-tab modal:

- **New Report** — Issue / Expected textareas + optional html2canvas screenshot.
- **My Reports** — list of the caller's bugs with status pills + unread counts.
- **Thread** — full back-and-forth with Claude (or human reviewer); reply box; status auto-flips when user replies.

Pings `/api/bug-tracker/my/` every 60 seconds to refresh the unread counter on the FAB.

```jsx
// frontend/src/components/BugCatcher.jsx
import { useState, useEffect, useCallback, useRef } from 'react';
import { useSelector } from 'react-redux';
import { useLocation } from 'react-router-dom';
import api from '../api/client';

const LADYBUG = (
  <svg width="30" height="30" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <line x1="14" y1="28" x2="5" y2="22" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="12" y1="38" x2="3" y2="38" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="15" y1="48" x2="5" y2="53" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="50" y1="28" x2="59" y2="22" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="52" y1="38" x2="61" y2="38" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="49" y1="48" x2="59" y2="53" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <ellipse cx="32" cy="36" rx="22" ry="20" fill="#4fa39a" stroke="#0f3a37" strokeWidth="1.5" />
    <line x1="32" y1="18" x2="32" y2="54" stroke="#000" strokeWidth="2" />
    <circle cx="22" cy="28" r="3" fill="#000" />
    <circle cx="42" cy="28" r="3" fill="#000" />
    <circle cx="20" cy="40" r="3" fill="#000" />
    <circle cx="44" cy="40" r="3" fill="#000" />
    <circle cx="26" cy="48" r="2.5" fill="#000" />
    <circle cx="38" cy="48" r="2.5" fill="#000" />
    <ellipse cx="32" cy="18" rx="10" ry="7" fill="#000" />
    <circle cx="29" cy="17" r="1.4" fill="#fff" />
    <circle cx="35" cy="17" r="1.4" fill="#fff" />
    <line x1="28" y1="12" x2="22" y2="6" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="36" y1="12" x2="42" y2="6" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <circle cx="22" cy="6" r="2" fill="#000" />
    <circle cx="42" cy="6" r="2" fill="#000" />
  </svg>
);

// (styles object trimmed for length — see source for full inline-styles palette)

const STATUS_STYLES = {
  NEW: { bg: '#fef3c7', fg: '#92400e' },
  AWAITING_CLAUDE_REVIEW: { bg: '#dbeafe', fg: '#1e40af' },
  AWAITING_USER_REPLY: { bg: '#fce7f3', fg: '#9f1239' },
  TRIAGED: { bg: '#f3e8ff', fg: '#6b21a8' },
  FIXED: { bg: '#dcfce7', fg: '#166534' },
  REGRESSION: { bg: '#fee2e2', fg: '#991b1b' },
  WONTFIX: { bg: '#e5e7eb', fg: '#374151' },
};


export default function BugCatcher() {
  const { isAuthenticated, user } = useSelector(state => state.auth);
  const location = useLocation();
  const enabled = isAuthenticated && user?.bugTrackerEnabled === true;
  const envLabel = (user?.envLabel || '').toUpperCase();

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('new');                // 'new' | 'list' | 'thread'
  const [threadBug, setThreadBug] = useState(null);

  // New-report form state
  const [issueDescription, setIssueDescription] = useState('');
  const [expectedBehavior, setExpectedBehavior] = useState('');
  const [screenshotDataUrl, setScreenshotDataUrl] = useState('');
  const [capturingShot, setCapturingShot] = useState(false);

  // Reports list state
  const [reports, setReports] = useState([]);
  const [unreadTotal, setUnreadTotal] = useState(0);

  // Thread state
  const [threadData, setThreadData] = useState(null);
  const [replyBody, setReplyBody] = useState('');

  // Shared UI state
  const [submitting, setSubmitting] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const overlayRef = useRef(null);

  // Periodically refresh unread count when widget is closed.
  const refreshUnread = useCallback(async () => {
    if (!enabled) return;
    try {
      const r = await api.get('/api/bug-tracker/my/');
      setReports(r.data?.reports || []);
      setUnreadTotal(r.data?.unread_replies || 0);
    } catch (_) { /* silent */ }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    refreshUnread();
    const t = setInterval(refreshUnread, 60_000);
    return () => clearInterval(t);
  }, [enabled, refreshUnread]);

  // When opening, refresh the list and pick the most useful default tab.
  useEffect(() => {
    if (open) {
      refreshUnread().then(() => {});
      setError('');
      setSuccess('');
      // If there are unread Claude replies, jump to the list so they're seen first.
      setTab(unreadTotal > 0 ? 'list' : (tab === 'thread' ? 'thread' : 'new'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!enabled) return null;

  // ──────────── Screenshot capture ────────────
  const takeScreenshot = async () => {
    setError('');
    setCapturingShot(true);
    const wasOpen = open;
    try {
      setOpen(false);
      await new Promise(r => setTimeout(r, 120));
      const html2canvas = (await import('html2canvas')).default;
      const canvas = await html2canvas(document.body, {
        scale: 0.5,
        logging: false,
        useCORS: true,
        backgroundColor: '#ffffff',
        ignoreElements: (el) => el?.dataset?.bugCatcher === 'overlay',
      });
      const dataUrl = canvas.toDataURL('image/png', 0.7);
      setScreenshotDataUrl(dataUrl);
    } catch (e) {
      setError('Screenshot capture failed: ' + (e?.message || 'unknown'));
    } finally {
      setCapturingShot(false);
      setOpen(wasOpen);
    }
  };

  // ──────────── Submit new report ────────────
  const submitNew = async () => {
    setError(''); setSuccess('');
    const issue = issueDescription.trim();
    const expected = expectedBehavior.trim();
    if (!issue) { setError('Please describe the issue you are reporting.'); return; }
    if (!expected) { setError('Please describe what would happen ideally if it was working properly.'); return; }
    // Combine the two answers into a single structured body. Server-side
    // and Claude-side tooling reads `body` as the canonical report text.
    const combined = `Issue:\n${issue}\n\nExpected behavior:\n${expected}`;
    setSubmitting(true);
    try {
      const created = await api.post('/api/bug-tracker/report/', {
        body: combined,
        page_url: window.location.href,
        env_label: envLabel,
        user_agent: navigator.userAgent || '',
      });
      const newId = created.data?.id;
      if (newId && screenshotDataUrl) {
        try {
          await api.post(`/api/bug-tracker/${newId}/screenshot/`, {
            screenshot_data_url: screenshotDataUrl,
          });
        } catch (e) { /* non-fatal — report is filed even if screenshot fails */ }
      }
      setSuccess('Report filed. Thanks — Claude will look at it on the next session check.');
      setIssueDescription(''); setExpectedBehavior(''); setScreenshotDataUrl('');
      refreshUnread();
    } catch (err) {
      const msg = err?.response?.data?.error || err?.response?.data?.detail
        || 'Could not submit. Try again in a moment.';
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const openThread = async (bugId) => {
    setLoadingThread(true); setError('');
    setTab('thread');
    try {
      const r = await api.get(`/api/bug-tracker/${bugId}/thread/`);
      setThreadData(r.data);
      setThreadBug(bugId);
      refreshUnread();
    } catch (e) {
      setError('Failed to load thread.');
    } finally {
      setLoadingThread(false);
    }
  };

  const submitReply = async () => {
    setError('');
    const trimmed = replyBody.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      await api.post(`/api/bug-tracker/${threadBug}/reply/`, { body: trimmed });
      setReplyBody('');
      const r = await api.get(`/api/bug-tracker/${threadBug}/thread/`);
      setThreadData(r.data);
      refreshUnread();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not send reply.');
    } finally {
      setSubmitting(false);
    }
  };

  // (Render JSX trimmed for length — see source for the full 3-tab modal layout:
  //   - New Report:   <textarea> Issue + <textarea> Expected + screenshot capture
  //   - My Reports:   list of cards with StatusPill + unread badge
  //   - Thread:       per-message bubbles (msgClaude / msgUser styled) + reply box
  // The FAB shows the ladybug + an unread count badge + an env label badge when not PROD.)
  return (/* ... see full source for layout ... */);
}
```

Key UX moves:

- **Two-textarea bug-report form** — "Issue" + "Expected behavior" — keeps reports structured. The two strings get concatenated server-side into a single `body` (`"Issue:\n...\n\nExpected behavior:\n..."`), which is what Claude sees verbatim.
- **html2canvas screenshot** — dynamic import keeps the bundle thin until the user clicks "Take Screenshot." The widget itself is hidden during capture (`ignoreElements` matches `data-bug-catcher="overlay"`). PNG → base64 → `data:` URL.
- **Tab auto-selection** — opening the widget when there are unread Claude messages jumps straight to the list tab so the user sees the reply first.
- **Server-side seen-marking** — opening the thread tab GETs `/thread/`, which auto-marks Claude/Reviewer messages as `seen_by_user_at=now()` on the server. The unread counter recomputes on the next refresh.

---

## 4. Admin dashboard (`BugDashboard.jsx`)

Read-only, SYSTEM_ADMIN-gated dashboard. Live metric tiles up top
(Reported / Complete / Remaining / Awaiting User / Won't fix), filter by
status + search by any field, expand to see full thread + screenshot.

```jsx
// frontend/src/pages/admin/BugDashboard.jsx
import { useState, useEffect, useMemo } from 'react';
import { useSelector } from 'react-redux';
import { Navigate } from 'react-router-dom';
import Layout from '../../components/Layout';
import api from '../../api/client';

const STATUS_COLORS = {
  NEW:                    { bg: '#fef3c7', fg: '#92400e' },
  AWAITING_CLAUDE_REVIEW: { bg: '#dbeafe', fg: '#1e40af' },
  AWAITING_USER_REPLY:    { bg: '#fce7f3', fg: '#9f1239' },
  TRIAGED:                { bg: '#f3e8ff', fg: '#6b21a8' },
  FIXED:                  { bg: '#dcfce7', fg: '#166534' },
  REGRESSION:             { bg: '#fee2e2', fg: '#991b1b' },
  WONTFIX:                { bg: '#e5e7eb', fg: '#374151' },
};

const ROLE_COLORS = {
  USER:     { bg: '#f9fafb', border: '#e5e7eb', label: 'User' },
  CLAUDE:   { bg: '#eff6ff', border: '#bfdbfe', label: 'Claude' },
  REVIEWER: { bg: '#fef9c3', border: '#fde047', label: 'Reviewer' },
};

function Pill({ status }) {
  const c = STATUS_COLORS[status] || { bg: '#e5e7eb', fg: '#374151' };
  return (
    <span style={{
      display: 'inline-block', padding: '3px 10px', borderRadius: 12,
      background: c.bg, color: c.fg, fontSize: 11, fontWeight: 700,
      textTransform: 'uppercase', letterSpacing: 0.4,
    }}>{(status || '').replace(/_/g, ' ')}</span>
  );
}

function MessageRow({ m }) {
  const role = ROLE_COLORS[m.author_role] || ROLE_COLORS.USER;
  const indent = m.author_role === 'USER' ? 36 : 0;
  return (
    <div style={{
      marginLeft: indent, padding: '10px 14px', borderRadius: 8,
      background: role.bg, border: `1px solid ${role.border}`,
      marginBottom: 8, fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap',
    }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#6b7280', marginBottom: 4 }}>
        {role.label}
        {m.author_email && ` · ${m.author_email}`}
        {' · '}{new Date(m.created_at).toLocaleString()}
        {m.author_role !== 'USER' && m.seen_by_user_at && (
          <span style={{ color: '#16a34a', marginLeft: 6 }}>✓ seen by user</span>
        )}
        {m.author_role === 'USER' && m.seen_by_claude_at && (
          <span style={{ color: '#16a34a', marginLeft: 6 }}>✓ seen by Claude</span>
        )}
      </div>
      {m.body}
    </div>
  );
}

function BugCard({ b, expanded, onToggle }) {
  const claudeMsgs = (b.messages || []).filter(m => m.author_role !== 'USER');
  return (
    <div style={{
      background: '#fff', border: '1px solid #e5e7eb', borderRadius: 10,
      marginBottom: 12, padding: 16,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
                    gap: 12, cursor: 'pointer' }} onClick={onToggle}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
            <Pill status={b.status} />
            <span style={{ fontSize: 13, fontWeight: 700, color: '#111827' }}>#{b.id}</span>
            {b.env_label && (
              <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4,
                             background: '#1f2937', color: '#fff', fontWeight: 700 }}>
                {b.env_label}
              </span>
            )}
            {b.has_screenshot && (
              <span style={{ fontSize: 11, color: '#6b7280' }}>📷 has screenshot</span>
            )}
            {b.regression_of_id && (
              <span style={{ fontSize: 11, color: '#991b1b', fontWeight: 600 }}>
                regression of #{b.regression_of_id}
              </span>
            )}
            <span style={{ fontSize: 11, color: '#6b7280' }}>
              {b.reporter_name || b.reporter} · filed {new Date(b.created_at).toLocaleString()}
            </span>
            {claudeMsgs.length > 0 && (
              <span style={{ fontSize: 11, color: '#3730a3' }}>
                {claudeMsgs.length} Claude {claudeMsgs.length === 1 ? 'reply' : 'replies'}
              </span>
            )}
          </div>
          <div style={{ fontSize: 13, color: '#111827', lineHeight: 1.5,
                        whiteSpace: 'pre-wrap',
                        maxHeight: expanded ? 'none' : 60,
                        overflow: 'hidden', position: 'relative' }}>
            {b.body}
          </div>
        </div>
        <div style={{ fontSize: 11, color: '#6b7280', whiteSpace: 'nowrap' }}>
          {expanded ? '▼' : '▶'}
        </div>
      </div>

      {expanded && (
        <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #e5e7eb' }}>
          {b.page_url && (
            <div style={{ fontSize: 11, color: '#6b7280', fontFamily: 'monospace',
                          marginBottom: 8, wordBreak: 'break-all' }}>
              <strong>URL:</strong> {b.page_url}
            </div>
          )}
          {b.screenshot_data_url && (
            <div style={{ marginBottom: 12 }}>
              <a href={b.screenshot_data_url} target="_blank" rel="noopener">
                <img src={b.screenshot_data_url} alt="screenshot"
                     style={{ maxWidth: '100%', maxHeight: 400,
                              border: '1px solid #e5e7eb', borderRadius: 6 }} />
              </a>
            </div>
          )}
          {b.screenshot_note && !b.screenshot_data_url && (
            <div style={{ marginBottom: 12, padding: '10px 14px',
                          background: '#fafafa', border: '1px dashed #d1d5db',
                          borderRadius: 6, fontSize: 12, color: '#6b7280' }}>
              <strong>Screenshot description (image purged on close):</strong>
              <div style={{ marginTop: 6, color: '#374151', whiteSpace: 'pre-wrap' }}>
                {b.screenshot_note}
              </div>
            </div>
          )}

          {b.messages && b.messages.length > 0 ? (
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#6b7280',
                            textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 8 }}>
                Thread ({b.messages.length})
              </div>
              {b.messages.map(m => <MessageRow key={m.id} m={m} />)}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#9ca3af', fontStyle: 'italic' }}>
              No replies yet.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function BugDashboard() {
  const { user } = useSelector(state => state.auth);
  const isAdmin = user?.role === 'SYSTEM_ADMIN' || user?.isSuperuser;

  const [bugs, setBugs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expanded, setExpanded] = useState(new Set());

  useEffect(() => {
    if (!isAdmin) return;
    setLoading(true);
    // Always fetch ALL so the metric tiles up top reflect the full picture
    // regardless of the in-page status filter.
    api.get('/api/bug-tracker/all/', { params: { status: 'ALL' } })
      .then(r => { setBugs(r.data?.bugs || []); setError(''); })
      .catch(e => setError(e?.response?.data?.error || 'Failed to load bugs.'))
      .finally(() => setLoading(false));
  }, [isAdmin]);

  const OPEN_STATUSES = ['NEW', 'AWAITING_CLAUDE_REVIEW', 'AWAITING_USER_REPLY', 'TRIAGED', 'REGRESSION'];
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let out = bugs;
    if (statusFilter === 'OPEN') out = out.filter(b => OPEN_STATUSES.includes(b.status));
    else if (statusFilter !== 'ALL') out = out.filter(b => b.status === statusFilter);
    if (!q) return out;
    return out.filter(b => {
      const hay = [
        b.id, b.body, b.reporter, b.reporter_name, b.page_url,
        b.env_label, b.status, b.screenshot_note,
        ...(b.messages || []).map(m => m.body),
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }, [bugs, searchQuery, statusFilter]);

  // Live metrics derived from the full bug set.
  const metrics = useMemo(() => {
    const reported = bugs.length;
    const complete = bugs.filter(b => b.status === 'FIXED').length;
    const wontfix = bugs.filter(b => b.status === 'WONTFIX').length;
    const remaining = bugs.filter(b => OPEN_STATUSES.includes(b.status)).length;
    const awaitingUser = bugs.filter(b => b.status === 'AWAITING_USER_REPLY').length;
    return { reported, complete, wontfix, remaining, awaitingUser };
  }, [bugs]);

  if (!isAdmin) return <Navigate to="/" replace />;

  return (
    <Layout>
      <div style={{ padding: '20px 24px', maxWidth: 1100 }}>
        {/* Live metric tiles */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12, marginBottom: 16 }}>
          <MetricTile label="Reported" value={metrics.reported} tone="neutral" />
          <MetricTile label="Complete" value={metrics.complete} tone="green" />
          <MetricTile label="Remaining" value={metrics.remaining}
                      tone={metrics.remaining > 0 ? "amber" : "muted"} />
          <MetricTile label="Awaiting user reply" value={metrics.awaitingUser}
                      tone={metrics.awaitingUser > 0 ? "pink" : "muted"} />
          <MetricTile label="Won't fix" value={metrics.wontfix} tone="muted" />
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between',
                      alignItems: 'flex-end', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 400 }}>Bug Tracker Dashboard</h1>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: '#6b7280' }}>
              All bug reports across the platform, read-only. {filtered.length} of {bugs.length} shown.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input type="search" placeholder="Search bug body, replies, reporter, URL…"
                   value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
                   style={{ padding: '7px 12px', fontSize: 13, border: '1px solid #d1d5db',
                            borderRadius: 6, minWidth: 280, outline: 'none' }} />
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
                    style={{ padding: '7px 10px', fontSize: 13, border: '1px solid #d1d5db',
                             borderRadius: 6 }}>
              <option value="ALL">All statuses</option>
              <option value="OPEN">Open (any unresolved)</option>
              <option value="NEW">New</option>
              <option value="AWAITING_CLAUDE_REVIEW">Awaiting Claude review</option>
              <option value="AWAITING_USER_REPLY">Awaiting user reply</option>
              <option value="TRIAGED">Triaged</option>
              <option value="FIXED">Fixed</option>
              <option value="REGRESSION">Regression</option>
              <option value="WONTFIX">Won't fix</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>Loading bugs…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
            No bugs match.
          </div>
        ) : (
          filtered.map(b => (
            <BugCard key={b.id} b={b}
                     expanded={expanded.has(b.id)}
                     onToggle={() => {
                       const next = new Set(expanded);
                       if (next.has(b.id)) next.delete(b.id); else next.add(b.id);
                       setExpanded(next);
                     }} />
          ))
        )}
      </div>
    </Layout>
  );
}

function MetricTile({ label, value, tone }) {
  const palette = {
    neutral: { bg: '#fff',    border: '#e5e7eb', fg: '#111827' },
    green:   { bg: '#dcfce7', border: '#86efac', fg: '#166534' },
    amber:   { bg: '#fef3c7', border: '#fcd34d', fg: '#92400e' },
    muted:   { bg: '#f3f4f6', border: '#d1d5db', fg: '#6b7280' },
    pink:    { bg: '#fce7f3', border: '#f9a8d4', fg: '#9f1239' },
  }[tone] || { bg: '#fff', border: '#e5e7eb', fg: '#111827' };
  return (
    <div style={{ padding: '14px 16px', background: palette.bg,
                  border: `1px solid ${palette.border}`, borderRadius: 10 }}>
      <div style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase',
                    letterSpacing: '.06em', color: palette.fg, opacity: 0.75, marginBottom: 6 }}>
        {label}
      </div>
      <div style={{ fontSize: 26, fontWeight: 700, color: palette.fg, lineHeight: 1 }}>
        {value}
      </div>
    </div>
  );
}
```

---

## 5. Management commands — Claude's CLI surface

The autonomous loop drives MyApp exclusively through three Django management
commands. **These are the only mutation surface Claude touches** — by keeping
all state changes behind these CLIs, the autonomy boundary stays
inspectable and the audit trail is uniform.

### 5.1 `app_open_bugs` — what Claude sees on session start

Emits a single JSON object on stdout listing every bug needing Claude's
attention, plus optionally the recently-FIXED list (for regression detection).
Stderr carries human-readable status.

```python
# backend/apps/bug_tracker/management/commands/app_open_bugs.py
"""app_open_bugs — emit JSON for Claude Code's bug-log session check.

Lists every bug currently needing Claude's attention:
  - status in NEW or AWAITING_CLAUDE_REVIEW
  - has at least one unseen USER reply (covers AWAITING_USER_REPLY -> user
    replied case so Claude sees the reply on the very next pull)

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
        parser.add_argument("--reporter", type=str, default="")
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

        sys.stdout.write(json.dumps(out, indent=2, default=str) + "\n")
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
```

### 5.2 `bug_post_message` — Claude asks the user for clarification

Posts a CLAUDE-author message on a bug's thread and (by default) flips
status to AWAITING_USER_REPLY. Also marks any prior USER messages as seen
by Claude, so the same bug doesn't re-surface in the next `app_open_bugs`
pull just because the user already replied.

```python
# backend/apps/bug_tracker/management/commands/bug_post_message.py
"""bug_post_message — Claude posts a message on a BugReport thread.

This is how Claude asks the user for clarification on a bug. The message
appears in the user's bug-catcher widget as an unread pill counter.
Status flips to AWAITING_USER_REPLY.

Usage:
    python manage.py bug_post_message --bug 42 \\
        --body "Can you tell me which page you were on when..."
    python manage.py bug_post_message --bug 42 --body-file /tmp/msg.txt
    python manage.py bug_post_message --bug 42 --body "..." --no-status-change
"""
import sys

from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from apps.bug_tracker.models import BugReport, BugReportMessage


class Command(BaseCommand):
    help = "Post a CLAUDE-author message on a BugReport thread."

    def add_arguments(self, parser):
        parser.add_argument("--bug", type=int, required=True, help="BugReport.id")
        parser.add_argument("--body", type=str, default="",
                            help="Message body (or use --body-file)")
        parser.add_argument("--body-file", type=str, default="",
                            help="Read message body from this file")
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
            bug=bug, author_role="CLAUDE", author=None, body=body[:8000],
        )

        if not opts["no_status_change"]:
            bug.status = "AWAITING_USER_REPLY"
            bug.save(update_fields=["status", "updated_at"])

        sys.stdout.write(self.style.SUCCESS(
            f"Posted CLAUDE message #{msg.id} on BugReport #{bug.id}. Status: {bug.status}\n"
        ))
```

### 5.3 `bug_set_status` — Claude closes / escalates / regression-tags a bug

Single command for every status transition. Handles the screenshot-purge
contract: closing FIXED/WONTFIX with a screenshot attached requires
`--screenshot-note` (the note is stored, the raw image is purged). Also
appends an optional `--note` as a CLAUDE message on the thread.

```python
# backend/apps/bug_tracker/management/commands/bug_set_status.py
"""bug_set_status — Claude updates a BugReport's status.

Common usage:
    # Marking fixed — --note + --screenshot-note (the latter required iff
    # the bug carries a screenshot; the image is purged to reclaim disk):
    python manage.py bug_set_status --bug 42 --status FIXED \\
        --note "Fixed in commit a3382a3. Please hard-refresh and re-test. \\
                File a new bug via the ladybug widget if anything is still off." \\
        --screenshot-note "Showed /schedule with the New Appointment modal..."

    # Marking a regression of a prior FIXED bug:
    python manage.py bug_set_status --bug 99 --status REGRESSION \\
        --regression-of 42 \\
        --note "Same symptom as #42. Trying a different fix path: ..."

    # Won't fix:
    python manage.py bug_set_status --bug 17 --status WONTFIX \\
        --note "Working as designed — see CLAUDE.md X policy."

Allowed status values: NEW, AWAITING_CLAUDE_REVIEW, AWAITING_USER_REPLY,
TRIAGED, FIXED, REGRESSION, WONTFIX.

Screenshot-purge rule: when --status FIXED or WONTFIX and the row's
screenshot_data_url is non-empty, --screenshot-note is REQUIRED — the note
is stored in BugReport.screenshot_note (text field) and the raw base64
PNG is cleared so the DB stays lean.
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
        parser.add_argument("--screenshot-note", type=str, default="",
                            help="Textual description of what the bug's screenshot showed. "
                                 "REQUIRED when closing FIXED/WONTFIX if a screenshot is attached.")
        parser.add_argument("--keep-screenshot", action="store_true",
                            help="Escape hatch: don't purge the screenshot on FIXED/WONTFIX.")

    def handle(self, *args, **opts):
        new_status = (opts["status"] or "").strip().upper()
        if new_status not in ALLOWED_STATUSES:
            raise CommandError(f"Unknown status {new_status!r}. Allowed: {sorted(ALLOWED_STATUSES)}")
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
                    f"Bug #{bug.id} has a screenshot attached. Pass --screenshot-note "
                    f"'<short description of what the image showed>' so we can purge the "
                    f"base64 PNG and keep a textual record. Or --keep-screenshot to leave "
                    f"the image in place."
                )
            purge_screenshot = True

        update_fields = ["status", "updated_at"]
        if bug.regression_of_id:
            update_fields.append("regression_of")
        if screenshot_note:
            bug.screenshot_note = (
                (bug.screenshot_note + "\n\n" + screenshot_note).strip()
                if bug.screenshot_note else screenshot_note
            )
            update_fields.append("screenshot_note")
        if purge_screenshot:
            bug.screenshot_data_url = ""
            update_fields.append("screenshot_data_url")
        bug.status = new_status
        bug.save(update_fields=update_fields)

        note = (opts["note"] or "").strip()
        if note:
            BugReportMessage.objects.create(
                bug=bug, author_role="CLAUDE", author=None, body=note[:8000],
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
```

---

## 6. Autonomous triage infrastructure

Three pieces:

1. A user crontab line that ticks every 2 minutes.
2. `bug-triage-tick.sh` — the gate. Decides whether to fire a full
   Claude run based on elapsed time and the burst of new bugs.
3. `bug-triage-run.sh` — the launcher. Runs `claude -p <prompt>`
   headlessly with `bypassPermissions` and a 30-minute timeout.

The whole system lives outside the Django app so the bug-tracker DB
schema and the triage cadence can evolve independently.

### 6.1 The cron entry

```cron
# crontab -u claudeadmin
*/2 * * * * /usr/local/bin/bug-triage-tick.sh
```

State + logs live at `/var/lib/bug-triage/`:

```
/var/lib/bug-triage/
├── state.json              ← last_full_run_ts, interval_seconds, burst_threshold
├── triage.lock             ← flock file so overlapping ticks silently exit
├── triage-prompt.md        ← the prompt Claude reads each session
└── logs/
    ├── tick.log
    └── run-<unix_ts>.log    ← one per full Claude run
```

`state.json` looks like:

```json
{
  "interval_seconds": 1200,
  "burst_threshold": 5,
  "last_full_run_ts": 1779276712,
  "last_full_run_iso": "2026-05-20T11:11:52Z",
  "last_full_run_outcome": "ok",
  "last_fire_reason": "interval elapsed (1244s >= 1200s)"
}
```

### 6.2 `bug-triage-tick.sh` — the gate

```bash
#!/bin/bash
# bug-triage-tick.sh — runs every 2 min via cron. Decides whether to
# fire a full Claude triage run based on (a) elapsed time since last run
# and (b) burst of newly-filed bugs since last run. Acquires flock so
# overlapping ticks (or a long-running prior triage) cause silent exit.
#
# Triage scope: both PROD and TEST env bug logs. Counts/totals are summed.
set -euo pipefail

STATE_DIR=/var/lib/bug-triage
STATE_FILE=$STATE_DIR/state.json
LOCK_FILE=$STATE_DIR/triage.lock
LOG_FILE=$STATE_DIR/logs/tick.log
RUN_SCRIPT=/usr/local/bin/bug-triage-run.sh

PROD_SVC_USER=myapp-prod-svc
PROD_CONTAINER=myapp-prod-backend
TEST_SVC_USER=myapp-test-svc
TEST_CONTAINER=myapp-test-backend

log() {
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >>"$LOG_FILE"
}

exec 200>"$LOCK_FILE"
if ! flock -n 200; then
    log "tick skipped — lock held"
    exit 0
fi

if [[ ! -s "$STATE_FILE" ]]; then
    log "state file missing or empty — aborting"
    exit 1
fi
LAST_RUN_TS=$(jq -r '.last_full_run_ts // 0' "$STATE_FILE")
INTERVAL=$(jq -r '.interval_seconds // 300' "$STATE_FILE")
THRESHOLD=$(jq -r '.burst_threshold // 5' "$STATE_FILE")

NOW=$(date +%s)
ELAPSED=$((NOW - LAST_RUN_TS))

# Pull bug logs from both envs. Each env runs against its own DB so totals add.
pull_env() {
    local svc_user=$1
    local container=$2
    sudo -n -i -u "$svc_user" podman exec -i "$container" \
        python manage.py app_open_bugs 2>>"$LOG_FILE" \
        || echo '{"attention": []}'
}
PROD_JSON=$(pull_env "$PROD_SVC_USER" "$PROD_CONTAINER")
TEST_JSON=$(pull_env "$TEST_SVC_USER" "$TEST_CONTAINER")

count_new_since() {
    echo "$1" | jq --argjson cutoff "$LAST_RUN_TS" '
        [.attention[] | select(.status == "NEW") |
         select((.created_at | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) > $cutoff)] | length
    ' 2>>"$LOG_FILE" || echo 0
}
PROD_NEW=$(count_new_since "$PROD_JSON")
TEST_NEW=$(count_new_since "$TEST_JSON")
NEW_SINCE=$((PROD_NEW + TEST_NEW))

PROD_OPEN=$(echo "$PROD_JSON" | jq '.attention | length')
TEST_OPEN=$(echo "$TEST_JSON" | jq '.attention | length')
TOTAL_OPEN=$((PROD_OPEN + TEST_OPEN))

SHOULD_FIRE=0
REASON=""
if (( ELAPSED >= INTERVAL )); then
    SHOULD_FIRE=1
    REASON="interval elapsed (${ELAPSED}s >= ${INTERVAL}s)"
fi
if (( NEW_SINCE >= THRESHOLD )); then
    SHOULD_FIRE=1
    REASON="burst (${NEW_SINCE} new bugs >= ${THRESHOLD})"
fi

# Skip when nothing to do — saves Claude tokens on quiet days.
if (( TOTAL_OPEN == 0 )) && (( LAST_RUN_TS > 0 )); then
    SHOULD_FIRE=0
    REASON="quiet (0 open bugs prod+test)"
fi

log "tick: elapsed=${ELAPSED}s new_since=${NEW_SINCE}(prod=${PROD_NEW},test=${TEST_NEW}) open=${TOTAL_OPEN}(prod=${PROD_OPEN},test=${TEST_OPEN}) fire=${SHOULD_FIRE} reason='${REASON}'"

if (( SHOULD_FIRE == 1 )); then
    log "tick: firing run script (reason: ${REASON})"
    tmpf=$(mktemp)
    jq --arg ts "$NOW" --arg iso "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg reason "$REASON" \
        '.last_full_run_ts = ($ts | tonumber) | .last_full_run_iso = $iso | .last_full_run_outcome = "in_progress" | .last_fire_reason = $reason' \
        "$STATE_FILE" > "$tmpf" && mv "$tmpf" "$STATE_FILE"
    if "$RUN_SCRIPT" >>"$STATE_DIR/logs/run-${NOW}.log" 2>&1; then
        OUTCOME="ok"
    else
        OUTCOME="failed"
    fi
    tmpf=$(mktemp)
    jq --arg outcome "$OUTCOME" '.last_full_run_outcome = $outcome' "$STATE_FILE" > "$tmpf" && mv "$tmpf" "$STATE_FILE"
    log "tick: run completed outcome=${OUTCOME}"
fi
```

Three fire conditions:

1. **Interval** — 20 minutes since last run.
2. **Burst** — 5+ new bugs filed since last run.
3. **Quiet override** — if zero open bugs across all envs, skip even
   if interval elapsed. Saves token spend on quiet days.

### 6.3 `bug-triage-run.sh` — the launcher

```bash
#!/bin/bash
# bug-triage-run.sh — invoked by bug-triage-tick.sh when a full
# triage run is warranted. Spawns a headless `claude -p` session that
# reads the prompt at /var/lib/bug-triage/triage-prompt.md and acts
# on the prod bug log.
#
# Runs as the cron user (claudeadmin). Inherits the global CLAUDE.md and
# memory dir. Uses --permission-mode bypassPermissions because there is
# no human to approve tool calls; the prompt itself defines the autonomy
# boundary (see hard constraints in triage-prompt.md).
set -euo pipefail

# Cron strips PATH and HOME — restore both so claude finds its config.
export HOME=/home/claudeadmin
export PATH=/home/claudeadmin/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

PROMPT_FILE=/var/lib/bug-triage/triage-prompt.md
CLAUDE=/home/claudeadmin/.local/bin/claude

if [[ ! -x "$CLAUDE" ]]; then
    echo "claude CLI not found at $CLAUDE — aborting" >&2
    exit 1
fi
if [[ ! -s "$PROMPT_FILE" ]]; then
    echo "triage prompt file missing or empty: $PROMPT_FILE" >&2
    exit 1
fi

PROMPT=$(cat "$PROMPT_FILE")

# claude reads CWD as the workspace; pin to claudeadmin's home so the
# global CLAUDE.md + memory dir resolve identically to an interactive run.
cd /home/claudeadmin

# 30-minute upper bound. If a single run exceeds this, kill it — the next
# cron tick will fire a fresh session. The bug log is durable; no state lost.
set +e
timeout 1800 "$CLAUDE" \
    -p "$PROMPT" \
    --permission-mode bypassPermissions \
    --model claude-opus-4-7
EXIT=$?
set -e

echo "claude exit code: $EXIT"
exit $EXIT
```

### 6.4 The triage prompt (full text)

This is the contract that defines Claude's autonomy. Every cron-fired
session reads this and applies it to whatever bugs are currently open.

````markdown
# MyApp bug-triage bot — operating brief

You are running headlessly under cron as `claudeadmin`. **There is no human at the keyboard.** No clarifying questions to the user — you must decide and act. Your scope is the in-app bug log (MyApp bug-catcher). Out-of-scope work gets escalated, not attempted.

## What to do, in order

### 1. Ground yourself

```
app-journal startup-brief
SESSION_ID=$(app-journal session-start --title "bug-triage-bot cron run")
```

Read the brief. You inherit the global `~/.claude/CLAUDE.md` rules and the memory dir — re-read the bug-tracker section of `CLAUDE.md` and the relevant memories. They define the closing-message template, the screenshot-note requirement, the Knowledge Hub sync rule, and the dev→test→prod deploy mechanics.

### 2. Pull the bug log — BOTH prod and test

Bugs are filed against whichever env the reporter was in. You must triage both. Each env has its own DB:

```
# PROD
sudo -i -u myapp-prod-svc podman exec myapp-prod-backend python manage.py app_open_bugs
sudo -i -u myapp-prod-svc podman exec myapp-prod-backend python manage.py app_open_bugs --include-fixed
# TEST
sudo -i -u myapp-test-svc podman exec myapp-test-backend python manage.py app_open_bugs
sudo -i -u myapp-test-svc podman exec myapp-test-backend python manage.py app_open_bugs --include-fixed
```

The `--include-fixed` calls give you the recent FIXED list per env for regression detection. If both `.attention` lists are empty, skip to step 6.

### 3. For each bug needing attention, decide one of these actions

**A. REGRESSION** — body matches a recently-FIXED bug from the same reporter. Run `bug_set_status --status REGRESSION --regression-of <prior-id>` and act on it as a fresh bug with **a different code path than the prior fix**.

**B. CLARIFICATION NEEDED** — bug body is ambiguous. Post a single specific question via `bug_post_message`; this flips status to AWAITING_USER_REPLY automatically.

**C. MINOR FIX** — small, well-scoped, you can ship it now. Criteria for "minor":
- Touches 1–3 files
- < ~150 LoC of real change
- No new Django models or migrations
- No changes to auth, permissions, or session/middleware code
- No new third-party integrations
- No deploy-infra changes (compose, systemd, Caddy, scripts/)
- Cause is clear from the bug body + a quick code grep

Process:
1. Confirm the maintainer isn't mid-edit: `sudo git -C /srv/myapp-dev/app status --porcelain`. If dirty (and not from a prior bot run), DEFER — mark TRIAGED with a note.
2. Implement the fix.
3. If the change adds/removes/modifies user-facing behavior, update `backend/apps/knowledge_hub/content.py` in the SAME commit.
4. **Commit author MUST be `bug-crusher`** so bot commits are visibly distinct:
   ```
   git -c user.name="bug-crusher" -c user.email="bug-crusher@myapp.local" \
       commit -F /tmp/<msg-file>
   ```
5. Deploy ALL THREE envs (dev → test → prod).
6. Close the bug in its **home env**:
   ```
   bug_set_status --bug <id> --status FIXED \
       --note "Fixed in commit <sha>. Please hard-refresh and re-test. File a new bug via the ladybug widget if anything is still off." \
       --screenshot-note "<one-sentence description of what the original screenshot showed>"
   ```
7. Log to app-journal.

**D. WONTFIX** — working as designed, or unreproducible. Close with a reason.

**E. SUBSTANTIAL — escalate** — anything bigger than the MINOR criteria, OR you're unsure. Examples:
- New top-level feature build
- New model + migration on a critical table
- Auth/permissions/session middleware change
- New external integration
- Anything you'd estimate >150 LoC across more than 3 files

Process:
1. File a detailed plan in app-journal as an open-item tagged `bug-fix-pending-approval`.
2. Post a CLAUDE message on the thread: "This bug requires a substantial change. Proposed plan filed as app-journal open-item #<N>. Awaiting the maintainer's review."
3. Hold the bug in TRIAGED.
4. Send the Mailgun alert (PHI-safe metadata only, see snippet below).

### 4. Knowledge Hub explainers

If you ship a fix that changes user-facing behavior, update `backend/apps/knowledge_hub/content.py` in the same commit. Mandatory.

### 5. Git safety

- `pull --rebase` before any commit. Abort on conflict.
- `status --porcelain` — if dirty and changes aren't yours, defer.
- Never `--force` push. Never `--no-verify`. Never amend a commit that's pushed.

### 6. Wrap up

```
app-journal wrapup --session $SESSION_ID \
    --summary "<3-5 sentences: which bugs you triaged, what you fixed/escalated/clarified>" \
    --title "Bug-triage cron run — <X fixed, Y escalated, Z clarified>"
```

## Hard constraints

- **You may not modify** `backend/apps/bug_tracker/`, `~/.claude/` config, `/usr/local/bin/bug-triage-*`, or `/var/lib/bug-triage/`.
- **You may not escalate** by SMS, Slack, page, or call. Mailgun + app-journal + bug-thread message is the only escalation path.
- **You may not fix the same bug twice** in one run.
- **You may not run destructive ops** (`git reset --hard`, `--force`, `rm -rf` on trees).

If you run into anything that doesn't fit the rules above, choose escalation (path E) and exit cleanly.
````

---

## 7. Email escalation snippet

When Claude hits a SUBSTANTIAL bug it can't ship autonomously, it sends a
PHI-safe metadata email so the human knows there's something to review.
The plan itself lives in `app-journal`, not in the email — keeps PHI out of
non-BAA channels.

```bash
sudo -i -u myapp-test-svc podman exec -i myapp-test-backend python <<'PYEOF'
from apps.messaging.dispatch import _dispatch_email
_dispatch_email(
    to_email="maintainer@example.com",
    subject="[MyApp <ENV>] Bug #<id> — approval needed (substantial fix)",
    body=(
        "The bug-triage bot proposes a substantial change for <ENV> bug #<id>.\n"
        "PHI-safe metadata only — the plan lives in app-journal, not in this email.\n\n"
        "To review:\n"
        "  ssh claudeadmin@<host>\n"
        "  app-journal open-items --tag bug-fix-pending-approval\n\n"
        "Reply by starting an interactive Claude session and approving or revising "
        "the plan; the bot will pick it up on the next cron tick once tags change."
    ),
    client_id=None,
    created_by_id=None,
)
PYEOF
```

The email always sends from the TEST env's container because the prod
Mailgun creds are gated on a separate BAA. PHI never leaves the BAA
boundary because the email body has none — only the bug-id and a
pointer to where the plan lives.

---

## 8. Reproducing this in your own project

The pieces decouple cleanly. To put a version of this in your stack:

### Backend (Django)

1. **Drop in `apps/bug_tracker/`** — models + views + serializers + 3 management commands, ~430 lines total.
2. **Add the URL include**: `path("api/bug-tracker/", include("apps.bug_tracker.urls"))`.
3. **Add `BUG_TRACKER_ENABLED = True`** to settings.
4. **Run migrations**.

### Frontend (React)

1. **Drop in `BugCatcher.jsx`** — render it once at the top of your app shell (next to `<Router>`). It's self-contained and gates on `user.bugTrackerEnabled`.
2. **Drop in `BugDashboard.jsx`** and add a route gated to your admin role.
3. **`npm install html2canvas`** — used only for screenshot capture, dynamically imported.

### Autonomous loop

1. **Install Claude Code CLI** (`npm install -g @anthropic-ai/claude-code` or the install script). The cron user needs an authenticated `~/.claude/` config.
2. **Drop the two scripts** into `/usr/local/bin/` and make them executable.
3. **Create `/var/lib/bug-triage/`** with the state.json seed + put `triage-prompt.md` next to it. Rewrite the prompt for your service's specifics: the deploy path, the "minor fix" criteria, the in-tree CLAUDE.md, the escalation address.
4. **Add the cron entry**:
   ```cron
   */2 * * * * /usr/local/bin/bug-triage-tick.sh
   ```
5. **Adjust the autonomy boundary** — the MINOR FIX criteria in the prompt are tuned for our risk tolerance. If you want a tighter or looser ceiling, edit the prompt; nothing else needs to change.

### What you'll likely want to swap out

- **Per-env containerization**: this project routes through `sudo -i -u myapp-<env>-svc podman exec ...`. If you run a single backend, drop the env routing — just `python manage.py app_open_bugs` against your DB.
- **`app-journal`**: a project-specific journaling CLI. You can replace it with any audit log; it just records what Claude did so a human can read it back later.
- **Mailgun**: any transactional email API works. The PHI-safe metadata-only pattern is the important bit.
- **The `bug-crusher` author identity**: marks bot commits so they're distinguishable from human commits in `git log`. Use whatever pseudonym you want; the point is *don't author them as a real human* so reviewers can spot bot-authored changes at a glance.

### Where the design earned its keep in production

A few things this project learned the hard way that are baked into the design above:

- **The two-textarea bug-report form**. A single freeform "what happened" textarea produces vague reports Claude can't act on. Forcing "Issue:" and "Expected behavior:" turns ambiguous reports into ones Claude can decide on without a clarification round-trip ~60% of the time.
- **Screenshot purge-on-close**. base64 PNGs in the DB add up fast. Requiring Claude to author a textual description before closing keeps the visual context searchable (for regression detection) without the disk cost.
- **AWAITING_USER_REPLY ↔ AWAITING_CLAUDE_REVIEW state flip**. Without this, a user reply on a parked bug never re-surfaces to Claude. The `seen_by_claude_at` per-message stamp also matters — without it, the bug re-fires every triage tick even after Claude responded.
- **The interval-OR-burst fire condition**. Pure interval polling burns tokens; pure burst polling misses slow-trickle bugs. Both gives you fast-response to a flood and a baseline freshness.
- **The `bug-crusher` commit author**. Until this was enforced, distinguishing autonomous commits from interactive ones in `git log` was guesswork. Now it's a glance.
- **"You may not modify the bug-tracker app itself"** in the prompt. Without this rule, an autonomous run with a bug filed against the bug-tracker UI could enter an infinite feedback loop.

---

Built for a HIPAA-tier production app. Architecture and prompt by the maintainer with Claude Opus 4.7 (1M context). Share freely.
