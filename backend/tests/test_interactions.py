"""
Run from backend/:  venv/bin/python3 -m unittest discover -s tests -t .

The interactions beyond click, typing and resize that the browser reports:
choosing an option in a <select>, scrolling (the page or one element), and
dragging one element onto another. Each travels as its own event type, becomes
one Gherkin step, and is replayed by a matching step definition.
"""
import json
import os
import unittest
from unittest.mock import patch
import time
import threading

import event_bus
import event_model
import interaction_logger
import feature_writer
import session_manager
from tests.test_recording_pipeline import RecordingTestCase, read


def browser_event(event_type, **data):
    return event_model.build_event("browser", event_type, data)


class EventTypeTests(unittest.TestCase):
    def test_the_new_interactions_are_browser_events(self):
        for event_type in ("select", "scroll", "drag"):
            self.assertEqual(event_model.build_event("browser", event_type, {}).type, event_type)

    def test_they_are_not_voice_events(self):
        for event_type in ("select", "scroll", "drag"):
            with self.assertRaises(event_model.InvalidEventError):
                event_model.validate("voice", event_type, {})


class SelectStepTests(unittest.TestCase):
    def test_a_choice_becomes_a_select_step(self):
        step = feature_writer.to_gherkin_step(browser_event("select", text="Colombia", id="country", xpath='//*[@id="country"]'))
        self.assertEqual(step, '\tAnd I select "Colombia" in the dropdown with xpath "//*[@id=\\"country\\"]"')

    def test_the_option_text_is_escaped(self):
        step = feature_writer.to_gherkin_step(browser_event("select", text='Say "hi"', xpath="//select"))
        self.assertIn('I select "Say \\"hi\\"" in', step)

    def test_an_empty_option_text_is_still_a_choice(self):
        # a blank first option ("-- choose --" rendered empty) is a real option
        step = feature_writer.to_gherkin_step(browser_event("select", text="", xpath="//select"))
        self.assertEqual(step, '\tAnd I select "" in the dropdown with xpath "//select"')

    def test_without_the_text_or_the_element_there_is_nothing_to_replay(self):
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("select", text=None, xpath="//select")))
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("select", text="A", xpath=None)))


class ScrollStepTests(unittest.TestCase):
    def test_a_page_scroll_has_no_element(self):
        step = feature_writer.to_gherkin_step(browser_event("scroll", x=0, y=1200, xpath=None))
        self.assertEqual(step, "\tAnd I scroll the page to 0,1200")

    def test_an_element_scroll_names_the_element(self):
        step = feature_writer.to_gherkin_step(browser_event("scroll", x=0, y=300, xpath='//*[@id="list"]'))
        self.assertEqual(step, '\tAnd I scroll the element with xpath "//*[@id=\\"list\\"]" to 0,300')

    def test_a_negative_offset_is_kept(self):
        # right-to-left pages scroll to negative x
        step = feature_writer.to_gherkin_step(browser_event("scroll", x=-250, y=0, xpath=None))
        self.assertEqual(step, "\tAnd I scroll the page to -250,0")

    def test_a_missing_offset_is_skipped(self):
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("scroll", x=None, y=5, xpath=None)))
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("scroll", x=5, y=None, xpath=None)))


class DragStepTests(unittest.TestCase):
    def test_a_drop_names_both_elements(self):
        step = feature_writer.to_gherkin_step(browser_event("drag", source_xpath="//li[1]", target_xpath="//li[3]"))
        self.assertEqual(
            step,
            '\tAnd I drag the element with xpath "//li[1]" onto the element with xpath "//li[3]"',
        )

    def test_it_needs_both_ends(self):
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("drag", source_xpath="//li[1]", target_xpath=None)))
        self.assertIsNone(feature_writer.to_gherkin_step(browser_event("drag", source_xpath="", target_xpath="//li[3]")))


