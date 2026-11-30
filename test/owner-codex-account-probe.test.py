"""Synthetic accounts only. No load of the user's credential store."""
import hashlib
import io
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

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

    def test_account_and_routing_variants(self):
        for provider in ("apiKey", "amazonBedrock", "gcp"):
            with self.subTest(provider=provider), self.assertRaisesRegex(
                    Refusal, "OWNER_ACCOUNT_ROUTE_UNAVAILABLE"):
                compare(self.cached, {**self.read, "account": {"type": provider}}, self.cached)
        for override in ("NO_CONSTRAINT", "us", "us_cr"):
            route = {**self.read["workspaceRouting"], "accountRoutingOverride": override}
            result = compare(self.cached, {**self.read, "workspaceRouting": route}, self.cached)
            self.assertEqual(result["workspaceId"], self.row["selectedWorkspaceAccountId"])
        for change in ({"chatgptAccountId": "other"}, {"accountRoutingOverride": "unknown"}):
            route = {**self.read["workspaceRouting"], **change}
            with self.subTest(change=change), self.assertRaisesRegex(
                    Refusal, "OWNER_ACCOUNT_ROUTE_UNAVAILABLE"):
                compare(self.cached, {**self.read, "workspaceRouting": route}, self.cached)

    def test_duplicate_active_and_missing_anchor(self):
        for rows in ([self.row, {**self.row, "sessionId": "other"}],
                     [{**self.row, "selectedWorkspaceAccountId": None}]):
            with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_CACHE_UNAVAILABLE"):
                selection({"activeSessionId": self.row["sessionId"], "sessions": rows})

    def test_exact_release_and_active_image(self):
        releases = [{"version": "0.170.0", "sha256": "1" * 64},
                    {"version": "0.171.0", "sha256": "2" * 64},
                    {"version": "0.172.0", "sha256": "4" * 64}]
        for release in releases:
            self.assertEqual(probe["select_release"](release["sha256"], releases), release)
            self.assertTrue(probe["matches_user_agent"](
                "codex_cli_rs/" + release["version"] + " (Mac OS)", release["version"]))
        with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_PUBLISHER_UNQUALIFIED"):
            probe["select_release"]("3" * 64, releases)
        for release in releases:
            version = release["version"]
            for suffix in ("-alpha.1", "+build", "1"):
                self.assertFalse(probe["matches_user_agent"](
                    "codex_cli_rs/" + version + suffix + " (Mac OS)", version))
        with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_PUBLISHER_UNQUALIFIED"):
            probe["select_release"]("4" * 64, releases + [releases[-1]])

    def test_same_path_with_previous_loaded_image_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            binary = root / "codex"
            binary.touch()
            image = probe["image_identity"](binary.stat())
            thread_id = "01a1bf0c-ef92-7281-b395-fe3b3ceef02a"
            process_witness = probe["process_witness"]

            def command(*args):
                if args[:2] == ("/bin/ps", "-axo"):
                    return f"10 {binary}\n"
                if args[0] == "/usr/sbin/lsof":
                    return f"""p10
fcwd
n{root}
ftxt
i{image[1] + 1}
n{binary}
f10
i118
n{root}/sessions/rollout-{thread_id}.jsonl
"""
                if args[-1] == "lstart=":
                    return "Sun Nov 22 08:40:00 2026"
                if args[-1] == "uid=":
                    return str(os.getuid())
                return f"{binary} app-server"

            with patch.dict(process_witness.__globals__, command=command):
                with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_PROCESS_CHANGED"):
                    process_witness(binary, root, thread_id, root, image)

    def test_government_workspace_error_never_starts_login(self):
        rpc = probe["MetadataStdio"].__new__(probe["MetadataStdio"])
        rpc.child = SimpleNamespace(stdin=io.BytesIO())
        rpc.buffer = bytearray(b'{"id":3,"error":{"code":-32602,"data":'
                               b'{"reason":"governmentWorkspaceRequired","action":"relogin"}}}\n')
        with self.assertRaisesRegex(Refusal, "OWNER_ACCOUNT_ROUTE_UNAVAILABLE"):
            rpc.call("account/read", {"refreshToken": False}, 3)
        self.assertEqual([json.loads(line) for line in rpc.child.stdin.getvalue().splitlines()], [
            {"jsonrpc": "2.0", "method": "account/read", "params": {"refreshToken": False}, "id": 3},
        ])


if __name__ == "__main__":
    unittest.main()
