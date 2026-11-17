"""
Run from backend/:  venv/bin/python3 -m unittest discover -s tests -t .

How the WebSocket server that shows the voice commands in the side panel runs:
its threads end with the backend, each command is sent as soon as it is heard,
and nothing a client sends comes back. Who may connect to it is tested in
test_hardening.py.
"""
import time
import types
import unittest
from unittest.mock import MagicMock, patch

import websocket_server
class WebSocketServerTests(unittest.TestCase):
    def test_what_a_client_sends_is_not_sent_back(self):
        # WebSocketApplication sends every message back unless told otherwise.
        ws = MagicMock()
        websocket_server.WebSocketApp(ws).on_message("hola")
        ws.send.assert_not_called()

    def test_its_threads_do_not_keep_the_backend_running_after_ctrl_c(self):
        created = []

        class FakeThread:
            def __init__(self, target, daemon=False):
                created.append((target.__name__, daemon))

            def start(self):
                pass

        with patch.object(websocket_server, "threading", types.SimpleNamespace(Thread=FakeThread)):
            websocket_server.start_websocket_server()
        self.assertEqual(created, [("websocket_server", True), ("send_message_from_queue", True)])

    def test_commands_heard_one_after_another_reach_the_panel_without_waiting(self):
        class Done(BaseException):
            """Ends the sending loop, which otherwise runs for as long as the backend does."""

        class ThreeCommands:
            def __init__(self):
                self.left = ["go down", "click", "go back"]

            def get(self):
                if not self.left:
                    raise Done()
                return self.left.pop(0)

        client = MagicMock(closed=False)
        with patch.object(websocket_server, "message_queue", ThreeCommands()), \
                patch.object(websocket_server, "connected_clients", [client]):
            started = time.monotonic()
            with self.assertRaises(Done):
                websocket_server.send_message_from_queue()
            elapsed = time.monotonic() - started

        self.assertEqual([c.args[0] for c in client.send.call_args_list], ["go down", "click", "go back"])
        self.assertLess(elapsed, 0.5)


if __name__ == "__main__":
    unittest.main()