class InteractionRouteTests(RecordingTestCase):
    def setUp(self):
        super().setUp()
        self.client.post("/start", json={"pageName": "P", "pageUrl": "http://x", "captureMode": "mouse_keyboard"})
        self.session = session_manager._active_session

    def recorded_steps(self):
        self.client.post("/stop")  # joins the logger, so every event is already written
        return [line.strip() for line in read(self.session.test_file).splitlines() if line.strip().startswith("And")]

    def logged_events(self):
        """Event types in the raw events log (the file is only created by the first event)."""
        self.client.post("/stop")
        if not os.path.exists(self.session.events_file):
            return []
        return [json.loads(line)["type"] for line in read(self.session.events_file).splitlines() if line.strip()]

    def test_a_select_is_recorded(self):
        response = self.client.post("/select-info", json={"text": "Colombia", "id": "c", "xpath": "//select"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.recorded_steps(), ['And I select "Colombia" in the dropdown with xpath "//select"'])

    def test_a_page_scroll_and_an_element_scroll_are_recorded(self):
        self.client.post("/scroll-info", json={"x": 0, "y": 900, "xpath": None})
        self.client.post("/scroll-info", json={"x": 0, "y": 40, "xpath": "//div[2]"})
        self.assertEqual(self.recorded_steps(), [
            "And I scroll the page to 0,900",
            'And I scroll the element with xpath "//div[2]" to 0,40',
        ])

    def test_typed_text_then_enter_is_recorded_in_that_order(self):
        self.client.post("/input-info", json={"text": "hola", "xpath": '//input[@name="q"]'})
        response = self.client.post("/key-info", json={"key": "Enter"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.recorded_steps(), [
            'And I type "hola" into field with xpath "//input[@name=\\"q\\"]"',
            "And I hit enter",
        ])

    def test_escape_is_recorded_after_the_text_typed_before_it(self):
        self.client.post("/input-info", json={"text": "Ing", "xpath": '//input[@name="q"]'})
        response = self.client.post("/key-info", json={"key": "Escape"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.recorded_steps(), [
            'And I type "Ing" into field with xpath "//input[@name=\\"q\\"]"',
            "And I press escape",
        ])

    def test_keys_other_than_enter_and_escape_are_refused(self):
        for body in ({"key": "a"}, {"key": "Tab"}, {"key": ["Enter"]}, {}):
            self.assertEqual(self.client.post("/key-info", json=body).status_code, 400, body)
        self.assertEqual(self.recorded_steps(), [])

    def test_a_reload_and_an_address_typed_in_the_address_bar_are_recorded(self):
        self.assertEqual(self.client.post("/page-info", json={"action": "reload"}).status_code, 200)
        url = 'https://example.com/buscar?q=ingenier%C3%ADa&orden=1#resultados'
        self.assertEqual(self.client.post("/page-info", json={"action": "navigate", "url": url}).status_code, 200)
        self.assertEqual(self.recorded_steps(), [
            "And I reload the page",
            f'And I navigate to page "{url}"',
        ])

    def test_clicks_fields_and_dropdowns_are_named_as_a_person_would_call_them(self):
        self.client.post("/tag-info", json={"tagName": "a", "xpath": '//a[@href="/2"]', "role": "link", "name": "Second page"})
        self.client.post("/input-info", json={"text": "ana", "xpath": '//*[@id="email"]', "role": "field", "name": "Email"})
        self.client.post("/select-info", json={"text": "Colombia", "xpath": "//select", "role": "dropdown", "name": 'Country "of birth"'})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on link "Second page" with xpath "//a[@href=\\"/2\\"]"',
            'And I type "ana" into field "Email" with xpath "//*[@id=\\"email\\"]"',
            'And I select "Colombia" in dropdown "Country \\"of birth\\"" with xpath "//select"',
        ])

    def test_a_description_without_a_name_or_with_an_unknown_role_leaves_the_step_as_it_was(self):
        self.client.post("/tag-info", json={"tagName": "div", "xpath": "//div", "role": "element", "name": ""})
        self.client.post("/tag-info", json={"tagName": "a", "xpath": "//a", "role": "with xpath", "name": "x"})
        self.client.post("/input-info", json={"text": "hola", "xpath": "//input", "role": ["field"], "name": "Name"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on tag with xpath "//div"',
            'And I click on tag with xpath "//a"',
            'And I type "hola" into field with xpath "//input"',
        ])

    def test_a_long_name_is_cut_and_kept_on_one_line(self):
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button", "role": "button",
                                            "name": "Send\n   now " + "x" * 200})
        step = self.steps_without_scrolls()[0]
        self.assertTrue(step.startswith('And I click on button "Send now xxx'), step)
        self.assertEqual(len(step.split('"')[1]), 100)

    def test_a_double_click_and_the_click_it_began_with_are_one_step(self):
        self.client.post("/tag-info", json={"tagName": "li", "xpath": "//li[1]", "role": "element", "name": "Report"})
        self.client.post("/tag-info", json={"tagName": "li", "xpath": "//li[1]", "role": "element", "name": "Report", "double": True})
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I double click on element "Report" with xpath "//li[1]"',
            'And I click on tag with xpath "//button"',
        ])

    def test_a_double_click_whose_second_click_landed_elsewhere_is_a_click_there(self):
        # Measured in Chromium: "Edit" becomes "Save" on its first click; the
        # second lands on "Save" (detail 2), and the dblclick too. Save got one
        # click: a double click there would press it twice in the replay.
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button[1]", "role": "button", "name": "Edit"})
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button[2]", "role": "button", "name": "Save",
                                            "double": True})
        self.client.post("/tag-info", json={"tagName": "li", "xpath": "//li", "double": True, "offsetX": 5, "offsetY": -2})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on button "Edit" with xpath "//button[1]"',
            'And I click on button "Save" with xpath "//button[2]"',
            'And I click on tag with xpath "//li" at 5,-2 from its center',
        ])

    def test_a_click_is_written_before_what_comes_after_it_and_when_the_session_stops(self):
        self.client.post("/tag-info", json={"tagName": "a", "xpath": "//a"})
        self.client.post("/address-info", json={"url": "https://example.com/next"})
        self.client.post("/tag-info", json={"tagName": "input", "xpath": "//input"})
        self.client.post("/key-info", json={"key": "Enter"})
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on tag with xpath "//a"',
            'And the page address is "https://example.com/next"',
            'And I click on tag with xpath "//input"',
            "And I hit enter",
            'And I click on tag with xpath "//button"',
        ])

    def test_only_true_makes_a_double_click(self):
        for value in ("true", 1, None):
            self.client.post("/tag-info", json={"tagName": "a", "xpath": "//a", "double": value})
        self.assertEqual(self.steps_without_scrolls(), ['And I click on tag with xpath "//a"'] * 3)

    def steps_without_scrolls(self):
        """The recorded steps without the scroll each click is written with."""
        return [step for step in self.recorded_steps() if "I scroll until I can see" not in step]

    def test_the_address_a_page_went_to_is_checked_after_the_step_that_took_it_there(self):
        self.client.post("/tag-info", json={"tagName": "a", "xpath": '//a[@href="/results"]'})
        self.assertEqual(self.client.post("/address-info", json={"url": "https://example.com/results?q=a"}).status_code, 200)
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on tag with xpath "//a[@href=\\"/results\\"]"',
            'And the page address is "https://example.com/results?q=a"',
            'And I click on tag with xpath "//button"',
        ])

    def test_of_addresses_in_a_row_only_where_the_page_ended_up_is_checked(self):
        # A page that moves on by itself (a script's redirect, a single-page
        # app adding to its address): the replay may not stop at the first.
        self.client.post("/tag-info", json={"tagName": "a", "xpath": "//a"})
        for url in ("https://example.com/login", "https://example.com/home", "https://example.com/home?tab=1"):
            self.client.post("/address-info", json={"url": url})
        self.client.post("/tag-info", json={"tagName": "button", "xpath": "//button"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on tag with xpath "//a"',
            'And the page address is "https://example.com/home?tab=1"',
            'And I click on tag with xpath "//button"',
        ])

    def test_the_last_address_is_checked_when_the_session_stops(self):
        self.client.post("/tag-info", json={"tagName": "a", "xpath": "//a"})
        self.client.post("/address-info", json={"url": "https://example.com/end"})
        self.assertEqual(self.steps_without_scrolls(), [
            'And I click on tag with xpath "//a"',
            'And the page address is "https://example.com/end"',
        ])

    def test_an_address_that_is_not_a_web_address_is_refused(self):
        for body in ({}, {"url": ["https://x.com"]}, {"url": "javascript:alert(1)"}, {"url": "chrome://settings"},
                     {"url": "https://x.com/" + "a" * 5000}):
            self.assertEqual(self.client.post("/address-info", json=body).status_code, 400, str(body)[:80])
        self.assertEqual(self.recorded_steps(), [])

    def test_a_page_step_without_a_valid_action_or_address_is_refused(self):
        for body in ({"action": "open"}, {}, {"action": "navigate"}, {"action": "navigate", "url": ["https://x.com"]},
                     {"action": "navigate", "url": "javascript:alert(1)"}, {"action": "navigate", "url": "chrome://settings"},
                     {"action": "navigate", "url": "https://x.com/" + "a" * 5000}):
            self.assertEqual(self.client.post("/page-info", json=body).status_code, 400, str(body)[:80])
        self.assertEqual(self.recorded_steps(), [])

    def test_the_browsers_back_and_forward_are_recorded(self):
        for direction in ("back", "back", "forward"):
            self.assertEqual(self.client.post("/history-info", json={"direction": direction}).status_code, 200)
        self.assertEqual(self.recorded_steps(), ["And I go back", "And I go back", "And I go forward"])

    def test_a_history_move_without_a_valid_direction_is_refused(self):
        for body in ({"direction": "up"}, {"direction": ["back"]}, {}):
            self.assertEqual(self.client.post("/history-info", json=body).status_code, 400, body)
        self.assertEqual(self.recorded_steps(), [])

    def test_a_drag_is_recorded(self):
        self.client.post("/drag-info", json={"sourceXpath": "//li[1]", "targetXpath": "//li[2]"})
        self.assertEqual(self.recorded_steps(), [
            'And I drag the element with xpath "//li[1]" onto the element with xpath "//li[2]"',
        ])

    def test_a_malformed_select_is_ignored_not_crashed_on(self):
        for body in ({"text": ["Colombia"], "xpath": "//select"}, {"text": "A", "xpath": 7},
                     {"text": "A"}, {"xpath": "//select"}, {}):
            self.assertEqual(self.client.post("/select-info", json=body).status_code, 200, body)
        self.assertEqual(self.recorded_steps(), [])
        self.assertEqual(self.logged_events(), [])

    def test_malformed_scroll_offsets_are_ignored(self):
        for body in ({"x": "far", "y": 1}, {"x": 0, "y": [5]}, {"x": True, "y": 1}, {"x": 0},
                     {"x": 0, "y": float("inf")}, {"x": 0, "y": 10 ** 12}, {}):
            self.assertEqual(self.client.post("/scroll-info", json=body).status_code, 200, body)
        self.assertEqual(self.recorded_steps(), [])
        self.assertEqual(self.logged_events(), [])

    def test_a_scroll_with_a_malformed_xpath_is_not_recorded_as_a_page_scroll(self):
        # an xpath that is present but unusable must not turn into "scroll the page"
        for xpath in (["//div"], 5, {"a": 1}):
            self.client.post("/scroll-info", json={"x": 0, "y": 10, "xpath": xpath})
        self.assertEqual(self.recorded_steps(), [])
        self.assertEqual(self.logged_events(), [])

    def test_a_malformed_drag_is_ignored(self):
        for body in ({"sourceXpath": ["//li"], "targetXpath": "//li[2]"}, {"sourceXpath": "//li"}, {}):
            self.assertEqual(self.client.post("/drag-info", json=body).status_code, 200, body)
        self.assertEqual(self.recorded_steps(), [])
        self.assertEqual(self.logged_events(), [])

    def test_whole_number_strings_and_floats_are_accepted_as_offsets(self):
        self.client.post("/scroll-info", json={"x": "12", "y": 340.7})
        self.assertEqual(self.recorded_steps(), ["And I scroll the page to 12,340"])

    def test_nothing_is_recorded_outside_a_session(self):
        self.client.post("/stop")
        for route, body in (("/select-info", {"text": "A", "xpath": "//select"}),
                            ("/scroll-info", {"x": 0, "y": 1}),
                            ("/drag-info", {"sourceXpath": "//a", "targetXpath": "//b"})):
            self.assertEqual(self.client.post(route, json=body).status_code, 200, route)
        self.assertNotIn("And I", read(self.session.test_file))

    def test_non_object_bodies_are_rejected(self):
        for route in ("/select-info", "/scroll-info", "/drag-info"):
            self.assertEqual(self.client.post(route, data="[1]", content_type="application/json").status_code, 400, route)

    def test_a_long_option_text_is_cut_like_any_other_field(self):
        # under the request size limit, over the per-field one
        self.client.post("/select-info", json={"text": "A" * 10_000, "xpath": "//select"})
        step = self.recorded_steps()[0]
        self.assertIn("A" * 4096, step)
        self.assertNotIn("A" * 4097, step)

    def test_a_request_over_the_size_limit_is_refused(self):
        response = self.client.post("/select-info", json={"text": "A" * 100_000, "xpath": "//select"})
        self.assertEqual(response.status_code, 413)
        self.assertEqual(self.recorded_steps(), [])

    def test_interactions_keep_the_order_they_were_reported_in(self):
        self.client.post("/tag-info", json={"xpath": '//*[@id="open"]'})
        self.client.post("/select-info", json={"text": "B", "xpath": "//select"})
        self.client.post("/scroll-info", json={"x": 0, "y": 500})
        self.client.post("/drag-info", json={"sourceXpath": "//li[1]", "targetXpath": "//li[2]"})
        steps = self.recorded_steps()
        kinds = ["scroll until" if "scroll until" in s else s.split()[2] for s in steps]
        self.assertEqual(kinds, ["scroll until", "click", "select", "scroll", "drag"])


