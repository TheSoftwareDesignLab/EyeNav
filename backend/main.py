import logging

from flask import Flask, jsonify, request
from flask_cors import CORS
import security
from websocket_server import start_websocket_server
import event_bus
import event_model
import session_manager
import session_recorder

# The backend's modules report through the logging module, one channel an
# operator can filter or redirect. This is the process entry point, so it's
# the one place that configures the root logger their loggers propagate to:
# INFO and above reach the console. What the user dictates or types is only
# logged at DEBUG.
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = Flask(__name__)
# CORS is limited to the extension's own origin (see security.py): allowing
# every origin would let any website the user visits preflight and then call
# /start, /stop and the capture routes on this loopback server.
# allow_private_network=True is still needed: Chrome's Private Network Access
# policy otherwise answers the extension's preflight with
# Access-Control-Allow-Private-Network: false.
CORS(app, origins=[security.EXTENSION_ORIGIN], allow_private_network=True)

# Every request this backend accepts is a few small JSON fields. Without a
# cap, a POST of any size would be parsed into memory and its text written
# twice, to the .jsonl and to the .feature, so any caller could fill the disk
# or memory.
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024

# Longest value kept for any single captured field (typed text, id, xpath,
# shadow selector). Comfortably above anything typed by hand into a form field; longer
# values are cut rather than rejected, so the step is still recorded.
MAX_FIELD_LENGTH = 4096


@app.errorhandler(413)
def _request_too_large(_error):
    # Flask's default is an HTML page, which the extension can't parse.
    return jsonify({"status": "Request body too large"}), 413


@app.before_request
def _reject_untrusted_callers():
    """
    CORS only stops a page from READING a response; a "simple" cross-origin
    request (a form POST, an <img> GET) still reaches the route and acts. So
    callers are rejected up front: a foreign Origin, or a Host header that
    isn't loopback (DNS rebinding).
    """
    if not security.is_local_host(request.host) or not security.is_trusted_origin(request.headers.get("Origin")):
        return jsonify({"status": "Forbidden"}), 403


def _require_json_object():
    """
    Parses the request body as JSON and returns it only if it's an object
    (dict) - not just "truthy". `if not data` alone lets a syntactically
    valid but non-object body (a JSON array, string, number, or boolean)
    through, and every route below immediately crashes on data.get(...)
    with an unhandled AttributeError (a 500 with a Python traceback)
    instead of the app's own 400 JSON error contract. An empty object ({})
    is a valid, non-None result here - it's falsy in Python but a perfectly
    parseable request with no fields set, which callers may legitimately
    reject on their own (e.g. /start requiring pageName/pageUrl) without
    this helper misreporting it as "not JSON", as an `if not data` check
    would.
    @return: the parsed dict, or None if the body isn't a JSON object
    """
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


def _json_object_or_400():
    """
    Wraps _require_json_object() with the 400 response every POST route below
    needs when the body isn't a JSON object, so that error's wording and
    status code live in one place instead of in a guard clause per route.
    @return: (data, None) on success, or (None, response) to return as-is
    """
    data = _require_json_object()
    if data is None:
        return None, (jsonify({"status": "Request body must be a JSON object"}), 400)
    return data, None


def _as_str(value):
    """
    Returns value if it's a string, else None. _require_json_object() only
    guarantees the BODY is an object - it says nothing about the individual
    field values inside it, and every route below eventually hands a field
    straight to code that assumes str (feature_writer.escape_gherkin_string's
    .replace(), or a `capture_mode not in ALLOWED_CAPTURE_MODES` set-membership
    test that needs its operand to be hashable). Coercing to None here lets
    those wrong-type values flow through the SAME "missing/invalid field"
    handling every route already has for a field that's simply absent,
    instead of crashing several calls deep with an unhandled 500.
    Also cut to MAX_FIELD_LENGTH, so no single field can blow up the files
    it ends up in.
    """
    return value[:MAX_FIELD_LENGTH] if isinstance(value, str) else None


# The roles a step names what it acts on with (describeElement in
# extension/locator.js), and the longest name it keeps.
ELEMENT_ROLES = {"button", "link", "field", "checkbox", "radio", "switch", "dropdown", "option", "tab",
                 "menuitem", "image", "label", "element"}
MAX_DESCRIPTION_NAME_LENGTH = 100


def _as_description(data):
    """
    What a step names the element it acts on with - its role and name, as
    content.js describes it - or an empty dict when it can't: an unknown
    role, or no name (the step then says only where the element is). The
    name is cut to MAX_DESCRIPTION_NAME_LENGTH and kept on one line.
    """
    role, name = _as_str(data.get('role')), _as_str(data.get('name'))
    if role not in ELEMENT_ROLES or not name:
        return {}
    name = " ".join(name.split())[:MAX_DESCRIPTION_NAME_LENGTH]
    return {"role": role, "name": name} if name else {}


