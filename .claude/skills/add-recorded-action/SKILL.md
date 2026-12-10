---
name: add-recorded-action
description: Make EyeNav record, and Kraken replay, an interaction it doesn't capture yet, or change how an existing one is recorded. It walks every layer the interaction crosses (content.js or background.js, the backend route, the event model, feature_writer.py, step.js), with the tests and docs each one needs. Use it when a recording misses something a person did, or a step should carry more than it does.
---

# Add or change a recorded action

An interaction crosses five layers, and recordings already on people's computers depend on the last two. Read [docs/agents/architecture.md](../../../docs/agents/architecture.md) and [docs/agents/recorded-tests.md](../../../docs/agents/recorded-tests.md) first.

## 1. Decide the step before writing code

- **Write the step a recording will hold**, in plain English, in the style of the existing ones: `I <verb> … with xpath "…"`. Name the element when you can: `{word} {string}` is its role and name.
- **List what the replay needs to do it again.** That means a locator, the values, and where the page should end up. Everything the replay needs has to come in the event.
- **Reuse an event type** if one already means this. A new type is for a new kind of action.
- **Check the new pattern can't match an existing step's text**, and that no existing pattern matches yours. If two match, Cucumber stops with "ambiguous".
- **Never reword or remove an existing step.** Add the new form next to it.
- **Decide what must never be recorded.** Passwords, card details and one-time codes stay out (`holdsSecret` in content.js), and so do secret URL parameters (`withoutSecrets` in background.js).

## 2. Capture it

Do it on the page if the page sees it, in the browser if only Chrome does.

- **On the page**, in `extension/content.js`:
  1. Add a handler, and register it in `addEventListeners`, in the capture phase.
  2. In the handler, return when `!isRecording()`. Call `flushPendingReports()` before reporting, so a pending scroll lands first.
  3. Build the locator with `getXPath` and the name with `describeElement` or `describeClickTarget` (`extension/locator.js`). Cut long text with `clipText`.
  4. Send it with `reportEvent('/<name>-info', data)`.
  5. Add the endpoint to `REPORT_ENDPOINTS` in `extension/background.js`, or background.js refuses to relay it.
- **In the browser**, in `extension/background.js`: listen with `chrome.webNavigation` or `chrome.tabs`, act only in the session's tabs (`isSessionTab`), and send with `reportToBackend`.

## 3. Receive it in the backend

1. **Add the event type** to `ALLOWED_TYPES_BY_SOURCE` in `backend/event_model.py`, under `browser`, and under `voice` if voice can do it too.
2. **Add a route** in `backend/main.py`, modelled on `/select-info`:
   1. read the body with `_json_object_or_400()`;
   2. read every text field through `_as_str`, which caps its length;
   3. validate the numbers;
   4. publish with `_publish_browser_event(type, data)`.

   Pass `skip_in_modes` if the page reports what a voice command already published. A role the step names the element with must be in `ELEMENT_ROLES` (main.py), or `_as_description` drops it.
3. **Write the step**: add a branch in `to_gherkin_step` in `backend/feature_writer.py`.
   - Every line starts with `\tAnd `.
   - Every value goes through `escape_gherkin_string`.
   - Use `_named(data)` for the role and name.
   - Return `None` when the event can't be replayed faithfully.
4. **Check the logger.** If the event must be ordered against a step that is held back (an address, a click that may be the first of a double click), handle it in `interaction_logger.main`.

## 4. Replay it

Add a `Given('…', async function (…) { … })` to `testing/features/web/step_definitions/step.js`. Reuse what is there:

- `fromFeature()` on every `{string}`;
- `resolveXpathElement` or `resolveShadowElement` to find the element;
- `clickWhenClickable` before acting on it.

Wait for a condition, with a bound and a message that says what was never met; never wait a fixed time. Act as a person does: real keys and pointer actions, not a script setting values.

## 5. Test each layer

Add tests on each layer; [docs/agents/testing.md](../../../docs/agents/testing.md) says how each kind is written.

- `backend/tests/test_interactions.py`: the route accepts the event and refuses bad input, and an event gives exactly the step line you decided on. Add the escaping of a value with quotes, backslashes and a line break.
- `testing/unit/interactions.test.js` (or `extension_logic.test.js`):
  - content.js reports the event, and nothing while not recording;
  - the step definition sends the WebdriverIO commands you expect;
  - a value written by `escape_gherkin_string` reads back through Cucumber as it was typed.
- `testing/unit/locator.test.js`, if how the element is found changed.
- The bench, if this is a new kind of action: add or extend a scenario with the [add-bench-scenario](../add-bench-scenario/SKILL.md) skill.

## 6. Document it

- **The README's table** "What gets recorded from the page": the interaction, its step, what isn't recorded.
- **The step table** in `docs/agents/recorded-tests.md`: one row per new step definition.
- **The capture routes table** in `docs/agents/architecture.md`, for a new route or event type.

`npm test` fails if a step definition, an event type or a route is missing from the guides.

## 7. Check everything

Run the [check-before-handoff](../check-before-handoff/SKILL.md) skill.
