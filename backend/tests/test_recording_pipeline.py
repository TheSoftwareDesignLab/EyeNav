"""
Run from backend/:  venv/bin/python3 -m unittest discover -s tests -t .

Covers the recording pipeline's contracts: how events become Gherkin steps,
what the HTTP routes accept/return, the session start/stop lifecycle, and the
recorded files being UTF-8 whatever the computer's language settings.
No hardware is needed - capturers are replaced with fakes.
"""
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch

import event_bus
import event_model
import feature_writer
import main as main_module
import session_manager
import settings


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def wait_for(condition, timeout=3.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if condition():
            return True
        time.sleep(0.02)
    return False


def click_event(**data):
    payload = {"selector": None, "xpath": None}
    payload.update(data)
    return event_model.build_event("browser", "click", payload)


class RecordingTestCase(unittest.TestCase):
    """
    Starts every test with no session running. The files the tests record go
    to a temporary directory (see tests/__init__.py), so nothing needs
    cleaning up here and the real recordings are never involved.
    """

    def setUp(self):
        self._stop_any_session()
        session_manager.reset_capturer_cache()
        self.client = main_module.app.test_client()

    def tearDown(self):
        self._stop_any_session()
        session_manager.reset_capturer_cache()

    @staticmethod
    def _stop_any_session():
        if session_manager.is_session_active():
            session_manager.stop_session()


class RecordingsAreIsolatedTests(unittest.TestCase):
    """Fails loudly if the suite could ever write into the user's real recordings."""

    def test_the_recording_folders_are_not_the_real_ones(self):
        backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        for folder in (settings.TEST_DIRECTORY, settings.EVENTS_DIRECTORY, settings.TRANSCRIPTION_DIR):
            real = os.path.realpath(os.path.join(backend_dir, os.path.basename(folder)))
            self.assertNotEqual(os.path.realpath(folder), real)

    def test_the_recording_folders_live_under_the_suites_temporary_directory(self):
        data_dir = os.path.realpath(os.environ["EYENAV_DATA_DIR"])
        self.assertTrue(os.path.basename(data_dir).startswith("eyenav-test-recordings-"))
        for folder in (settings.TEST_DIRECTORY, settings.EVENTS_DIRECTORY, settings.TRANSCRIPTION_DIR):
            self.assertEqual(os.path.dirname(os.path.realpath(folder)), data_dir)


# Writes one session's three files in a separate Python whose default text
# encoding is not UTF-8, as on Windows (cp1252), and prints where they are.
# The capture hardware is not needed to write a transcription line.
_WRITE_RECORDING_IN_ANOTHER_ENCODING = r"""
import json, locale, sys
from unittest.mock import MagicMock
for name in ("vosk", "sounddevice", "pyautogui", "pyperclip"):
    sys.modules[name] = MagicMock()
encoding = locale.getpreferredencoding(False)
if encoding.lower().replace("-", "") == "utf8":
    print(json.dumps({"encoding": encoding}))
    sys.exit()
import event_model, interaction_logger, session_recorder, voice_control
text = "Caf\u00e9 \u2615 a\u00f1o"
session = session_recorder.create_session(text, "https://example.com/" + text, "es", "mouse_keyboard")
event = event_model.build_event("browser", "input", {"text": text, "xpath": "//input"})
interaction_logger.log_event(session, event)
interaction_logger.log_step(session, event)
voice_control._transcription_file = session.transcription_file
voice_control.log_transcription(text)
print(json.dumps({"encoding": encoding, "text": text,
                  "files": [session.test_file, session.events_file, session.transcription_file]}))
"""


class RecordingEncodingTests(unittest.TestCase):
    """
    Kraken reads a .feature as UTF-8. Written in the computer's default
    encoding instead, a page title or typed text with an emoji could not be
    written at all, and an accented letter was replayed as something else.
    """

    def _write_recording_in_another_encoding(self):
        backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        # A Latin-1 locale where there is one (macOS), else the C locale.
        # Windows ignores both and keeps its own non-UTF-8 default.
        for locale_name in ("en_US.ISO8859-1", "C"):
            env = dict(os.environ, LC_ALL=locale_name, PYTHONUTF8="0",
                       EYENAV_DATA_DIR=os.environ["EYENAV_DATA_DIR"])
            child = subprocess.run([sys.executable, "-c", _WRITE_RECORDING_IN_ANOTHER_ENCODING],
                                   cwd=backend_dir, env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(child.returncode, 0, child.stderr)
            result = json.loads(child.stdout.strip().splitlines()[-1])
            if "files" in result:
                return result
        self.skipTest("no locale with a default encoding other than UTF-8 on this computer")

    def test_the_recorded_files_are_utf8_whatever_the_default_encoding(self):
        result = self._write_recording_in_another_encoding()
        text = result["text"]
        feature_file, events_file, transcription_file = result["files"]

        feature = read(feature_file)
        self.assertIn(f'"{text}"', feature)
        self.assertIn(f'"https://example.com/{text}"', feature)
        self.assertIn(f'And I type "{text}" into field', feature)
        with open(events_file, encoding="utf-8") as f:
            self.assertEqual(json.loads(f.readline())["data"]["text"], text)
        self.assertIn(text, read(transcription_file))


class EventModelTests(unittest.TestCase):
    def test_resize_is_a_browser_event(self):
        event = event_model.build_event("browser", "resize", {"width": 1024, "height": 768})
        self.assertEqual(event.type, "resize")

    def test_resize_is_not_a_voice_event(self):
        with self.assertRaises(event_model.InvalidEventError):
            event_model.validate("voice", "resize", {})


class FeatureWriterTests(unittest.TestCase):
    def test_click_scrolls_to_and_clicks_the_same_xpath(self):
        step = feature_writer.to_gherkin_step(click_event(xpath='//*[@id="a"]'))
        self.assertEqual(
            step,
            '\tAnd I scroll until I can see the element with xpath "//*[@id=\\"a\\"]"\n'
            '\tAnd I click on tag with xpath "//*[@id=\\"a\\"]"',
        )

    def test_a_click_is_located_by_its_xpath_alone(self):
        # One locator per click: an href or id the event may still carry
        # (an older extension sends them) is not a second one the step depends on.
        step = feature_writer.to_gherkin_step(click_event(href="http://x", id="go", xpath='//a[@href="http://x"]'))
        self.assertEqual(step.split("\n"), [
            '\tAnd I scroll until I can see the element with xpath "//a[@href=\\"http://x\\"]"',
            '\tAnd I click on tag with xpath "//a[@href=\\"http://x\\"]"',
        ])
        self.assertIsNone(feature_writer.to_gherkin_step(click_event(href="http://x", id="go")))

    def test_a_click_that_landed_off_center_is_replayed_at_that_point(self):
        step = feature_writer.to_gherkin_step(click_event(xpath='//*[@id="banner"]', offset_x=-320, offset_y=85))
        self.assertEqual(step.split("\n"), [
            '\tAnd I scroll until I can see the element with xpath "//*[@id=\\"banner\\"]"',
            '\tAnd I click on tag with xpath "//*[@id=\\"banner\\"]" at -320,85 from its center',
        ])
        shadow = feature_writer.to_gherkin_step(click_event(shadow_selector="div.banner", offset_x=0, offset_y=-12))
        self.assertEqual(shadow.split("\n")[1], '\tAnd I click on tag with shadow selector "div.banner" at 0,-12 from its center')

    def test_a_click_with_half_an_offset_is_replayed_at_the_center(self):
        step = feature_writer.to_gherkin_step(click_event(xpath="//section", offset_x=10, offset_y=None))
        self.assertEqual(step.split("\n")[1], '\tAnd I click on tag with xpath "//section"')

    def test_click_inside_a_shadow_root_scrolls_and_clicks_by_its_shadow_selector(self):
        step = feature_writer.to_gherkin_step(click_event(shadow_selector='button[data-testid="uc-accept-all-button"]'))
        self.assertEqual(step.split("\n"), [
            '\tAnd I scroll until I can see the element with shadow selector "button[data-testid=\\"uc-accept-all-button\\"]"',
            '\tAnd I click on tag with shadow selector "button[data-testid=\\"uc-accept-all-button\\"]"',
        ])

    def test_click_without_any_target_is_skipped(self):
        self.assertIsNone(feature_writer.to_gherkin_step(click_event()))

    def test_tab_switches_and_closes_become_their_steps(self):
        tab = lambda **data: event_model.build_event("browser", "tab", data)
        self.assertEqual(feature_writer.to_gherkin_step(tab(action="switch", tab=1)), "\tAnd I switch to tab 1")
        self.assertEqual(feature_writer.to_gherkin_step(tab(action="close", tab=2)), "\tAnd I close tab 2")
        for bad in ({"action": "open", "tab": 2}, {"action": "close", "tab": "2"}, {"action": "close", "tab": True}, {"action": "switch"}):
            self.assertIsNone(feature_writer.to_gherkin_step(tab(**bad)), bad)

    def test_a_named_click_keeps_its_offset_and_shadow_selector(self):
        click = lambda **data: event_model.build_event("browser", "click", data)
        self.assertEqual(feature_writer.to_gherkin_step(click(xpath="//section", offset_x=-30, offset_y=4, role="element", name="Banner")),
                         '\tAnd I scroll until I can see the element with xpath "//section"\n'
                         '\tAnd I click on element "Banner" with xpath "//section" at -30,4 from its center')
        self.assertEqual(feature_writer.to_gherkin_step(click(shadow_selector='button[data-testid="ok"]', role="button", name="Accept")),
                         '\tAnd I scroll until I can see the element with shadow selector "button[data-testid=\\"ok\\"]"\n'
                         '\tAnd I click on button "Accept" with shadow selector "button[data-testid=\\"ok\\"]"')

    def test_an_address_becomes_its_check(self):
        event = lambda **data: event_model.build_event("browser", "address", data)
        self.assertEqual(feature_writer.to_gherkin_step(event(url='https://example.com/a?q="x"')),
                         '\tAnd the page address is "https://example.com/a?q=\\"x\\""')
        for bad in ({}, {"url": ""}, {"url": 5}):
            self.assertIsNone(feature_writer.to_gherkin_step(event(**bad)), bad)

    def test_escape_reload_and_typed_addresses_become_their_steps(self):
        event = lambda kind, **data: event_model.build_event("browser", kind, data)
        self.assertEqual(feature_writer.to_gherkin_step(event("escape")), "\tAnd I press escape")
        self.assertEqual(feature_writer.to_gherkin_step(event("reload")), "\tAnd I reload the page")
        self.assertEqual(feature_writer.to_gherkin_step(event("navigate", url="https://example.com/a")),
                         '\tAnd I navigate to page "https://example.com/a"')
        for bad in ({}, {"url": ""}, {"url": 5}):
            self.assertIsNone(feature_writer.to_gherkin_step(event("navigate", **bad)), bad)

    def test_resize_reuses_the_viewport_step_text(self):
        event = event_model.build_event("browser", "resize", {"width": 1024, "height": 768})
        self.assertEqual(feature_writer.to_gherkin_step(event), "\tAnd I set the viewport to 1024x768")

    def test_resize_missing_a_dimension_is_skipped(self):
        event = event_model.build_event("browser", "resize", {"width": 1024})
        self.assertIsNone(feature_writer.to_gherkin_step(event))


class RouteTests(RecordingTestCase):
    def start(self, mode="mouse_keyboard", name="P"):
        return self.client.post("/start", json={"pageName": name, "pageUrl": "http://x", "captureMode": mode})

    def test_start_while_running_is_a_409_naming_the_active_mode(self):
        self.assertEqual(self.start().status_code, 200)
        response = self.start(name="Other")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json()["activeCaptureMode"], "mouse_keyboard")
        # the rejected request must not disturb the running session
        status = self.client.get("/status").get_json()
        self.assertTrue(status["sessionActive"])

    def test_other_start_failures_stay_400(self):
        response = self.start(mode="bogus")
        self.assertEqual(response.status_code, 400)
        self.assertNotIn("activeCaptureMode", response.get_json())

    def test_status_is_derived_from_a_single_snapshot(self):
        self.start()
        real = session_manager._snapshot_active_session
        calls = []

        def counting():
            calls.append(1)
            return real()

        with patch.object(session_manager, "_snapshot_active_session", counting):
            body = self.client.get("/status").get_json()
        self.assertEqual(len(calls), 1)
        self.assertEqual((body["sessionActive"], body["captureMode"]), (True, "mouse_keyboard"))

    def test_status_never_reports_active_without_a_mode(self):
        # What a /stop landing between several separate reads would produce.
        self.start()
        real = session_manager._snapshot_active_session
        reads = {"n": 0}

        def flaky():
            reads["n"] += 1
            return real() if reads["n"] == 1 else None

        with patch.object(session_manager, "_snapshot_active_session", flaky):
            body = self.client.get("/status").get_json()
        self.assertEqual((body["sessionActive"], body["captureMode"]), (True, "mouse_keyboard"))

    def test_status_after_stop_reports_the_stopped_sessions_errors(self):
        self.start()
        session_manager._active_session.add_error("boom")
        self.client.post("/stop")
        body = self.client.get("/status").get_json()
        self.assertEqual((body["sessionActive"], body["hasErrors"], body["errors"]), (False, True, ["boom"]))

    def test_new_clean_session_does_not_inherit_previous_errors(self):
        self.start()
        session_manager._active_session.add_error("old")
        self.client.post("/stop")
        self.start(name="Clean")
        self.assertFalse(self.client.get("/status").get_json()["hasErrors"])

    def test_viewport_info_lands_in_the_feature_file(self):
        self.start()
        session = session_manager._active_session
        self.assertEqual(self.client.post("/viewport-info", json={"width": 1024, "height": 768}).status_code, 200)
        self.client.post("/stop")  # joins the logger, so the event is written by now
        self.assertIn("And I set the viewport to 1024x768", read(session.test_file))

    def test_viewport_info_ignores_malformed_dimensions(self):
        self.start()
        session = session_manager._active_session
        response = self.client.post("/viewport-info", json={"width": [1024], "height": 768})
        self.assertEqual(response.status_code, 200)
        self.client.post("/stop")
        self.assertNotIn("And I set the viewport", read(session.test_file))

    def test_viewport_info_with_no_session_is_a_noop(self):
        response = self.client.post("/viewport-info", json={"width": 1024, "height": 768})
        self.assertEqual(response.status_code, 200)

    def test_non_object_bodies_are_rejected_on_every_post_route(self):
        for route in ("/start", "/tag-info", "/input-info", "/viewport-info"):
            response = self.client.post(route, data="[1]", content_type="application/json")
            self.assertEqual(response.status_code, 400, route)

    def test_click_and_resize_are_recorded_in_order(self):
        self.start()
        session = session_manager._active_session
        self.client.post("/tag-info", json={"xpath": '//*[@id="submit"]'})
        self.client.post("/viewport-info", json={"width": 900, "height": 500})
        self.client.post("/stop")
        steps = [line.strip() for line in read(session.test_file).splitlines() if line.strip()]
        scroll = next(i for i, s in enumerate(steps) if s.startswith("And I scroll until"))
        click = next(i for i, s in enumerate(steps) if s.startswith("And I click on tag with xpath"))
        resize = next(i for i, s in enumerate(steps) if s == "And I set the viewport to 900x500")
        self.assertLess(scroll, click)
        self.assertLess(click, resize)

    def test_where_a_click_landed_is_recorded_only_as_a_valid_pair(self):
        self.start()
        session = session_manager._active_session
        self.client.post("/tag-info", json={"tagName": "section", "xpath": "//section", "offsetX": -320, "offsetY": 85})
        for bad in ({"offsetX": True, "offsetY": 3}, {"offsetX": "left", "offsetY": 3}, {"offsetX": 5},
                    {"offsetX": 1e300, "offsetY": 3}):
            self.client.post("/tag-info", json={"tagName": "div", "xpath": "//div", **bad})
        self.client.post("/stop")
        clicks = [line.strip() for line in read(session.test_file).splitlines() if "I click on tag" in line]
        self.assertEqual(clicks, ['And I click on tag with xpath "//section" at -320,85 from its center']
                         + ['And I click on tag with xpath "//div"'] * 4)

    def test_tab_steps_are_recorded_and_bad_ones_refused(self):
        self.start()
        session = session_manager._active_session
        self.assertEqual(self.client.post("/tab-info", json={"action": "close", "tab": 2}).status_code, 200)
        self.assertEqual(self.client.post("/tab-info", json={"action": "switch", "tab": 1}).status_code, 200)
        for bad in ({"action": "open", "tab": 1}, {"action": "close", "tab": 0}, {"action": "close", "tab": "2"},
                    {"action": "close", "tab": True}, {"action": "close", "tab": 1001}, {"action": "close"}):
            self.assertEqual(self.client.post("/tab-info", json=bad).status_code, 400, bad)
        self.client.post("/stop")
        steps = [line.strip() for line in read(session.test_file).splitlines() if "tab " in line]
        self.assertEqual(steps, ["And I close tab 2", "And I switch to tab 1"])

    def test_escape_reload_and_typed_addresses_are_recorded_in_eye_voice_mode_too(self):
        # No voice command does any of them, so there is nothing to record twice.
        with patch.object(session_manager, "get_active_capture_mode", return_value="eye_voice"), \
                patch.object(event_bus, "publish") as publish:
            self.client.post("/key-info", json={"key": "Escape"})
            self.client.post("/page-info", json={"action": "reload"})
            self.client.post("/page-info", json={"action": "navigate", "url": "https://example.com/"})
            self.client.post("/address-info", json={"url": "https://example.com/"})
            self.assertEqual([c.args[1] for c in publish.call_args_list], ["escape", "reload", "navigate", "address"])

    def test_tab_steps_are_recorded_in_eye_voice_mode_too(self):
        # No voice command switches or closes a tab, so there is nothing to record twice.
        with patch.object(session_manager, "get_active_capture_mode", return_value="eye_voice"), \
                patch.object(event_bus, "publish") as publish:
            self.client.post("/tab-info", json={"action": "close", "tab": 2})
            publish.assert_called_once()

    def test_a_click_inside_a_shadow_root_is_recorded_by_its_shadow_selector(self):
        self.start()
        session = session_manager._active_session
        self.client.post("/tag-info", json={"tagName": "button", "shadowSelector": 'button[data-testid="ok"]',
                                            "xpath": None})
        self.client.post("/stop")
        self.assertIn('And I click on tag with shadow selector "button[data-testid=\\"ok\\"]"', read(session.test_file))

    def test_input_is_dropped_in_eye_voice_mode_but_clicks_are_not(self):
        # eye_voice dictation, "enter", "back" and "forward" are already
        # recorded as voice events; the browser's own copy would duplicate them.
        with patch.object(session_manager, "get_active_capture_mode", return_value="eye_voice"), \
                patch.object(event_bus, "publish") as publish:
            self.client.post("/input-info", json={"text": "hi", "xpath": "//input"})
            self.client.post("/key-info", json={"key": "Enter"})
            self.client.post("/history-info", json={"direction": "back"})
            publish.assert_not_called()
            self.client.post("/tag-info", json={"xpath": "//a"})
            publish.assert_called_once()


class SessionLifecycleTests(RecordingTestCase):
    def fake_capturers(self, release):
        return {
            "eye_tracking": lambda: {"start": lambda s: threading.Thread(target=lambda: None), "stop": lambda: None},
            "voice_control": lambda: {
                "start": lambda s: threading.Thread(target=release.wait, daemon=True),
                "stop": lambda: None,
            },
        }

    def test_a_failed_stop_leaves_a_session_that_still_records_and_can_be_stopped_again(self):
        release = threading.Event()
        with patch.dict(session_manager.CAPTURER_FACTORIES, self.fake_capturers(release)), \
                patch.object(session_manager, "THREAD_JOIN_TIMEOUT_SECONDS", 0.3):
            session_manager.reset_capturer_cache()
            session = session_manager.start_session("P", "http://x", "en-us", "eye_voice")

            with self.assertRaises(session_manager.SessionStopError):
                session_manager.stop_session()

            logger_thread = session_manager._active_threads[session_manager.INTERACTION_LOGGER]
            self.assertTrue(session_manager.is_session_active())
            self.assertTrue(logger_thread.is_alive())
            self.assertTrue(event_bus._queue.empty(), "a failed stop must not leave a stop sentinel behind")

            # A click is written once the next event shows it isn't the first of a double click.
            event_bus.publish("browser", "click", {"selector": None, "xpath": "//still"})
            event_bus.publish("browser", "enter", {})
            self.assertTrue(wait_for(lambda: 'click on tag with xpath "//still"' in read(session.test_file)
                                     and "I hit enter" in read(session.test_file)))

            release.set()
            session_manager.stop_session()
            self.assertFalse(session_manager.is_session_active())
            self.assertFalse(logger_thread.is_alive())

    def test_a_new_session_ignores_a_stale_stop_sentinel(self):
        event_bus.stop()  # left behind by an earlier stop
        session = session_manager.start_session("P", "http://x", "en-us", "mouse_keyboard")
        event_bus.publish("browser", "click", {"selector": None, "xpath": "//after"})
        session_manager.stop_session()
        self.assertIn('click on tag with xpath "//after"', read(session.test_file))

    def test_a_new_session_does_not_inherit_events_nobody_consumed(self):
        event_bus.publish("browser", "click", {"selector": None, "xpath": "//orphan"})
        session = session_manager.start_session("P", "http://x", "en-us", "mouse_keyboard")
        session_manager.stop_session()
        self.assertNotIn("orphan", read(session.test_file))

    def test_already_running_error_carries_the_mode_and_is_a_start_error(self):
        session_manager.start_session("P", "http://x", "en-us", "mouse_keyboard")
        with self.assertRaises(session_manager.SessionAlreadyRunningError) as caught:
            session_manager.start_session("P2", "http://y", "en-us", "mouse_keyboard")
        self.assertEqual(caught.exception.active_capture_mode, "mouse_keyboard")
        self.assertIsInstance(caught.exception, session_manager.SessionStartError)


if __name__ == "__main__":
    unittest.main()