# Largest offset accepted, in either direction: a scroll position (a
# right-to-left page scrolls to negative x) or where a click landed from its
# element's center. Real pages are far smaller; the cap only keeps a hostile
# value from reaching the replay step as an absurd number.
MAX_OFFSET = 10_000_000


def _as_offset(value):
    """
    Returns value as a whole number within +-MAX_OFFSET, or None - the
    counterpart of session_recorder.parse_viewport_dimension for scroll
    positions and click offsets, where 0 and negative numbers are valid.
    A JSON boolean, NaN, Infinity or anything that isn't a number is rejected.
    """
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return parsed if abs(parsed) <= MAX_OFFSET else None


def _publish_browser_event(event_type, data, skip_in_modes=()):
    """
    Publishes a content.js-reported event to the event bus, but only while a
    session is recording - every capture route (/tag-info, /input-info,
    /viewport-info, /select-info, /scroll-info, /drag-info) shares this, so
    the "is something recording, and did the event pass validation" contract
    lives in one place instead of a copy per route.
    @param event_type: one of event_model.ALLOWED_TYPES_BY_SOURCE["browser"]
    @param data: the event's payload
    @param skip_in_modes: capture modes in which this event is deliberately dropped
    @return: an error response to return from the route, or None
    """
    # One read gives both "is a session active" (None means no) and its mode.
    mode = session_manager.get_active_capture_mode()
    if mode is None or mode in skip_in_modes:
        return None
    try:
        event_bus.publish("browser", event_type, data)
    except event_model.InvalidEventError as error:
        return jsonify({"status": str(error)}), 400
    return None


@app.route('/status', methods=['GET'])
def status():
    snapshot = session_manager.get_status()
    errors = snapshot["errors"]
    return jsonify({
        "status": "Server is running",
        "sessionActive": snapshot["sessionActive"],
        "captureMode": snapshot["captureMode"],
        # Without these, a session with recording failures (a step that
        # failed to write, etc.) would look identical to a healthy one from
        # here - the only trace a backend log line nobody watching /status sees.
        "hasErrors": bool(errors),
        "errorCount": len(errors),
        # The actual messages, not just a count - a bare "hasErrors: true"
        # still sends whoever's asking to go find the backend's own log
        # output to learn what happened, which is exactly the visibility
        # gap this field exists to close. Capped so a long degraded session
        # can't balloon this response.
        "errors": errors[-20:],
    }), 200


@app.route('/start', methods=['POST'])
def start_tracking():
    data, error = _json_object_or_400()
    if error:
        return error

    page_name = _as_str(data.get('pageName'))
    page_url = _as_str(data.get('pageUrl'))
    if not page_name or not page_url:
        return jsonify({"status": "pageName and pageUrl are required"}), 400

    language = request.headers.get('Language', 'en-us').lower()
    if not security.is_valid_language(language):
        return jsonify({"status": "Invalid Language header"}), 400
    # The popup and side panel both send captureMode now; the default only
    # covers a raw request that omits it. A non-string captureMode (a JSON
    # array/object) becomes None here, which session_manager.start_session's
    # existing "not in ALLOWED_CAPTURE_MODES" check already turns into a
    # clean 400 - without _as_str, that same value would raise an unhandled
    # TypeError there instead (a set membership test needs a hashable value).
    capture_mode = _as_str(data.get('captureMode', 'eye_voice'))
    # Passed through unvalidated on purpose: session_recorder.parse_viewport_dimension
    # is the one place that sanitizes these now, so the same guarantee holds
    # for any caller of start_session/create_session, not just this route.
    viewport_width = data.get('viewportWidth')
    viewport_height = data.get('viewportHeight')

    try:
        session_manager.start_session(
            page_name, page_url, language, capture_mode, viewport_width, viewport_height)
    except session_manager.SessionAlreadyRunningError as error:
        # 409, not the 400 every other start failure gets: the request itself
        # was fine, it just conflicts with the current state - and the body
        # says which mode is in the way so the panel can name it, instead of
        # showing a generic "failed to start".
        return jsonify({"status": str(error), "activeCaptureMode": error.active_capture_mode}), 409
    except (ValueError, session_manager.SessionStartError, NotImplementedError) as error:
        return jsonify({"status": str(error)}), 400
    except OSError as error:
        # create_session writing the .feature file (disk full, read-only dir):
        # without this it would be an HTML 500 the extension can't parse.
        return jsonify({"status": f"Failed to create the session files: {error}"}), 500

    return jsonify({"status": f"Eye tracking and voice control started in {language}"}), 200


