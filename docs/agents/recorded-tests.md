# The recorded tests

A recording is a Gherkin scenario in a `.feature` file. [feature_writer.py](../../backend/feature_writer.py) writes it while a person browses; [step.js](../../testing/features/web/step_definitions/step.js) replays it with Kraken. This guide is the contract between the two. The README's [What gets recorded from the page](../../README.md#what-gets-recorded-from-the-page) says, for users, which interaction gives which step and what is not recorded.

## What a recording looks like

```gherkin
Feature: Replay of session on Dec 09 at 06:35:46 PM

@user1 @web
Scenario: User interacts with the web page named "Form"

	Given I set the viewport to 1280x693
	Given I navigate to page "http://127.0.0.1:64598/form"
	And I scroll until I can see the element with xpath "//*[@id=\"name\"]"
	And I click on field "Name" with xpath "//*[@id=\"name\"]"
	And I select "Colombia" in dropdown "Country" with xpath "//*[@id=\"country\"]"
	And I type "Ana María" into field "Name" with xpath "//*[@id=\"name\"]"
	And I scroll until I can see the element with xpath "//label[normalize-space()=\"Send me news\"]"
	And I click on label "Send me news" with xpath "//label[normalize-space()=\"Send me news\"]"
	And I scroll until I can see the element with xpath "//*[@id=\"notes\"]"
	And I click on tag with xpath "//*[@id=\"notes\"]"
	And I type "First line\nC:\\Users\\ana \"quoted\"" into field with xpath "//*[@id=\"notes\"]"
	And I scroll until I can see the element with xpath "//button[normalize-space()=\"Send\"]"
	And I click on button "Send" with xpath "//button[normalize-space()=\"Send\"]"
	And the page address is "http://127.0.0.1:64598/form/sent"
```

- **The header** is the same in every recording (`_feature_header` in [session_recorder.py](../../backend/session_recorder.py)). Kraken needs both tags: `@user1` is the user it gives a device to, and `@web` says that device is a browser. The viewport step is written when the extension knows the tab's size at Play, before the first page, so the page loads at that size from its first paint.
- **Every other step** starts with a tab and `And`. Cucumber matches a step by its text, not its keyword, so `Given I set the viewport to …` and `And I set the viewport to …` run the same definition.
- **One line per step**, always. A value can't break the line (see [Escaping](#escaping)): the notes above were typed on two lines, with a backslash and quotes.
- **A click is two steps**: scroll the element into view, then click it, with the same locator. Each click has one locator, so the step can only break if that one does.
- **A field's text comes when the field is left**, as its whole value. That is why the name's text above comes after the dropdown: it was read later, when the focus left the field.

This is the bench's `form` scenario, as EyeNav recorded it.

## Every step

Each row is one step definition, as written in [step.js](../../testing/features/web/step_definitions/step.js). Kraken defines `I navigate to page` itself, in `kraken-node`. "Event" is the event type, in [event_model.py](../../backend/event_model.py), that `to_gherkin_step` turns into the step.

`{word} {string}` is the element's role and name, such as `button "Save"`, `link "Second page"` or `field "Email"`. The `tag` form is written when the element has no name; the role and name only make a failure say what it was about.

