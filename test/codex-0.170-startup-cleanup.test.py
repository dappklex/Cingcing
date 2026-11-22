"""Synthetic process ownership regression. Loads no binary and starts no process."""
import importlib.util
from pathlib import Path
import tempfile
from unittest import TestCase, main
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/qualify-codex-0.170-inherited-startup.py"
SPEC = importlib.util.spec_from_file_location("inherited_probe", SCRIPT)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


class ProbeCleanupTest(TestCase):
    def test_unconfirmed_original_exit_retains_scratch(self):
        self.check_cleanup(None, retain=True)

    def test_confirmed_exit_cleans_scratch_even_when_probe_fails(self):
        self.check_cleanup(-9, retain=False)

    def check_cleanup(self, returncode, *, retain):
        class Child:
            def poll(self):
                return returncode

        with tempfile.TemporaryDirectory() as parent:
            scratch = Path(parent) / "owned"
            scratch.mkdir()
            marker = scratch / "marker"
            marker.touch()

            with (
                patch.object(probe.pinned, "verify_binary"),
                patch.object(probe.tempfile, "mkdtemp", return_value=str(scratch)),
                patch.object(probe.subprocess, "Popen", return_value=Child()),
                patch.object(probe, "read_startup"),
                patch.object(probe.pinned, "stop", side_effect=RuntimeError("simulated stop failure")),
            ):
                message = "scratch retained" if retain else "simulated stop failure"
                with self.assertRaisesRegex(RuntimeError, message):
                    probe.main()
            self.assertEqual(marker.exists(), retain)


if __name__ == "__main__":
    main()