# POST, not GET: a GET that changes state can be fired by any page with an
# <img src> (no Origin header to check), a POST cannot.
@app.route('/stop', methods=['POST'])
def stop_tracking():
    try:
        session_manager.stop_session()
    except session_manager.SessionStopError as error:
        return jsonify({"status": str(error)}), 400

    return jsonify({"status": "Eye tracking stopped"}), 200


@app.route('/tag-info', methods=['POST'])
def tag_info():
    data, error = _json_object_or_400()
    if error:
        return error

    tag_name = _as_str(data.get('tagName'))
    xpath = _as_str(data.get('xpath'))
    shadow_selector = _as_str(data.get('shadowSelector'))
    # Where a click on something that isn't a control landed, from the
    # element's center (clickOffset in extension/locator.js); kept only as a
    # pair, since the replay needs both.
    offset_x, offset_y = _as_offset(data.get('offsetX')), _as_offset(data.get('offsetY'))
    if offset_x is None or offset_y is None:
        offset_x = offset_y = None

    error = _publish_browser_event("click", {
        "selector": tag_name,
        "xpath": xpath,
        "shadow_selector": shadow_selector,
        "offset_x": offset_x,
        "offset_y": offset_y,
        # A double click (content.js reports the dblclick): interaction_logger
        # turns it and the click just before it into one step.
        "double": data.get('double') is True,
        **_as_description(data)})
    if error:
        return error

    return jsonify({"status": "Tag information received"}), 200


@app.route('/input-info', methods=['POST'])
def input_info():
    data, error = _json_object_or_400()
    if error:
        return error

    text = _as_str(data.get('text'))
    element_id = _as_str(data.get('id'))
    xpath = _as_str(data.get('xpath'))

    # content.js's change listener runs unconditionally in every mode, but in
    # eye_voice mode any text that ends up in a field got there through
    # voice_control's own OS-level paste (a real keystroke the page sees
    # natively) - which voice_control already logs as its own "voice"/"input"
    # event. Publishing this one too would record - and later replay - the
    # same typed text twice. In "all" mode both modalities work at once, so
    # it is published, and interaction_logger drops it if it is the text the
    # last dictation pasted (is_voice_echo).
    error = _publish_browser_event("input", {
        "text": text,
        "id": element_id,
        "xpath": xpath,
        **_as_description(data)}, skip_in_modes=("eye_voice",))
    if error:
        return error

    return jsonify({"status": "Input information received"}), 200


@app.route('/key-info', methods=['POST'])
def key_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # Only Enter (it submits a field's form) and Escape (it closes a dialog,
    # a menu, a list of suggestions) are recorded; what was typed is
    # reported by /input-info. Enter is skipped in eye_voice mode for the
    # same reason as /input-info: there the key comes from voice_control's
    # own "enter", which it already logs. No voice command presses Escape.
    key = _as_str(data.get('key'))
    if key == 'Enter':
        error = _publish_browser_event("enter", {}, skip_in_modes=("eye_voice",))
    elif key == 'Escape':
        error = _publish_browser_event("escape", {})
    else:
        return jsonify({"status": "Only the Enter and Escape keys are recorded"}), 400
    if error:
        return error

    return jsonify({"status": "Key information received"}), 200


@app.route('/history-info', methods=['POST'])
def history_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # The browser's own Back/Forward, one request per history entry moved.
    # Skipped in eye_voice mode for the same reason as /key-info: there the
    # move comes from voice_control's "back"/"forward", which it already logs.
    direction = _as_str(data.get('direction'))
    if direction not in ("back", "forward"):
        return jsonify({"status": "direction must be back or forward"}), 400

    error = _publish_browser_event(direction, {}, skip_in_modes=("eye_voice",))
    if error:
        return error

    return jsonify({"status": "History information received"}), 200


@app.route('/page-info', methods=['POST'])
def page_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # What the browser itself did to the page, as background.js sees it: a
    # reload (the toolbar button, F5), or an address typed in the address bar
    # (or a bookmark). Recorded in every mode: no voice command does either.
    action = _as_str(data.get('action'))
    if action == "reload":
        error = _publish_browser_event("reload", {})
    elif action == "navigate":
        url = data.get('url')
        # Whole, never cut to MAX_FIELD_LENGTH: a shortened address is another page.
        if not isinstance(url, str) or len(url) > MAX_FIELD_LENGTH or not url.startswith(("http://", "https://")):
            return jsonify({"status": f"url must be an http or https address of at most {MAX_FIELD_LENGTH} characters"}), 400
        error = _publish_browser_event("navigate", {"url": url})
    else:
        return jsonify({"status": "action must be reload or navigate"}), 400
    if error:
        return error

    return jsonify({"status": "Page information received"}), 200