| Step | Event | Notes |
|---|---|---|
| `I navigate to page {kraken-string}` | `navigate` | Also the header's first page. An address typed in the address bar, a bookmark or a search. |
| `the page address is {string}` | `address` | Where a step took the page. Waits up to 10 s, ignores tracking parameters, and takes any value where the recording wrote `*`. |
| `I scroll until I can see the element with xpath {string}` | `click` | Before every click on an element found by XPath. |
| `I scroll until I can see the element with shadow selector {string}` | `click` | Before every click inside a shadow root. |
| `I click on tag with xpath {string}` | `click` | |
| `I click on {word} {string} with xpath {string}` | `click` | |
| `I click on tag with xpath {string} at {int},{int} from its center` | `click` | A click on something that isn't a link, button or field is replayed where it landed. |
| `I click on {word} {string} with xpath {string} at {int},{int} from its center` | `click` | |
| `I double click on tag with xpath {string}` | `click` | With `double`: the first click and the double click are one step. |
| `I double click on {word} {string} with xpath {string}` | `click` | |
| `I double click on tag with xpath {string} at {int},{int} from its center` | `click` | |
| `I double click on {word} {string} with xpath {string} at {int},{int} from its center` | `click` | |
| `I click on tag with shadow selector {string}` | `click` | The shadow root forms: a CSS selector looked up through every open shadow root (WebdriverIO's `>>>`). |
| `I click on {word} {string} with shadow selector {string}` | `click` | |
| `I click on tag with shadow selector {string} at {int},{int} from its center` | `click` | |
| `I click on {word} {string} with shadow selector {string} at {int},{int} from its center` | `click` | |
| `I double click on tag with shadow selector {string}` | `click` | |
| `I double click on {word} {string} with shadow selector {string}` | `click` | |
| `I double click on tag with shadow selector {string} at {int},{int} from its center` | `click` | |
| `I double click on {word} {string} with shadow selector {string} at {int},{int} from its center` | `click` | |
| `I click on tag with href {string}` | none | Old recordings only: nothing writes it now. Keep it. |
| `I click on tag with id {string}` | none | Old recordings only: nothing writes it now. Keep it. |
| `I type {string} into field with xpath {string}` | `input` | The field's whole text, read when focus leaves it. The replay clears the field first. |
| `I type {string} into {word} {string} with xpath {string}` | `input` | |
| `I input {string}` | `input` | A voice dictation, typed wherever the focus is. |
| `I hit enter` | `enter` | Waits briefly in case Enter loads another page. |
| `I press escape` | `escape` | |
| `I select {string} in the dropdown with xpath {string}` | `select` | |
| `I select {string} in {word} {string} with xpath {string}` | `select` | |
| `I scroll the page to {int},{int}` | `scroll` | The final position, once the gesture settled. |
| `I scroll the element with xpath {string} to {int},{int}` | `scroll` | A box that scrolls on its own. |
| `I scroll down` | `go` | A voice scroll: 400 px, since only the direction is known. |
| `I scroll up` | `go` | |
| `I drag the element with xpath {string} onto the element with xpath {string}` | `drag` | HTML5 drag-and-drop only. |
| `I set the viewport to {int}x{int}` | `resize` | |
| `I go back` | `back` | One step per page moved, however the browser was asked. |
| `I go forward` | `forward` | |
| `I reload the page` | `reload` | |
| `I switch to tab {int}` | `tab` | Tabs are numbered in the order they opened, among those still open. Tab 1 is where the session started. |
| `I close tab {int}` | `tab` | A tab a link opens needs no step: the replay moves to it by itself. |

## Escaping

A value goes into a step as a Cucumber `{string}`, between double quotes, on one line. `escape_gherkin_string` in feature_writer.py:

1. doubles every backslash;
2. writes each line break as `\n`;
3. writes each `"` as `\"`.

Cucumber turns `\"` back into `"`, and `fromFeature` in step.js turns `\n` back into a line break and `\\` into one backslash. Every value the replay reads from a step goes through `fromFeature`. The page name and address in the header are escaped the same way. A test in `extension_logic.test.js` reads escaped values back through Cucumber's own expressions.

## How the element is found again

**When recording**, [locator.js](../../extension/locator.js) builds each locator.

- `getXPath` tries, in order, an XPath from:
  1. a test id;
  2. the `id`;
  3. `name`, `aria-label`, `placeholder`, `title`, `alt`;
  4. a link's `href`;
  5. a link's or button's visible text.

  Then it tries a short path from the nearest ancestor with a test id or `id` (`anchoredXPath`), and only as a last resort the absolute path from `/html` (`absoluteXPath`).
- A candidate is used only if it matches no other visible element on the page as it is (`locatesOnly`).
- Ids that look generated at runtime are never used (`looksGenerated`).
- Inside a shadow root, `getShadowSelector` builds a CSS selector the same way.
- `describeClickTarget` adds what the step calls the element: its role and name (`roleOf`, `nameOf`). The name is never what was typed into a field.

The README's [Click locators](../../README.md#click-locators) lists the rules from the user's side.

**When replaying**, step.js looks the element up again.

- `resolveXpathElement` takes the first visible match of the XPath. Visible is what Playwright means by it: the element takes up space and isn't `visibility: hidden`, so a transparent element counts.
- If the element is still hidden after a second, it hovers the menu entry it is hidden in (`showByHover`).
- `resolveShadowElement` does the same through shadow roots.
- Before clicking, `clickWhenClickable` waits until the element can take the click: nothing else is at that point, it stays still on two looks in a row, and it isn't disabled. If that never happens, the step fails and says why, instead of clicking whatever is on top.

## How the replay waits

Every wait is for a condition, with a bound. The failure message says which condition was never met.

| What it waits for | How long | Where |
|---|---|---|
| The element to exist and be visible | 15 s (`ELEMENT_WAIT_TIMEOUT_MS`) | step.js `resolveXpathElement` |
| A hidden element before hovering its menu | 1 s (`HOVER_AFTER_MS`) | step.js `resolveXpathElement` |
| The element to take a click | 10 s (`CLICKABLE_WAIT_MS`) | step.js `clickWhenClickable` |
| The recorded address | 10 s (`ADDRESS_WAIT_MS`) | step.js, `the page address is` |
| Enter to load another page, if it does | 1.5 s (`ENTER_NAVIGATION_WAIT_MS`) | step.js `pressEnter` |
| A scroll to settle | 1 s (`SCROLL_SETTLE_TIMEOUT_MS`) | step.js `scrollBy` |
| A page's document to be ready | 25 s (`NAVIGATION_TIMEOUT_MS`) | hooks.js |
| A whole step | 30 s | support.js `setDefaultTimeout` |

There are only two short fixed pauses, where nothing can be observed: a hover menu settling (`HOVER_SETTLE_MS`) and the window taking its new size. Don't add more: find the condition.

## Writing or changing a step

- **Never reword or remove a step that recordings use.** Recordings live on people's disks, not in git. Add the new form next to the old one, as the `href` and `id` click steps are kept.
- **Write nothing rather than something wrong.** If an event can't be replayed faithfully (no locator, a malformed value), `to_gherkin_step` returns `None` and no step is written.
- **One locator per action**, and the same one for the scroll before a click.
- **Name what the step acts on** when the event says (`_named`), so a failure reads `No link "Second page" found…` rather than only an XPath.
- **Escape every value** with `escape_gherkin_string`, and read it back with `fromFeature`.
- **Check where the page went** after a step that can change the address: `address` events give the `the page address is` step, the first step that fails when a replay ends up somewhere else.
- **Update the table above, and the README's**, in the same change. `npm test` fails when a step definition is missing from this guide.

The [add-recorded-action](../../.claude/skills/add-recorded-action/SKILL.md) skill walks through every file a new kind of step touches.
