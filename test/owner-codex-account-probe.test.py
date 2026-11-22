"""Synthetic accounts only. No load of the user's credential store."""
import hashlib
import runpy
import unittest
from pathlib import Path

probe = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src/owner-codex-account-probe.py"))
compare = probe["compare_account"]
selection = probe["selection"]
Refusal = probe["Refusal"]


class OwnerAccountProbeTest(unittest.TestCase):
    def setUp(self):
        self.row = {"sessionId": "fixture-session", "isActive": True,
                    "userId": "fixture-user", "email": "owner@example.invalid",
                    "selectedWorkspaceAccountId": "fixture-workspace"}
        self.cached = selection({"activeSessionId": self.row["sessionId"], "sessions": [self.row]})
        self.read = {
            "requiresOpenaiAuth": True, "userId": self.row["userId"],
            "account": {"type": "chatgpt", "email": self.row["email"], "planType": "plus"},
            "workspaceRouting": {"chatgptAccountId": "fixture-workspace",
                                 "backendOrigin": "https://chatgpt.com",
                                 "accountRoutingOverride": "NO_CONSTRAINT"},
        }

    def test_plain_hash_and_four_fields_only(self):
        self.assertEqual(compare(self.cached, self.read, self.cached), {
            "userIdSha256": hashlib.sha256(b"fixture-user").hexdigest(),
            "planType": "plus",
            "workspaceId": "fixture-workspace",
            "backendOrigin": "https://chatgpt.com",
        })

    def test_refuses_cached_switch_and_imprecise_route(self):
        changed = (*self.cached[:3], "other-workspace")
        with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_PROCESS_CHANGED"):
            compare(self.cached, self.read, changed)
        self.read["workspaceRouting"]["backendOrigin"] = "https://example.invalid"
        with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_ROUTE_UNAVAILABLE"):
            compare(self.cached, self.read, self.cached)

    def test_duplicate_active_and_missing_anchor(self):
        for rows in ([self.row, {**self.row, "sessionId": "other"}],
                     [{**self.row, "selectedWorkspaceAccountId": None}]):
            with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_CACHE_UNAVAILABLE"):
                selection({"activeSessionId": self.row["sessionId"], "sessions": rows})


if __name__ == "__main__":
    unittest.main()