@app.route('/address-info', methods=['POST'])
def address_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # Where the page the replay is on went, after a link, a form, Back,
    # Forward, an address typed, or a single-page app changing it: the
    # replay checks it got there too. Recorded in every mode: a voice
    # command's page changes are checked like any other.
    url = data.get('url')
    # Whole, never cut to MAX_FIELD_LENGTH: a shortened address is another page.
    if not isinstance(url, str) or len(url) > MAX_FIELD_LENGTH or not url.startswith(("http://", "https://")):
        return jsonify({"status": f"url must be an http or https address of at most {MAX_FIELD_LENGTH} characters"}), 400
    error = _publish_browser_event("address", {"url": url})
    if error:
        return error

    return jsonify({"status": "Address information received"}), 200


# More tabs than this in one recording is not a real session.
MAX_TAB_NUMBER = 1000


@app.route('/tab-info', methods=['POST'])
def tab_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # A switch to another tab, or a tab closing, as background.js follows the
    # session's tabs: tab 1 is the one it started in, then the others in the
    # order they opened. Recorded in every mode: no voice command does either.
    action = _as_str(data.get('action'))
    tab = data.get('tab')
    if action not in ("switch", "close"):
        return jsonify({"status": "action must be switch or close"}), 400
    if isinstance(tab, bool) or not isinstance(tab, int) or not 1 <= tab <= MAX_TAB_NUMBER:
        return jsonify({"status": f"tab must be a whole number from 1 to {MAX_TAB_NUMBER}"}), 400

    error = _publish_browser_event("tab", {"action": action, "tab": tab})
    if error:
        return error

    return jsonify({"status": "Tab information received"}), 200


@app.route('/viewport-info', methods=['POST'])
def viewport_info():
    data, error = _json_object_or_400()
    if error:
        return error

    # Reuses session_recorder's own viewport validation instead of a second
    # copy - it already rejects the same malformed-value cases (wrong type,
    # zero, negative, Infinity, a JSON boolean) that /start's viewport fields
    # need rejected, and a resize event is just a viewport value arriving
    # mid-session instead of at session start.
    width = session_recorder.parse_viewport_dimension(data.get('width'))
    height = session_recorder.parse_viewport_dimension(data.get('height'))

    if width is not None and height is not None:
        error = _publish_browser_event("resize", {"width": width, "height": height})
        if error:
            return error

    return jsonify({"status": "Viewport information received"}), 200


@app.route('/select-info', methods=['POST'])
def select_info():
    data, error = _json_object_or_400()
    if error:
        return error

    text = _as_str(data.get('text'))
    xpath = _as_str(data.get('xpath'))

    # Both are needed to replay the choice; without them there is nothing to record.
    if text is not None and xpath:
        error = _publish_browser_event("select", {
            "text": text,
            "id": _as_str(data.get('id')),
            "xpath": xpath,
            **_as_description(data)})
        if error:
            return error

    return jsonify({"status": "Select information received"}), 200


@app.route('/scroll-info', methods=['POST'])
def scroll_info():
    data, error = _json_object_or_400()
    if error:
        return error

    x = _as_offset(data.get('x'))
    y = _as_offset(data.get('y'))
    raw_xpath = data.get('xpath')
    xpath = _as_str(raw_xpath)

    # No xpath means the page itself scrolled. An xpath that is present but not
    # a string is a malformed element scroll, which must not be recorded as a
    # page scroll just because it failed to parse.
    if x is not None and y is not None and (raw_xpath is None or xpath):
        error = _publish_browser_event("scroll", {"x": x, "y": y, "xpath": xpath})
        if error:
            return error

    return jsonify({"status": "Scroll information received"}), 200


@app.route('/drag-info', methods=['POST'])
def drag_info():
    data, error = _json_object_or_400()
    if error:
        return error

    source_xpath = _as_str(data.get('sourceXpath'))
    target_xpath = _as_str(data.get('targetXpath'))

    if source_xpath and target_xpath:
        error = _publish_browser_event("drag", {
            "source_xpath": source_xpath,
            "target_xpath": target_xpath})
        if error:
            return error

    return jsonify({"status": "Drag information received"}), 200


if __name__ == '__main__':
    start_websocket_server()
    app.run(host='127.0.0.1', port=5001)  # flask app, loopback only