if __name__ == "__main__":
    unittest.main()


class VoiceEchoTests(unittest.TestCase):
    """In "all" mode a voice "enter"/"back"/"forward" presses the browser's key, which the page reports too."""

    def event(self, source, event_type, seconds):
        return event_model.Event(source=source, type=event_type, data={},
                                 timestamp=f"2026-11-04T10:00:{seconds:02d}+00:00")

    def test_the_pages_report_right_after_the_same_voice_command_is_skipped(self):
        seen = {}
        self.assertFalse(interaction_logger.is_voice_echo(self.event("voice", "back", 0), seen))
        self.assertTrue(interaction_logger.is_voice_echo(self.event("browser", "back", 1), seen))

    def test_a_later_or_different_browser_move_is_kept(self):
        seen = {}
        interaction_logger.is_voice_echo(self.event("voice", "back", 0), seen)
        self.assertFalse(interaction_logger.is_voice_echo(self.event("browser", "forward", 1), seen))
        self.assertFalse(interaction_logger.is_voice_echo(self.event("browser", "back", 10), seen))

    def test_a_dictation_absorbs_one_report_of_its_text_whenever_it_comes(self):
        seen = {}
        interaction_logger.is_voice_echo(event_model.Event("voice", "input", {"text": "hola"}, "2026-11-04T10:00:00+00:00"), seen)
        later = lambda text: event_model.Event("browser", "input", {"text": text}, "2026-11-04T10:05:00+00:00")
        self.assertFalse(interaction_logger.is_voice_echo(later("adios"), seen))   # another text: typed by hand
        self.assertTrue(interaction_logger.is_voice_echo(later("hola"), seen))     # the field left minutes later
        self.assertFalse(interaction_logger.is_voice_echo(later("hola"), seen))    # only once

    def test_browser_events_with_no_voice_command_are_kept(self):
        for event_type in ("enter", "back", "click"):
            self.assertFalse(interaction_logger.is_voice_echo(self.event("browser", event_type, 0), {}))


