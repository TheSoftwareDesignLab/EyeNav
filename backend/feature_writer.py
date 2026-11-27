def escape_gherkin_string(value):
    """
    Escapes a value for safe embedding inside a Gherkin {string} parameter.
    Public (not the usual leading-underscore helper) because session_recorder
    needs the exact same escaping for the page name/URL it writes into every
    session's header - a second, slightly-different implementation there
    would be one more place for this kind of bug to creep back in.
    Without this, a literal double quote in captured text, an id, or an
    xpath - the xpaths extension/locator.js builds, like //*[@id="email"] or
    //a[normalize-space()="Inicio"], already contain quotes - breaks the quoting of
    the generated line and the step fails to match anything at replay time.

    Backslashes are doubled first so a stray "\" right before the escaped
    quote can't be mis-read as escaping it, which would shift where Cucumber
    thinks the {string} ends and can make the whole step fail to match
    (verified against the installed cucumber-expressions).

    Newlines can't appear in a Gherkin step at all - it's a single physical
    line - so they're written as a "\n" marker rather than left as a real
    line break, which would otherwise split the step across two lines and
    break the whole file's parsing.

    Cucumber only turns \\" back into ", so the replay's step definitions
    (fromFeature in testing/features/web/step_definitions/step.js) turn \\n
    back into a line break and \\\\ into one backslash.
    """
    return (
        value.replace("\\", "\\\\")
        .replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n")
        .replace('"', '\\"')
    )


def _named(data):
    """
    What a step calls the element it acts on - 'link "Second page"' - when
    the event says (role and name, see _as_description in main.py), or None.
    The replay says it in what it reports, so a failure tells what it was
    about, not only where it was looked for.
    """
    role, name = data.get("role"), data.get("name")
    if isinstance(role, str) and role.isalpha() and isinstance(name, str) and name:
        return f'{role} "{escape_gherkin_string(name)}"'
    return None


def to_gherkin_step(event):
    """
    Translates a captured Event into a Gherkin step, or None if this kind of
    event isn't meant to become a reproducible step (e.g. continuous mouse
    movement or gaze data, once those sources publish events).
    @param event: an event_model.Event
    @return: a Gherkin step string, or None
    """
    data = event.data

    if event.type == "click":
        # A click on something that isn't a control (a banner, a section)
        # is replayed where it landed, x,y pixels from the element's center,
        # not at the center, which may hold something else (clickOffset in
        # extension/locator.js).
        offset_x, offset_y = data.get("offset_x"), data.get("offset_y")
        at = (f" at {offset_x},{offset_y} from its center"
              if isinstance(offset_x, int) and isinstance(offset_y, int) else "")

        # A click inside a shadow root (a cookie banner, a web component) has
        # no xpath - XPath can't reach into one - but a CSS selector the
        # replay looks up through every open shadow root (getShadowSelector
        # in extension/locator.js). It is used for both the scroll and the
        # click, the same way an xpath is below.
        # Named when it can be (_named): 'I click on button "Save" with ...'.
        what = _named(data) or "tag"
        click = "double click" if data.get("double") is True else "click"
        shadow_selector = data.get("shadow_selector")
        if shadow_selector:
            selector = escape_gherkin_string(shadow_selector)
            return (f'\tAnd I scroll until I can see the element with shadow selector "{selector}"\n'
                    f'\tAnd I {click} on {what} with shadow selector "{selector}"{at}')

        # Scrolled into view (centered, clear of sticky headers) and then
        # clicked by the same xpath: one locator per click, so the step can
        # only break if that one does. getXPath (extension/locator.js) already
        # uses a link's href or an element's id when those identify it best.
        xpath = data.get("xpath")
        if xpath:
            target = escape_gherkin_string(xpath)
            return (f'\tAnd I scroll until I can see the element with xpath "{target}"\n'
                    f'\tAnd I {click} on {what} with xpath "{target}"{at}')
        # No usable target at all (a malformed event, or getXPath() couldn't
        # resolve one) - nothing to replay, so the step is skipped instead of
        # crashing on escape_gherkin_string(None).
        return None

    if event.type == "input":
        # Browser-captured input knows which field it came from (content.js
        # sends it); voice-dictated input doesn't (it's just typed into
        # whatever has focus), so it falls back to the untargeted step.
        text = data.get("text")
        if text is None:
            return None
        if data.get("xpath"):
            return (f'\tAnd I type "{escape_gherkin_string(text)}" into {_named(data) or "field"} '
                    f'with xpath "{escape_gherkin_string(data["xpath"])}"')
        return f'\tAnd I input "{escape_gherkin_string(text)}"'

    if event.type == "enter":
        return '\tAnd I hit enter'

    if event.type == "escape":
        return '\tAnd I press escape'

    if event.type == "reload":
        return '\tAnd I reload the page'

    if event.type == "navigate":
        # Kraken's own step, the one that opens the scenario's first page.
        url = data.get("url")
        if not isinstance(url, str) or not url:
            return None
        return f'\tAnd I navigate to page "{escape_gherkin_string(url)}"'

    if event.type == "address":
        # Checked by the replay, which waits for the page to get there: the
        # first step that fails when a replay ends up on another page.
        url = data.get("url")
        if not isinstance(url, str) or not url:
            return None
        return f'\tAnd the page address is "{escape_gherkin_string(url)}"'

    if event.type == "back":
        return '\tAnd I go back'

    if event.type == "tab":
        # Numbered as background.js follows the session's tabs; a tab a link
        # opens needs no step, the replay moves to it by itself.
        action, tab = data.get("action"), data.get("tab")
        if action not in ("switch", "close") or not isinstance(tab, int) or isinstance(tab, bool):
            return None
        return f'\tAnd I switch to tab {tab}' if action == "switch" else f'\tAnd I close tab {tab}'

    if event.type == "forward":
        return '\tAnd I go forward'

    if event.type == "go":
        return '\tAnd I scroll down' if data.get("direction", 0) > 0 else '\tAnd I scroll up'

    if event.type == "select":
        text, xpath = data.get("text"), data.get("xpath")
        if text is None or not xpath:
            return None
        return (f'\tAnd I select "{escape_gherkin_string(text)}" in {_named(data) or "the dropdown"} '
                f'with xpath "{escape_gherkin_string(xpath)}"')

    if event.type == "scroll":
        x, y, xpath = data.get("x"), data.get("y"), data.get("xpath")
        if x is None or y is None:
            return None
        if xpath:
            return f'\tAnd I scroll the element with xpath "{escape_gherkin_string(xpath)}" to {x},{y}'
        return f'\tAnd I scroll the page to {x},{y}'

    if event.type == "drag":
        source, target = data.get("source_xpath"), data.get("target_xpath")
        if not source or not target:
            return None
        return (f'\tAnd I drag the element with xpath "{escape_gherkin_string(source)}" '
                f'onto the element with xpath "{escape_gherkin_string(target)}"')

    if event.type == "resize":
        # Reuses the exact same step text _feature_header writes for the
        # initial viewport, just with "And" instead of "Given" to match every
        # other step this function emits - Cucumber matches steps by text,
        # not by keyword, so "I set the viewport to WxH" needs no separate
        # step definition for a resize happening mid-session versus at the
        # very start of the scenario.
        width, height = data.get("width"), data.get("height")
        if width is None or height is None:
            return None
        return f'\tAnd I set the viewport to {width}x{height}'

    return None
