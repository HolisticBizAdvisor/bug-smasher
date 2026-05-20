from rest_framework import serializers

from .models import BugReport, BugReportMessage


class BugReportCreateSerializer(serializers.ModelSerializer):
    screenshot_data_url = serializers.CharField(
        required=False, allow_blank=True, allow_null=True,
        trim_whitespace=False,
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
            "id",
            "body_preview",
            "page_url",
            "env_label",
            "status",
            "has_screenshot",
            "unread_count",
            "created_at",
            "updated_at",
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
            "id",
            "body",
            "page_url",
            "env_label",
            "status",
            "screenshot_data_url",
            "has_screenshot",
            "created_at",
            "updated_at",
            "messages",
        ]
        read_only_fields = fields

    def get_has_screenshot(self, obj) -> bool:
        return bool(obj.screenshot_data_url)
