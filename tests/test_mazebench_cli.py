import json
import os
import signal
import socket
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, mock

import mazebench_cli


class CliCommandTests(TestCase):
    @mock.patch.object(mazebench_cli, "_pid_alive_windows", return_value=True)
    def test_pid_alive_uses_windows_process_probe(self, windows_probe):
        with mock.patch.object(mazebench_cli.os, "name", "nt"):
            self.assertTrue(mazebench_cli._pid_alive(4321))

        windows_probe.assert_called_once_with(4321)

    @mock.patch.object(mazebench_cli, "_pid_alive", return_value=True)
    def test_read_state_keeps_live_server_record(self, pid_alive):
        with tempfile.TemporaryDirectory() as temp_dir:
            state_file = Path(temp_dir) / "server.json"
            state = {"pid": 4321, "url": "http://127.0.0.1:3000"}
            state_file.write_text(json.dumps(state), encoding="utf-8")

            with mock.patch.object(
                mazebench_cli, "_state_file", return_value=state_file
            ):
                self.assertEqual(mazebench_cli._read_state(), state)

            self.assertTrue(state_file.exists())

        pid_alive.assert_called_once_with(4321)

    @mock.patch.object(mazebench_cli, "_clear_state")
    @mock.patch.object(mazebench_cli, "_pid_alive", return_value=False)
    def test_read_state_clears_dead_server_record(self, pid_alive, clear_state):
        with tempfile.TemporaryDirectory() as temp_dir:
            state_file = Path(temp_dir) / "server.json"
            state_file.write_text(
                json.dumps({"pid": 4321, "url": "http://127.0.0.1:3000"}),
                encoding="utf-8",
            )

            with mock.patch.object(
                mazebench_cli, "_state_file", return_value=state_file
            ):
                self.assertIsNone(mazebench_cli._read_state())

        pid_alive.assert_called_once_with(4321)
        clear_state.assert_called_once_with()

    def test_windows_process_probe_detects_current_process(self):
        if os.name != "nt":
            self.skipTest("Windows-only regression test")

        self.assertTrue(mazebench_cli._pid_alive_windows(os.getpid()))

    @mock.patch("builtins.print")
    @mock.patch.object(mazebench_cli, "resolve_root")
    def test_global_help_does_not_require_a_runtime(self, resolve_root, print_output):
        result = mazebench_cli.main(["--help"])

        self.assertEqual(result, 0)
        resolve_root.assert_not_called()
        print_output.assert_called_once_with(mazebench_cli.USAGE)

    @mock.patch.object(mazebench_cli, "run_ascii", return_value=23)
    @mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze"))
    def test_main_routes_ascii_flags(self, _resolve_root, run_ascii):
        result = mazebench_cli.main(["ascii", "--level", "level_CxD", "--once"])

        self.assertEqual(result, 23)
        run_ascii.assert_called_once_with(
            Path("/maze"), {}, ["--level", "level_CxD", "--once"]
        )

    @mock.patch.object(mazebench_cli, "_run", return_value=0)
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_ascii_supports_existing_key_value_style(
        self, _node_bin, _require, run_command
    ):
        root = Path("/maze")

        result = mazebench_cli.run_ascii(
            root, {"level": "CxD", "view": "top"}, ["--once"]
        )

        self.assertEqual(result, 0)
        run_command.assert_called_once_with(
            [
                "node",
                str(root / "scripts" / "maze-terminal.js"),
                "--level",
                "CxD",
                "--view",
                "top",
                "--once",
            ],
            root,
        )

    @mock.patch.object(mazebench_cli, "run_json", return_value=29)
    @mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze"))
    def test_main_routes_json_flags(self, _resolve_root, run_json):
        result = mazebench_cli.main(["json", "--level", "CxD", "--omniscient"])

        self.assertEqual(result, 29)
        run_json.assert_called_once_with(
            Path("/maze"), {}, ["--level", "CxD", "--omniscient"]
        )

    @mock.patch.object(mazebench_cli, "_run", return_value=0)
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_json_supports_literal_names_and_existing_key_value_style(
        self, _node_bin, _require, run_command
    ):
        root = Path("/maze")

        result = mazebench_cli.run_json(
            root,
            {"level": "CxD", "view": "top", "omniscient": "true"},
            [],
        )

        self.assertEqual(result, 0)
        run_command.assert_called_once_with(
            [
                "node",
                str(root / "scripts" / "maze-terminal.js"),
                "--json",
                "--level",
                "CxD",
                "--view",
                "top",
                "--omniscient",
            ],
            root,
        )

    @mock.patch.object(mazebench_cli, "_run", return_value=0)
    @mock.patch.object(mazebench_cli, "_require")
    def test_prime_eval_uses_the_native_framework_harness(self, _require, run_command):
        root = Path("/maze")

        with mock.patch.dict("os.environ", {"MAZEBENCH_ENABLE_PRIME": "1"}):
            result = mazebench_cli.run_prime(
                root,
                ["eval"],
                {"model": "openai/test", "max_turns": "3"},
                [],
            )

            self.assertEqual(result, 0)
            command = run_command.call_args.args[0]
            self.assertIn("mazebench-tools", command)
            self.assertEqual(
                command[command.index("--env.agent.harness.id") + 1],
                "null",
            )
            self.assertEqual(
                command[command.index("--env.agent.runtime.type") + 1], "prime"
            )
            self.assertNotIn("--env.taskset.tools.colocated", command)
            self.assertNotIn("--env.taskset.python-tools", command)
            with self.assertRaisesRegex(mazebench_cli.CliError, "replace the approved"):
                mazebench_cli.run_prime(root, ["eval"], {}, ["--harness.id", "bash"])

    @mock.patch.object(mazebench_cli, "_require")
    def test_prime_disabled_by_default(self, require_mock):
        root = Path("/maze")
        with mock.patch.dict("os.environ", {}, clear=True):
            with self.assertRaisesRegex(mazebench_cli.CliError, "Prime integration is disabled"):
                mazebench_cli.run_prime(root, ["eval"], {}, [])
        require_mock.assert_not_called()

    @mock.patch.object(mazebench_cli, "run_mcp", return_value=0)
    @mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze"))
    def test_main_routes_mcp_command(self, _resolve_root, run_mcp):
        result = mazebench_cli.main(["mcp"])
        self.assertEqual(result, 0)
        run_mcp.assert_called_once_with(Path("/maze"), [])

    @mock.patch("subprocess.call", return_value=0)
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_run_mcp_invokes_adapter(self, _node_bin, _require, mock_call):
        root = Path("/maze")
        result = mazebench_cli.run_mcp(root, ["--debug"])
        self.assertEqual(result, 0)
        mock_call.assert_called_once_with(
            ["node", str(root / "scripts" / "maze-external-mcp.js"), "--debug"],
            cwd=str(root),
        )

    @mock.patch("webbrowser.open")
    @mock.patch.object(
        mazebench_cli,
        "_wait_for_state",
        return_value={"url": "http://127.0.0.1:3000", "active_run_id": "ext-123"},
    )
    def test_open_when_ready_opens_standard_external_play_url(
        self, _wait_for_state, mock_open
    ):
        mazebench_cli._open_when_ready(1234, "http://127.0.0.1:3000")
        mock_open.assert_called_once_with("http://127.0.0.1:3000/external-play")

    @mock.patch("webbrowser.open")
    @mock.patch.object(
        mazebench_cli,
        "_read_state",
        return_value={"url": "http://127.0.0.1:3000", "pid": 4321},
    )
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_launch_already_running_opens_external_play(
        self, _node_bin, _require, _read_state, mock_open
    ):
        root = Path("/maze")
        result = mazebench_cli.run_launch(root, [], {"open": "true"}, [])
        self.assertEqual(result, 0)
        mock_open.assert_called_once_with("http://127.0.0.1:3000/external-play")

    @mock.patch("webbrowser.open")
    @mock.patch("subprocess.Popen")
    @mock.patch.object(mazebench_cli, "_find_free_port", return_value=3001)
    @mock.patch.object(mazebench_cli, "_read_state", return_value=None)
    @mock.patch.object(
        mazebench_cli,
        "_wait_for_state",
        return_value={"url": "http://127.0.0.1:3001", "pid": 5555},
    )
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_run_launch_uses_find_free_port(
        self,
        _node_bin,
        _require,
        _wait_for_state,
        _read_state,
        mock_find_port,
        mock_popen,
        mock_open,
    ):
        mock_proc = mock.MagicMock()
        mock_proc.pid = 5555
        mock_popen.return_value = mock_proc

        root = Path("/maze")
        result = mazebench_cli.run_launch(
            root, ["bg"], {"port": "3000", "open": "false"}, []
        )
        self.assertEqual(result, 0)
        mock_find_port.assert_called_once_with("127.0.0.1", 3000)

        _, kwargs = mock_popen.call_args
        self.assertEqual(kwargs["env"]["PORT"], "3001")

    def test_run_stop_windows_timeout_does_not_require_sigkill(self):
        root = Path("/maze")
        fake_signal = SimpleNamespace(SIGTERM=signal.SIGTERM)
        with (
            mock.patch.object(mazebench_cli.os, "name", "nt"),
            mock.patch.object(mazebench_cli, "signal", fake_signal),
            mock.patch.object(
                mazebench_cli,
                "_read_state",
                return_value={"pid": 4321, "url": "http://127.0.0.1:3000"},
            ),
            mock.patch.object(mazebench_cli, "_pid_alive", return_value=True),
            mock.patch.object(mazebench_cli.time, "sleep"),
            mock.patch.object(mazebench_cli.os, "kill") as mock_kill,
            mock.patch.object(mazebench_cli, "_clear_state") as mock_clear,
        ):
            result = mazebench_cli.run_stop(root, {})

        self.assertEqual(result, 0)
        self.assertEqual(
            mock_kill.call_args_list,
            [
                mock.call(4321, signal.SIGTERM),
                mock.call(4321, signal.SIGTERM),
            ],
        )
        mock_clear.assert_called_once_with()

    def test_run_stop_posix_timeout_uses_sigkill(self):
        root = Path("/maze")
        fake_signal = SimpleNamespace(SIGTERM=15, SIGKILL=9)
        with (
            mock.patch.object(mazebench_cli.os, "name", "posix"),
            mock.patch.object(mazebench_cli, "signal", fake_signal),
            mock.patch.object(
                mazebench_cli,
                "_read_state",
                return_value={"pid": 4321, "url": "http://127.0.0.1:3000"},
            ),
            mock.patch.object(mazebench_cli, "_pid_alive", return_value=True),
            mock.patch.object(mazebench_cli.time, "sleep"),
            mock.patch.object(mazebench_cli.os, "kill") as mock_kill,
            mock.patch.object(mazebench_cli, "_clear_state") as mock_clear,
        ):
            result = mazebench_cli.run_stop(root, {})

        self.assertEqual(result, 0)
        self.assertEqual(
            mock_kill.call_args_list,
            [
                mock.call(4321, 15),
                mock.call(4321, 9),
            ],
        )
        mock_clear.assert_called_once_with()

    def test_port_is_free_windows_uses_exclusive_addr_use(self):
        fake_sock = mock.MagicMock()
        fake_sock.__enter__.return_value = fake_sock
        with (
            mock.patch.object(mazebench_cli.os, "name", "nt"),
            mock.patch.object(
                mazebench_cli.socket, "SO_EXCLUSIVEADDRUSE", 999, create=True
            ),
            mock.patch.object(
                mazebench_cli.socket, "socket", return_value=fake_sock
            ),
        ):
            self.assertTrue(mazebench_cli._port_is_free("127.0.0.1", 3000))

        fake_sock.setsockopt.assert_called_once_with(socket.SOL_SOCKET, 999, 1)
        fake_sock.bind.assert_called_once_with(("127.0.0.1", 3000))

    def test_port_is_free_posix_uses_reuseaddr(self):
        fake_sock = mock.MagicMock()
        fake_sock.__enter__.return_value = fake_sock
        with (
            mock.patch.object(mazebench_cli.os, "name", "posix"),
            mock.patch.object(
                mazebench_cli.socket, "socket", return_value=fake_sock
            ),
        ):
            self.assertTrue(mazebench_cli._port_is_free("127.0.0.1", 3000))

        fake_sock.setsockopt.assert_called_once_with(
            socket.SOL_SOCKET, socket.SO_REUSEADDR, 1
        )
        fake_sock.bind.assert_called_once_with(("127.0.0.1", 3000))

    def test_run_launch_bg_windows_sets_creationflags(self):
        mock_proc = mock.MagicMock()
        mock_proc.pid = 5555
        expected_flags = getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200
        ) | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)

        with mock.patch.object(mazebench_cli.os, "name", "nt"):
            self.assertEqual(
                mazebench_cli._background_popen_kwargs(),
                {"creationflags": expected_flags},
            )

        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with (
                mock.patch.object(mazebench_cli, "_is_windows", return_value=True),
                mock.patch.object(mazebench_cli, "_mazebench_home", return_value=home),
                mock.patch.object(mazebench_cli, "_read_state", return_value=None),
                mock.patch.object(mazebench_cli, "_find_free_port", return_value=3001),
                mock.patch.object(
                    mazebench_cli,
                    "_wait_for_state",
                    return_value={"url": "http://127.0.0.1:3001", "pid": 5555},
                ),
                mock.patch.object(mazebench_cli, "_require"),
                mock.patch.object(mazebench_cli, "_node_bin", return_value="node"),
                mock.patch("subprocess.Popen", return_value=mock_proc) as mock_popen,
            ):
                result = mazebench_cli.run_launch(
                    Path("/maze"), ["bg"], {"port": "3000", "open": "false"}, []
                )

        self.assertEqual(result, 0)
        _, kwargs = mock_popen.call_args
        self.assertNotIn("start_new_session", kwargs)
        self.assertEqual(kwargs["creationflags"], expected_flags)

    def test_run_launch_bg_posix_sets_start_new_session(self):
        mock_proc = mock.MagicMock()
        mock_proc.pid = 5555

        with mock.patch.object(mazebench_cli.os, "name", "posix"):
            self.assertEqual(
                mazebench_cli._background_popen_kwargs(),
                {"start_new_session": True},
            )

        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with (
                mock.patch.object(mazebench_cli, "_is_windows", return_value=False),
                mock.patch.object(mazebench_cli, "_mazebench_home", return_value=home),
                mock.patch.object(mazebench_cli, "_read_state", return_value=None),
                mock.patch.object(mazebench_cli, "_find_free_port", return_value=3001),
                mock.patch.object(
                    mazebench_cli,
                    "_wait_for_state",
                    return_value={"url": "http://127.0.0.1:3001", "pid": 5555},
                ),
                mock.patch.object(mazebench_cli, "_require"),
                mock.patch.object(mazebench_cli, "_node_bin", return_value="node"),
                mock.patch("subprocess.Popen", return_value=mock_proc) as mock_popen,
            ):
                result = mazebench_cli.run_launch(
                    Path("/maze"), ["bg"], {"port": "3000", "open": "false"}, []
                )

        self.assertEqual(result, 0)
        _, kwargs = mock_popen.call_args
        self.assertTrue(kwargs["start_new_session"])
        self.assertNotIn("creationflags", kwargs)

    def test_run_launch_passes_valid_max_actions_and_legacy_env(self):
        mock_proc = mock.MagicMock()
        mock_proc.pid = 5555

        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with (
                mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze")),
                mock.patch.object(mazebench_cli, "_mazebench_home", return_value=home),
                mock.patch.object(mazebench_cli, "_read_state", return_value=None),
                mock.patch.object(mazebench_cli, "_find_free_port", return_value=3001),
                mock.patch.object(
                    mazebench_cli,
                    "_wait_for_state",
                    return_value={"url": "http://127.0.0.1:3001", "pid": 5555},
                ),
                mock.patch.object(mazebench_cli, "_require"),
                mock.patch.object(mazebench_cli, "_node_bin", return_value="node"),
                mock.patch("subprocess.Popen", return_value=mock_proc) as mock_popen,
            ):
                result = mazebench_cli.main(
                    [
                        "launch",
                        "bg",
                        "max-actions=500",
                        "duration=60000",
                        "win-threshold=12",
                        "open=false",
                    ]
                )
                self.assertEqual(result, 0)
                _, kwargs = mock_popen.call_args
                self.assertEqual(kwargs["env"]["MAZEBENCH_MAX_ACTIONS"], "500")
                self.assertEqual(kwargs["env"]["MAZEBENCH_DURATION_MS"], "60000")
                self.assertEqual(kwargs["env"]["MAZEBENCH_WIN_THRESHOLD"], "12")

                for boundary in ("1", "100000"):
                    res = mazebench_cli.run_launch(
                        Path("/maze"),
                        ["bg"],
                        {"max_actions": boundary, "open": "false"},
                        [],
                    )
                    self.assertEqual(res, 0)
                    _, b_kwargs = mock_popen.call_args
                    self.assertEqual(b_kwargs["env"]["MAZEBENCH_MAX_ACTIONS"], boundary)

    def test_run_launch_rejects_invalid_max_actions(self):
        invalid_values = ("abc", "0", "-5", "100001", "", "12.5")
        for bad in invalid_values:
            with self.subTest(max_actions=bad):
                with (
                    mock.patch("subprocess.Popen") as mock_popen,
                    self.assertRaisesRegex(mazebench_cli.CliError, "max_actions"),
                ):
                    mazebench_cli.run_launch(
                        Path("/maze"), ["bg"], {"max_actions": bad, "open": "false"}, []
                    )
                mock_popen.assert_not_called()

        with (
            mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze")),
            mock.patch("subprocess.Popen") as mock_popen,
        ):
            self.assertEqual(
                mazebench_cli.main(["launch", "max-actions=abc", "open=false"]), 1
            )
            self.assertEqual(
                mazebench_cli.main(["launch", "max_actions=0", "open=false"]), 1
            )
            self.assertEqual(
                mazebench_cli.main(["launch", "max_actions=100001", "open=false"]), 1
            )
            mock_popen.assert_not_called()

    @mock.patch.object(mazebench_cli, "run_pi_play", return_value=0)
    @mock.patch.object(mazebench_cli, "resolve_root", return_value=Path("/maze"))
    def test_main_routes_pi_play_and_pi_bypassing_parse_args(
        self, _resolve_root, run_pi_play
    ):
        raw_flags = [
            "--model=google-ai-ultra/gemini-3.5-flash-lite",
            "--max-tokens=200m",
            "--server-url=http://127.0.0.1:3000",
            "--create",
        ]
        self.assertEqual(mazebench_cli.main(["pi-play", *raw_flags]), 0)
        run_pi_play.assert_called_once_with(Path("/maze"), raw_flags)

        run_pi_play.reset_mock()
        self.assertEqual(mazebench_cli.main(["pi", "--list-models"]), 0)
        run_pi_play.assert_called_once_with(Path("/maze"), ["--list-models"])

    @mock.patch("subprocess.call", return_value=0)
    @mock.patch.object(mazebench_cli, "_require")
    @mock.patch.object(mazebench_cli, "_node_bin", return_value="node")
    def test_run_pi_play_invokes_pi_runner_script(
        self, _node_bin, _require, mock_call
    ):
        root = Path("/maze")
        args = ["--model=google-ai-ultra/gemini-3.5-flash-lite", "--thinking=low"]
        result = mazebench_cli.run_pi_play(root, args)
        self.assertEqual(result, 0)
        mock_call.assert_called_once_with(
            ["node", str(root / "scripts" / "maze-pi-runner.js"), *args],
            cwd=str(root),
        )

    def test_mazebench_home_prefers_data_home_then_home_then_default(self):
        with mock.patch.dict(
            "os.environ",
            {"MAZEBENCH_DATA_HOME": "/tmp/data-home", "MAZEBENCH_HOME": "/tmp/old-home"},
            clear=True,
        ):
            self.assertEqual(mazebench_cli._mazebench_home(), Path("/tmp/data-home"))

        with mock.patch.dict(
            "os.environ",
            {"MAZEBENCH_HOME": "/tmp/old-home"},
            clear=True,
        ):
            self.assertEqual(mazebench_cli._mazebench_home(), Path("/tmp/old-home"))

        clean_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("MAZEBENCH_DATA_HOME", "MAZEBENCH_HOME")
        }
        with mock.patch.dict("os.environ", clean_env, clear=True):
            self.assertEqual(
                mazebench_cli._mazebench_home(), Path("~/.mazebench").expanduser()
            )
            self.assertIn("pi-play", mazebench_cli.USAGE)
