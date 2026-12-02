import os
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from fastapi.testclient import TestClient

import main
from admin_users import list_admin_users

PROFILE_ID = "22222222-2222-4222-8222-222222222222"
USER_ID = "11111111-1111-4111-8111-111111111111"


class AdminUsersTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"ADMIN_TOKEN": "test-admin-token"})
        self.env.start()
        self.db = Mock()
        self.profiles = Mock()
        self.devices = Mock()
        for query in (self.profiles, self.devices):
            for method in ("select", "eq", "is_", "order", "range", "or_", "limit", "update", "delete"):
                getattr(query, method).return_value = query
        self.db.table.side_effect = lambda name: self.profiles if name == "profiles" else self.devices
        self.profile = {"id": PROFILE_ID, "email": "person@example.com", "full_name": "Pessoa de teste", "user_id": USER_ID, "status": "approved", "device_fingerprint": None}
        self.profiles.execute.return_value = SimpleNamespace(data=[self.profile], count=1)
        self.devices.execute.return_value = SimpleNamespace(data=[{"fingerprint": "old-device", "created_at": None}])
        main.app.dependency_overrides[main.get_supabase] = lambda: self.db
        self.client = TestClient(main.app)
        self.headers = {"X-Admin-Token": "test-admin-token"}
        self.auth = patch("admin_users.lookup_support_account", return_value={"auth_exists": True, "email_confirmed": False})
        self.auth.start()

    def tearDown(self):
        self.client.close()
        main.app.dependency_overrides.clear()
        self.auth.stop()
        self.env.stop()

    def test_every_route_requires_admin_token(self):
        routes = [("GET", "/admin/session", None), ("GET", "/admin/users", None),
                  ("GET", f"/admin/users/{PROFILE_ID}", None),
                  ("POST", f"/admin/users/{PROFILE_ID}/status", {"status": "block", "expected_status": "approved"}),
                  ("POST", f"/admin/users/{PROFILE_ID}/devices/remove", {"user_id": USER_ID, "fingerprint": "old-device"})]
        for method, path, body in routes:
            for token in (None, "wrong-token"):
                response = self.client.request(method, path, json=body, headers={"X-Admin-Token": token} if token else {})
                self.assertEqual(response.status_code, 401, path)
                self.assertEqual(response.headers["cache-control"], "no-store")
        self.db.table.assert_not_called()

    def test_session_validation_never_contacts_database(self):
        self.assertEqual(self.client.get("/admin/session", headers=self.headers).json(), {"ok": True})
        self.db.table.assert_not_called()

    def test_list_filters_paginates_and_limits_fields(self):
        response = self.client.get("/admin/users", params={"search": "Pessoa", "status": "approved", "page": 2, "page_size": 10}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["total"], 1)
        self.profiles.eq.assert_called_with("status", "approved")
        self.profiles.range.assert_called_once_with(10, 19)
        columns = self.profiles.select.call_args.args[0]
        self.assertNotIn("cpf_cnpj", columns)
        self.assertNotIn("device_fingerprint", columns)

    def test_search_quotes_filter_syntax_and_literal_wildcards(self):
        list_admin_users(self.db, 'A_%,(B)"', "all", 1, 25)
        value = self.profiles.or_.call_args.args[0]
        self.assertTrue(value.startswith('full_name.ilike."'))
        self.assertIn('\\\\_', value)
        self.assertIn('\\\\%', value)
        self.assertIn('\\"', value)
        self.assertEqual(value.count(',email.ilike.'), 1)

    def test_details_return_only_the_selected_users_devices(self):
        response = self.client.get(f"/admin/users/{PROFILE_ID}", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["profile"]["id"], PROFILE_ID)
        self.assertEqual(response.json()["devices"][0]["fingerprint"], "old-device")
        self.profiles.eq.assert_called_once_with("id", PROFILE_ID)
        self.devices.eq.assert_called_once_with("user_id", USER_ID)

    def test_missing_profile_is_not_found(self):
        self.profiles.execute.return_value = SimpleNamespace(data=[], count=0)
        response = self.client.get(f"/admin/users/{PROFILE_ID}", headers=self.headers)
        self.assertEqual(response.status_code, 404)
        self.devices.select.assert_not_called()

    def test_auth_failure_does_not_hide_profile_or_leak_exception(self):
        with patch("admin_users.lookup_support_account", side_effect=RuntimeError("secret-upstream")):
            response = self.client.get(f"/admin/users/{PROFILE_ID}", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()["auth"])
        self.assertNotIn("secret-upstream", response.text)

    def test_legacy_profile_does_not_query_devices_by_unknown_user(self):
        self.profile["user_id"] = None
        response = self.client.get(f"/admin/users/{PROFILE_ID}", headers=self.headers)
        self.assertEqual(response.json()["devices"], [])
        self.devices.select.assert_not_called()

    def test_status_update_compares_snapshot_and_does_not_confirm_email(self):
        for status in ("approved", "block"):
            response = self.client.post(f"/admin/users/{PROFILE_ID}/status", json={"status": status, "expected_status": "pending"}, headers=self.headers)
            self.assertEqual(response.status_code, 200)
            self.profiles.update.assert_called_with({"status": status})
        self.assertIn(call("id", PROFILE_ID), self.profiles.eq.call_args_list)
        self.assertIn(call("status", "pending"), self.profiles.eq.call_args_list)
        self.db.auth.admin.update_user_by_id.assert_not_called()

    def test_stale_status_update_is_conflict(self):
        self.profiles.execute.return_value = SimpleNamespace(data=[])
        response = self.client.post(f"/admin/users/{PROFILE_ID}/status", json={"status": "block", "expected_status": "approved"}, headers=self.headers)
        self.assertEqual(response.status_code, 409)

    def test_device_removal_scopes_both_user_and_fingerprint(self):
        response = self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": USER_ID, "fingerprint": "old-device"}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.devices.delete.assert_called_once()
        self.assertEqual(self.devices.eq.call_args_list, [call("user_id", USER_ID), call("fingerprint", "old-device")])
        self.profiles.delete.assert_not_called()
        self.db.auth.admin.delete_user.assert_not_called()

    def test_changed_device_owner_cannot_be_removed(self):
        response = self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": PROFILE_ID, "fingerprint": "old-device"}, headers=self.headers)
        self.assertEqual(response.status_code, 409)
        self.devices.delete.assert_not_called()

    def test_missing_device_is_not_reported_as_success(self):
        self.devices.execute.return_value = SimpleNamespace(data=[])
        response = self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": USER_ID, "fingerprint": "missing"}, headers=self.headers)
        self.assertEqual(response.status_code, 404)

    def test_legacy_removal_clears_only_exact_unclaimed_binding(self):
        self.profile.update(user_id=None, device_fingerprint="legacy-device")
        response = self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": None, "fingerprint": "legacy-device", "legacy": True}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.profiles.update.assert_called_once_with({"device_fingerprint": None})
        self.profiles.is_.assert_called_once_with("user_id", "null")
        self.assertIn(call("device_fingerprint", "legacy-device"), self.profiles.eq.call_args_list)
        self.devices.delete.assert_not_called()

    def test_bound_legacy_device_requires_migration(self):
        self.profile["device_fingerprint"] = "old-device"
        for legacy in (False, True):
            response = self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": USER_ID, "fingerprint": "old-device", "legacy": legacy}, headers=self.headers)
            self.assertEqual(response.status_code, 409)
        self.devices.delete.assert_not_called()

    def test_invalid_inputs_cannot_mutate_data(self):
        for query in ("page=0", "page_size=101", "status=invalid"):
            self.assertEqual(self.client.get(f"/admin/users?{query}", headers=self.headers).status_code, 422)
        self.assertEqual(self.client.post(f"/admin/users/{PROFILE_ID}/status", json={"status": "deleted", "expected_status": "approved"}, headers=self.headers).status_code, 422)
        self.assertEqual(self.client.post(f"/admin/users/{PROFILE_ID}/devices/remove", json={"user_id": USER_ID, "fingerprint": ""}, headers=self.headers).status_code, 422)
        self.profiles.update.assert_not_called()
        self.devices.delete.assert_not_called()


if __name__ == "__main__":
    unittest.main()
