from django.contrib import admin
from django.utils import timezone

from .models import BugReport


@admin.register(BugReport)
class BugReportAdmin(admin.ModelAdmin):
    list_display = ("id", "status", "reporter", "env_label", "short_body", "created_at", "replied_at")
    list_filter = ("status", "env_label", "created_at")
    search_fields = ("body", "reviewer_reply", "page_url", "reporter__email")
    readonly_fields = ("created_at", "updated_at", "reply_seen_at", "user_agent")
    fieldsets = (
        (None, {"fields": ("status", "reporter", "env_label", "page_url", "body")}),
        ("Reply", {"fields": ("reviewer_reply", "replied_by", "replied_at", "reply_seen_at")}),
        ("Meta", {"fields": ("user_agent", "created_at", "updated_at")}),
    )

    def short_body(self, obj):
        body = (obj.body or "").replace("\n", " ")
        return body[:80] + ("…" if len(body) > 80 else "")

    short_body.short_description = "Body"

    def save_model(self, request, obj, form, change):
        # Auto-stamp replied_by + replied_at + status when reviewer_reply is first added
        if obj.reviewer_reply and not obj.replied_at:
            obj.replied_at = timezone.now()
            obj.replied_by = request.user
            if obj.status == "NEW":
                obj.status = "REPLIED"
        super().save_model(request, obj, form, change)
