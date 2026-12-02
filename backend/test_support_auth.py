import os
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from supabase_auth.types import User

import main
import support_auth

EMAIL = "person@example.com"
USER_ID = "11111111-1111-4111-8111-111111111111"


def user(**changes):
    values = dict(id=USER_ID, email=EMAIL, banned_until=None, email_confirmed_at=None,
                  confirmation_sent_at=datetime.now(timezone.utc), last_sign_in_at=None)
    return SimpleNamespace(**(values | changes))


class SupportAuthTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"ADMIN_TOKEN": "test-admin-token"})
        self.env.start()
        self.db = Mock()
        self.db.auth.admin.list_users.return_value = [user()]
        self.db.auth.admin.get_user_by_id.return_value = SimpleNamespace(user=user())
        self.db.table.return_value.select.return_value.ilike.return_value.execute.return_value.data = [
            {"user_id": None, "status": "approved"}
        ]
        self.db.auth.admin.generate_link.return_value = SimpleNamespace(
            user=user(), properties=SimpleNamespace(email_otp="12345678", action_link="never-expose", hashed_token="never-expose")
        )
        main.app.dependency_overrides[main.get_supabase] = lambda: self.db
        self.client = TestClient(main.app)
        self.headers = {"X-Admin-Token": "test-admin-token"}
        support_auth._issued_at.clear()

    def tearDown(self):
        self.client.close()
        main.app.dependency_overrides.clear()
        self.env.stop()

    def lookup(self, **kwargs):
        return self.client.post("/admin/support/lookup", json={"email": EMAIL}, headers=self.headers, **kwargs)

    def generate(self, email=EMAIL, user_id=USER_ID):
        return self.client.post("/admin/support/otp", json={"email": email, "user_id": user_id}, headers=self.headers)

    def test_admin_required_on_both_routes(self):
        for route in ("lookup", "otp"):
            for token in (None, "wrong-token"):
                response = self.client.post(f"/admin/support/{route}", json={"email": EMAIL, "user_id": USER_ID},
                                            headers={"X-Admin-Token": token} if token else {})
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.db.auth.admin.list_users.assert_not_called()
        self.db.auth.admin.generate_link.assert_not_called()

    def test_lookup_normalizes_and_shows_pending_auth_with_approved_profile(self):
        response = self.client.post("/admin/support/lookup", json={"email": " PERSON@EXAMPLE.COM "}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["email"], EMAIL)
        self.assertFalse(response.json()["email_confirmed"])
        self.assertTrue(response.json()["can_generate"])
        self.assertEqual(response.json()["profile_status"], "approved")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.db.auth.admin.generate_link.assert_not_called()

    def test_unknown_email_does_not_create_an_account(self):
        self.db.auth.admin.list_users.return_value = []
        response = self.lookup()
        self.assertFalse(response.json()["auth_exists"])
        self.assertFalse(response.json()["can_generate"])
        self.db.auth.admin.generate_link.assert_not_called()

    def test_lookup_paginates_without_returning_other_users(self):
        self.db.auth.admin.list_users.side_effect = [[user(email="other@example.com")] * 200, [user()]]
        response = self.lookup()
        self.assertEqual(response.json()["user_id"], USER_ID)
        self.assertNotIn("other@example.com", response.text)
        self.assertEqual(self.db.auth.admin.list_users.call_count, 2)

    def test_real_sdk_user_without_optional_ban_field(self):
        account = User(id=USER_ID, email=EMAIL, aud="authenticated", app_metadata={}, user_metadata={},
                       created_at=datetime.now(timezone.utc))
        self.db.auth.admin.list_users.return_value = [account]
        self.db.auth.admin.get_user_by_id.return_value = SimpleNamespace(user=account)
        self.assertTrue(self.lookup().json()["can_generate"])
        self.assertEqual(self.generate().status_code, 200)

    def test_email_wildcards_are_matched_literally(self):
        self.client.post("/admin/support/lookup", json={"email": "first_last%tag@example.com"}, headers=self.headers)
        self.db.table.return_value.select.return_value.ilike.assert_called_with("email", "first\\_last\\%tag@example.com")

    def test_generates_code_without_sending_email_or_returning_link(self):
        response = self.generate()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["code"], "12345678")
        self.assertEqual(set(response.json()), {"email", "code", "generated_at"})
        self.db.auth.admin.generate_link.assert_called_once_with({"type": "magiclink", "email": EMAIL})
        self.db.table.return_value.update.assert_not_called()
        self.db.auth.admin.update_user_by_id.assert_not_called()

    def test_code_generation_has_cooldown(self):
        self.assertEqual(self.generate().status_code, 200)
        response = self.generate()
        self.assertEqual(response.status_code, 429)
        self.assertGreater(int(response.headers["Retry-After"]), 0)
        self.assertEqual(self.db.auth.admin.generate_link.call_count, 1)

    def test_blocked_or_conflicting_profile_cannot_generate(self):
        for profile in ({"status": "block", "user_id": None}, {"status": "approved", "user_id": "another-user"}):
            self.db.table.return_value.select.return_value.ilike.return_value.execute.return_value.data = [profile]
            self.assertFalse(self.lookup().json()["can_generate"])
            self.assertEqual(self.generate().status_code, 403)
        self.db.auth.admin.generate_link.assert_not_called()

    def test_banned_user_cannot_generate(self):
        blocked = user(banned_until=datetime.now(timezone.utc) + timedelta(days=1))
        self.db.auth.admin.get_user_by_id.return_value = SimpleNamespace(user=blocked)
        self.assertEqual(self.generate().status_code, 403)
        self.db.auth.admin.generate_link.assert_not_called()

    def test_changed_or_deleted_identity_cannot_generate(self):
        for account in (user(email="other@example.com"), None):
            self.db.auth.admin.get_user_by_id.return_value = SimpleNamespace(user=account)
            self.assertEqual(self.generate().status_code, 409)
        self.db.auth.admin.generate_link.assert_not_called()

    def test_duplicate_profiles_cannot_generate(self):
        self.db.table.return_value.select.return_value.ilike.return_value.execute.return_value.data = [{}, {}]
        self.assertEqual(self.generate().status_code, 409)
        self.db.auth.admin.generate_link.assert_not_called()

    def test_upstream_errors_do_not_leak_secrets_or_retry_generation(self):
        self.db.auth.admin.generate_link.side_effect = RuntimeError("sensitive-upstream-error")
        response = self.generate()
        self.assertEqual(response.status_code, 502)
        self.assertNotIn("sensitive-upstream-error", response.text)
        self.assertEqual(self.generate().status_code, 429)
        self.assertEqual(self.db.auth.admin.generate_link.call_count, 1)

    def test_invalid_email_or_user_id_is_rejected(self):
        self.assertEqual(self.generate(email="invalid").status_code, 422)
        self.assertEqual(self.generate(user_id="invalid").status_code, 422)
        self.db.auth.admin.generate_link.assert_not_called()


if __name__ == "__main__":
    unittest.main()
