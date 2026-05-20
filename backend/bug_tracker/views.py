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
                                 so the report itself stays small
  POST /<pk>/seen/               (legacy V1 single-reply seen marker —
                                 kept so V1 clients don't 404)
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
    BugReportCreateSerializer,
    BugReportListSerializer,
    BugReportThreadSerializer,
    BugReportMessageSerializer,
)


SCREENSHOT_MAX_BYTES = 6 * 1024 * 1024  # 6MB cap on a base64-encoded PNG


def _feature_enabled() -> bool:
    return bool(getattr(settings, "BUG_TRACKER_ENABLED", False))


def _gate(request):
    if not _feature_enabled():
        return Response(
            {"error": "Bug tracker is not enabled in this environment."},
            status=drf_status.HTTP_403_FORBIDDEN,
        )
    # Staff-only: client accounts never hit the bug-tracker endpoints. The
    # floating widget is also gated client-side via /api/auth/me/, but
    # defend in depth here so a CLIENT can't POST directly either.
    user_role = getattr(request.user, "role", "") or ""
    if user_role == "CLIENT":
        return Response(
            {"error": "Bug tracker is not available for client accounts."},
            status=drf_status.HTTP_403_FORBIDDEN,
        )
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
    # Optional screenshot bundled with the initial submit (the client may
    # also POST it separately via /screenshot/ to keep the form small).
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
    bugs = (
        BugReport.objects
        .filter(reporter=request.user)
        .order_by("-created_at")[:50]
    )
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
        return Response({"error": f"screenshot too large (>{SCREENSHOT_MAX_BYTES} bytes)"}, status=drf_status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)

    bug.screenshot_data_url = data_url
    bug.save(update_fields=["screenshot_data_url", "updated_at"])
    return Response({"ok": True, "bytes": len(data_url)})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def mark_reply_seen(request, pk):
    """Legacy V1 endpoint — kept so stale cached clients don't 404. New
    flow auto-marks-seen when the user GETs /thread/."""
    err = _gate(request)
    if err:
        return err
    try:
        bug = BugReport.objects.get(pk=pk, reporter=request.user)
    except BugReport.DoesNotExist:
        return Response({"error": "Not found"}, status=drf_status.HTTP_404_NOT_FOUND)
    BugReportMessage.objects.filter(
        bug=bug, seen_by_user_at__isnull=True,
    ).exclude(author_role=BugReport.AUTHOR_ROLE_USER).update(seen_by_user_at=timezone.now())
    return Response({"ok": True})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def all_bugs_dashboard(request):
    """Admin-only read-only dashboard feed: every BugReport with its full
    thread, screenshot, and metadata. SYSTEM_ADMIN role required."""
    user_role = getattr(request.user, "role", "") or ""
    if user_role != "SYSTEM_ADMIN" and not getattr(request.user, "is_superuser", False):
        return Response(
            {"error": "SYSTEM_ADMIN role required."},
            status=drf_status.HTTP_403_FORBIDDEN,
        )

    status_filter = (request.query_params.get("status") or "").strip().upper()
    qs = (
        BugReport.objects
        .select_related("reporter", "replied_by", "regression_of")
        .prefetch_related("messages", "messages__author")
        .order_by("-created_at")
    )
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
    return Response({
        "count": len(out),
        "bugs": out,
    })