class AllModeVoiceEchoTests(RecordingTestCase):
    """
    The whole path in "all" mode: voice_control publishes its command the way
    it does, the page's own report of it arrives through its HTTP route, and
    the .feature is read back.
    """

    def setUp(self):
        super().setUp()
        idle = {"start": lambda s: threading.Thread(target=lambda: None), "stop": lambda: None}
        self.capturers = patch.dict(session_manager.CAPTURER_FACTORIES,
                                    {"eye_tracking": lambda: idle, "voice_control": lambda: idle})
        self.capturers.start()
        session_manager.reset_capturer_cache()
        self.session = session_manager.start_session("P", "http://x", "es", "all")

    def tearDown(self):
        super().tearDown()
        self.capturers.stop()

    def recorded_steps(self):
        session_manager.stop_session()  # joins the logger, so every event is already written
        return [line.strip() for line in read(self.session.test_file).splitlines() if line.strip().startswith("And")]

    def test_saying_back_is_recorded_once(self):
        event_bus.publish("voice", "back", {})                                   # "atrás": presses Cmd+[ ...
        self.client.post("/history-info", json={"direction": "back"})            # ... which the page reports
        self.assertEqual(self.recorded_steps(), ["And I go back"])

    def test_dictating_then_saying_enter_is_recorded_once(self):
        event_bus.publish("voice", "input", {"text": "hola"})                   # "escribir hola enviar": pastes ...
        event_bus.publish("voice", "enter", {})                                  # ... and presses Enter
        self.client.post("/input-info", json={"text": "hola", "xpath": '//input[@name="q"]'})   # the page: the field's text,
        self.client.post("/key-info", json={"key": "Enter"})                     # then the key
        self.assertEqual(self.recorded_steps(), ['And I input "hola"', "And I hit enter"])

    def test_the_mouse_back_button_without_a_voice_command_is_recorded(self):
        self.client.post("/history-info", json={"direction": "back"})
        self.assertEqual(self.recorded_steps(), ["And I go back"])

    def test_a_back_well_after_the_voice_command_is_a_second_one(self):
        with patch.object(interaction_logger, "VOICE_ECHO_SECONDS", 0.2):
            event_bus.publish("voice", "back", {})
            time.sleep(0.5)
            self.client.post("/history-info", json={"direction": "back"})
            self.assertEqual(self.recorded_steps(), ["And I go back", "And I go back"])

