from django.urls import path

from .views import (
    all_bugs_dashboard,
    attach_screenshot,
    mark_reply_seen,
    my_reports,
    reply,
    report_bug,
    thread,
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
