/**
 * Whether a session is recording, as background.js says: true or false, or
 * null until it has answered this page. Nothing is worked out or reported
 * while it is false. Null counts as recording: background.js drops a report
 * that comes outside a session, while a step that isn't reported is lost.
 * @type {?boolean}
 */
let recording = null;

function isRecording() {
    return recording !== false;
}

/** Asks background.js once, when the page loads. Until it answers, the page reports. */
function askWhetherRecording() {
    chrome.runtime.sendMessage({ type: EYENAV_MESSAGE_TYPES.GET_RECORDING }, (response) => {
        // Reading lastError is what tells Chrome a failed request was handled.
        if (chrome.runtime.lastError || !response || typeof response.recording !== 'boolean') return;
        // A Play or Stop announced meanwhile is newer than this answer.
        if (recording === null) recording = response.recording;
    });
}

// Play and Stop, announced by background.js to every page. Stop drops the
// reports still waiting for a gesture to settle: there is no session left
// for them.
chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== EYENAV_MESSAGE_TYPES.RECORDING_CHANGED) return false;
    recording = message.recording === true;
    if (!recording) [...pendingReporters].forEach(reporter => reporter.cancel());
    return false;
});

// How long a report's answer is waited for before the failure is logged, so
// one that never comes (background service worker not responding, a dropped
// connection) leaves a trace in the console. background.js sends the reports
// to the backend one at a time and gives each up after BACKEND_TIMEOUT_MS,
// so a report can wait behind a few others: this is longer than that.
const REPORT_TIMEOUT_MS = 30000;

/**
 * Asks the background service worker to POST to the backend on this page's
 * behalf. content.js can't fetch() localhost:5001 directly: Chrome's
 * Private Network Access policy blocks a page-context request to a loopback
 * address ("Permission was denied for this request to access the `loopback`
 * address space"), even with host_permissions for it - a content script is
 * still considered part of the page it's injected into for that check. The
 * background service worker runs in the extension's own context instead,
 * which isn't subject to that restriction.
 * @param {string} endpoint
 * @param {Object} data
 * @returns {Promise<Object>} the backend's parsed JSON response
 */
function sendToBackground(endpoint, data) {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => reject(new Error('Report timed out')), REPORT_TIMEOUT_MS);

        chrome.runtime.sendMessage({ type: EYENAV_MESSAGE_TYPES.REPORT, endpoint, data }, (response) => {
            clearTimeout(timeoutId);

            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            if (!response || !response.success) {
                reject(new Error((response && response.error) || 'Unknown error'));
                return;
            }
            // `success` only says the relay reached the backend; `ok` says
            // the backend accepted it. Without this check a 400/500 (a
            // rejected event) would pass for accepted, and the step would
            // silently never make it into the .feature.
            if (response.ok === false) {
                reject(new Error(`Backend rejected ${endpoint}: ${(response.data && response.data.status) || 'unknown reason'}`));
                return;
            }
            resolve(response.data);
        });
    });
}

/**
 * Report a captured interaction to the backend, through background.js. Only
 * a failure is logged, and without the data: the page's console must not
 * show what the user typed.
 * Sent at once, without waiting for the answer to the one before: a click
 * that loads another page (a search suggestion, right after the text typed
 * for it is reported) ends this page, and with it anything still waiting
 * here. background.js keeps the reports in the order they arrive and sends
 * them to the backend one at a time, so the steps are written in the order
 * they happened.
 * @param {string} endpoint - path under EYENAV_BACKEND_URL (see shared/config.js)
 * @param {Object} data - the interaction's payload
 */
function reportEvent(endpoint, data) {
    return sendToBackground(endpoint, data)
        .catch(error => console.error(`EyeNav: could not record ${endpoint}:`, error.message));
}

/**
 * The control a just-clicked <label> belongs to, until that click's task ends.
 * Clicking a label makes the browser click its control too (the checkbox,
 * radio or field it labels), as a second click event within the same task.
 * Recording both would replay as two clicks - a checkbox ticked and then
 * unticked - so that second click is not reported.
 * @type {HTMLElement|null}
 */
let labelledControl = null;

/**
 * Whether a click on `element` is the browser's own click on the control of
 * the label clicked just before, and remembers the control when `element` is
 * a label.
 * @param {Element} element
 * @returns {boolean}
 */
function isLabelEcho(element) {
    if (labelledControl && element === labelledControl) {
        labelledControl = null;
        return true;
    }
    labelledControl = element.tagName.toLowerCase() === 'label' && element.control ? element.control : null;
    if (labelledControl) setTimeout(() => { labelledControl = null; }, 0);
    return false;
}

/**
 * Whether the click landed on the bare page - <body> or <html> itself, on
 * no element of it. There is nothing there to point the replay at: a step
 * that clicks the body clicks the middle of the whole page, which scrolls it
 * and can land on whatever link happens to be there.
 * @param {Element} element
 * @returns {boolean}
 */
function isPageBackground(element) {
    return element === document.body || element === document.documentElement;
}

/**
 * Handle the click event. The second click of a double click (and the third
 * of a triple one: event.detail counts them) is not a click of its own: it
 * is reported with the double click it makes (handleDoubleClick), which the
 * replay makes the way a person does, both clicks included.
 * @param {MouseEvent} event
 */
function handleClick(event) {
    if (!isRecording() || event.detail >= 2) return;
    const element = clickedElement(event);
    if (isLabelEcho(element) || isPageBackground(element)) return;

    flushPendingReports();
    commitFocusedField(element);

    // Only what the backend turns into a step (see locator.js), not the
    // element's text: a click on <body> or a large container would post the
    // whole page's text, whatever it contained.
    reportEvent('/tag-info', describeClickTarget(element, event));
}

/**
 * A double click: its first click was already reported on its own, since
 * until the second one comes it is just a click. The backend turns that click
 * and this into one double-click step (interaction_logger.py), so a page that
 * does something on a double click - opening a file, editing a cell,
 * selecting a word - gets it again in the replay, where two separate click
 * steps would come too far apart to make one.
 * @param {MouseEvent} event
 */
function handleDoubleClick(event) {
    if (!isRecording()) return;
    const element = clickedElement(event);
    if (isPageBackground(element)) return;

    flushPendingReports();
    reportEvent('/tag-info', { ...describeClickTarget(element, event), double: true });
}

/**
 * Elements that are, or ever were, a password field - checked instead of
 * just the live `type` attribute, since a "show password" toggle flips
 * type="password" to type="text" in place. Checking only the current type
 * at commit time would then record the plaintext password the instant the
 * user reveals and un-focuses it. Once an element lands in this set it's
 * excluded permanently, even if it's toggled back to type="password" later.
 * @type {WeakSet<HTMLElement>}
 */
const passwordFields = new WeakSet();

/**
 * Marks an element as a password field if its current type says so.
 * @param {HTMLElement} element
 */
function trackPasswordType(element) {
    if (element.tagName && element.tagName.toLowerCase() === 'input' &&
        (element.getAttribute('type') || '').toLowerCase() === 'password') {
        passwordFields.add(element);
    }
}

/**
 * The autocomplete tokens a page puts on a field that holds a secret which is
 * not in a type="password" field: a payment card's number, security code,
 * expiry and holder (cc-*), a code sent to the user to sign in
 * (one-time-code), and a password in a field of another type. The attribute
 * can hold several tokens ("billing cc-number"), so each one is checked.
 * https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill
 */
const SECRET_AUTOCOMPLETE = /^(cc-.+|one-time-code|current-password|new-password)$/;

/**
 * @param {HTMLElement} element
 * @returns {boolean} whether the page marks the field as holding a secret
 */
function holdsSecret(element) {
    const tokens = (element.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    return tokens.some(token => SECRET_AUTOCOMPLETE.test(token));
}

/**
 * Check if an element is a text field EyeNav should record typed values for.
 * Password fields, and fields holding another secret (see holdsSecret), are
 * deliberately excluded so it never ends up in a plaintext .feature file.
 * @param {HTMLElement} element
 * @returns {boolean}
 */
function isTextInput(element) {
    if (passwordFields.has(element)) return false;
    const tag = element.tagName.toLowerCase();
    if (tag === 'textarea') return !holdsSecret(element);
    if (tag === 'input') {
        const type = (element.getAttribute('type') || 'text').toLowerCase();
        return ['text', 'search', 'email', 'url', 'tel', 'number'].includes(type) && !holdsSecret(element);
    }
    return false;
}

/**
 * Handle a text field being committed (blurred, or Enter pressed) - sends
 * the field's final value, not one event per keystroke.
 * @param {Event} event
 */
function handleInputCommit(event) {
    const element = event.target;
    const isSelect = element.tagName && element.tagName.toLowerCase() === 'select';
    // A card's expiry month or year is often a <select>.
    if (!isRecording() || (isSelect ? holdsSecret(element) : !isTextInput(element))) return;

    flushPendingReports();

    if (isSelect) {
        reportSelectedOption(element);
        return;
    }

    // `change` only fires when the value actually changed, so this also
    // captures the user clearing a field back to empty, which a check for an
    // empty value here would drop. A value commitFocusedField already
    // reported is not reported again.
    if (reportedValues.get(element) === element.value) return;
    reportFieldValue(element);
}

/**
 * The value each text field last reported, so a value is recorded once even
 * when both handleInputCommit and commitFocusedField see it.
 * @type {WeakMap<HTMLElement, string>}
 */
const reportedValues = new WeakMap();

function reportFieldValue(element) {
    reportedValues.set(element, element.value);
    reportEvent('/input-info', {
        text: clipText(element.value),
        tagName: element.tagName.toLowerCase(),
        id: element.id || null,
        xpath: getXPath(element),
        ...describeElement(element)
    });
}

/** Reports the field's value unless it is the one it already reported, or has had since the page loaded. */
function reportFieldIfChanged(field) {
    const committed = reportedValues.has(field) ? reportedValues.get(field) : field.defaultValue;
    if (field.value !== committed) reportFieldValue(field);
}

/**
 * Reports what was typed into the focused text field before a click on
 * something else, if the field hasn't reported it yet. A field reports its
 * value on `change`, when focus leaves it - but a list of suggestions keeps
 * the focus in the field while one of them is clicked, and that click
 * usually loads another page: `change` never fires, and the typed text would
 * be lost, leaving a replay that clicks a suggestion that never appears.
 * @param {Element} clicked - the element the click is on
 */
function commitFocusedField(clicked) {
    const field = document.activeElement;
    if (!field || field === clicked || !isTextInput(field)) return;
    reportFieldIfChanged(field);
}

/**
 * A move through the tab's history. The browser's own Back and Forward
 * (toolbar buttons, a trackpad swipe, a mouse's side buttons, shortcuts) are
 * recorded by background.js, which sees every one of them, whatever page is
 * being left. From here it only needs to know when the page made the move
 * itself (userInitiated is false: history.back() from the page's own "Back"
 * button), because the click that ran it is already recorded. Before the
 * browser moves, whatever was typed into the focused field is reported.
 * @param {NavigateEvent} event
 */
function handleNavigate(event) {
    if (!isRecording() || event.navigationType !== 'traverse') return;
    if (!event.userInitiated) {
        chrome.runtime.sendMessage({ type: EYENAV_MESSAGE_TYPES.PAGE_MOVED });
        return;
    }
    flushPendingReports();
    commitFocusedField(null);
}

/**
 * The two keys that do something besides typing:
 * - Enter in a single-line text field submits its form (a search box, a
 *   login form).
 * - Escape, anywhere, closes what is open: a dialog, a menu, a list of
 *   suggestions. Held down, it is recorded once.
 * The focused field's value, or the text of the editor (contenteditable) it
 * is in, is reported first, then the key, so the replay types the text and
 * then presses the key (Escape in a search field also empties it). No other
 * key is recorded: what was typed is read from the field itself.
 * @param {KeyboardEvent} event
 */
function handleKeyDown(event) {
    if (!isRecording() || event.isComposing) return;
    const field = event.target;
    const inTextField = Boolean(field && field.tagName) && isTextInput(field);

    if (event.key === 'Enter') {
        if (!inTextField || field.tagName.toLowerCase() === 'textarea') return;
    } else if (event.key !== 'Escape' || event.repeat) {
        return;
    }

    flushPendingReports();
    const editor = inTextField ? null : editingHost(field);
    if (inTextField) reportFieldIfChanged(field);
    else if (editor && editableBaselines.has(editor)) reportEditableIfChanged(editor);
    reportEvent('/key-info', { key: event.key });
}

// Same limit the backend applies to any single captured field (MAX_FIELD_LENGTH
// in main.py). Cutting here too keeps one huge text from making the whole
// request exceed the backend's body size limit and be rejected outright.
const MAX_REPORTED_TEXT = 4096;

function clipText(value) {
    return String(value).slice(0, MAX_REPORTED_TEXT);
}

/**
 * Reports waiting for a gesture to SETTLE (dragging a window edge, scrolling)
 * instead of firing on every tick of it. They are flushed before anything
 * else is reported - see flushPendingReports.
 * @type {Set<{flush: function}>}
 */
const pendingReporters = new Set();

/**
 * Builds a reporter that calls `send` once `delayMs` has passed with no new
 * trigger, so a gesture that fires dozens of events yields one report: the
 * state it ended in.
 * @param {number} delayMs
 * @param {function(): void} send
 */
function createSettledReporter(delayMs, send) {
    let timer = null;
    const reporter = {
        trigger() {
            clearTimeout(timer);
            timer = setTimeout(reporter.flush, delayMs);
            pendingReporters.add(reporter);
        },
        // Reports now, if something is waiting.
        flush() {
            if (timer === null) return;
            clearTimeout(timer);
            timer = null;
            pendingReporters.delete(reporter);
            send();
        },
        // Drops what is waiting without reporting it.
        cancel() {
            clearTimeout(timer);
            timer = null;
            pendingReporters.delete(reporter);
        },
    };
    return reporter;
}

/**
 * Sends every report still waiting for its gesture to settle. Called before
 * each click, field commit, selection and drop is reported: the wait delays a
 * resize or scroll by up to a few hundred ms, so without this an action made
 * right after one would be reported FIRST and the .feature would replay them
 * in the wrong order.
 */
function flushPendingReports() {
    [...pendingReporters].forEach(reporter => reporter.flush());
}

// How long to wait after the last resize tick before reporting the viewport
// size - a window drag fires 'resize' continuously (dozens of events for one
// gesture), so reporting on every tick would flood the session with
// near-duplicate viewport steps. Reporting only once resizing settles
// records the one size that actually mattered: the one the user ended up at.
const RESIZE_REPORT_DEBOUNCE_MS = 400;

// Browser zoom (Ctrl +/-) also fires 'resize' and changes innerWidth/Height
// (they're in CSS px), but the window itself didn't change size. It shows up
// as a devicePixelRatio change, which is how handleResize tells the two apart.
let lastDevicePixelRatio = window.devicePixelRatio;

function reportViewportNow() {
    reportEvent('/viewport-info', { width: window.innerWidth, height: window.innerHeight });
}

const resizeReporter = createSettledReporter(RESIZE_REPORT_DEBOUNCE_MS, reportViewportNow);

/**
 * Handle the window being resized mid-session - debounced (see above), so
 * only the final size after a resize gesture settles gets reported, not
 * every intermediate frame. A resize that is really a zoom change is dropped
 * (along with any pending report, which would carry the zoomed size) instead
 * of being recorded as the window shrinking or growing. The zoom is followed
 * while nothing records too, so a zoom before Play isn't taken for a resize.
 */
function handleResize() {
    if (window.devicePixelRatio !== lastDevicePixelRatio) {
        lastDevicePixelRatio = window.devicePixelRatio;
        resizeReporter.cancel();
        return;
    }
    if (isRecording()) resizeReporter.trigger();
}

// ------------------------------------------------------------------ scrolling

// A scroll gesture fires a stream of 'scroll' events; only where it ended up
// matters, so it is reported once it has been quiet this long.
const SCROLL_REPORT_DEBOUNCE_MS = 300;

/** Per scrolled target (the document, or one scrollable element): its settled reporter and last reported position. */
const scrollStates = new WeakMap();

function isPageScroll(target) {
    return target === document || target === document.documentElement || target === document.scrollingElement;
}

/**
 * Typing makes these scroll by themselves (a textarea following the caret, a
 * long line in an input, an editor growing past its box). That is the text
 * being entered, which is recorded on its own, not a scroll the user made.
 */
function scrollsBecauseOfTyping(element) {
    const tag = element.tagName ? element.tagName.toLowerCase() : '';
    return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true;
}

function scrollPosition(target) {
    return target === document
        ? { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
        : { x: Math.round(target.scrollLeft), y: Math.round(target.scrollTop) };
}

function reportScroll(target, state) {
    const position = scrollPosition(target);
    if (state.last && state.last.x === position.x && state.last.y === position.y) return;

    // No xpath means "the page" to the backend, so an element whose xpath can't
    // be computed (a detached node) is skipped rather than sent as a page scroll.
    const xpath = target === document ? null : getXPath(target);
    if (target !== document && !xpath) return;

    state.last = position;
    reportEvent('/scroll-info', { x: position.x, y: position.y, xpath });
}

/**
 * Handle any scroll (captured on the way down: element scrolls don't bubble).
 * @param {Event} event
 */
function handleScroll(event) {
    if (!isRecording()) return;
    const target = isPageScroll(event.target) ? document : event.target;
    if (target !== document && (target.nodeType !== 1 || scrollsBecauseOfTyping(target))) return;

    let state = scrollStates.get(target);
    if (!state) {
        state = { last: null };
        state.reporter = createSettledReporter(SCROLL_REPORT_DEBOUNCE_MS, () => reportScroll(target, state));
        scrollStates.set(target, state);
    }
    state.reporter.trigger();
}

// ------------------------------------------------------ dropdowns, rich text

/**
 * Report which option a <select> ended up on. The option's visible text is
 * what the replay picks it by, whitespace normalized the way WebdriverIO's
 * selectByVisibleText compares it. A multiple-select is skipped: its change
 * event only carries the final set, not which option was toggled.
 * @param {HTMLSelectElement} select
 */
function reportSelectedOption(select) {
    if (select.multiple) return;
    const option = select.selectedOptions && select.selectedOptions[0];
    if (!option) return;

    reportEvent('/select-info', {
        text: clipText(option.text.replace(/\s+/g, ' ').trim()),
        id: select.id || null,
        xpath: getXPath(select),
        ...describeElement(select)
    });
}

/**
 * The element that owns the editing of a contenteditable region: typing lands
 * in the host, but focus events can come from a descendant of it.
 * @param {Element} element
 * @returns {Element|null}
 */
function editingHost(element) {
    if (!element || element.nodeType !== 1 || !element.isContentEditable) return null;
    let host = element;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    return host;
}

/**
 * Text of each editing host when focus arrived, to tell whether it changed by
 * the time focus leaves. Kept while nothing records too, so an editor focused
 * before Play still reports what was typed in it after.
 */
const editableBaselines = new WeakMap();

function handleEditableFocusIn(event) {
    const host = editingHost(event.target);
    if (host) editableBaselines.set(host, host.innerText);
}

/**
 * A contenteditable region fires no `change` event, so what was typed into it
 * is read when focus leaves, like a text field's commit - and replayed with
 * the same step, since to the replay it is just a field to type into.
 * @param {FocusEvent} event
 */
function handleEditableFocusOut(event) {
    const host = editingHost(event.target);
    if (!host || !editableBaselines.has(host)) return;
    if (isRecording()) {
        flushPendingReports();
        reportEditableIfChanged(host);
    }
    editableBaselines.delete(host);
}

/**
 * Reports the text of an editing host focus arrived in, if it changed since
 * focus arrived or since it was last reported - before focus leaves, when a
 * key that does something else (Escape) is pressed in it.
 * @param {Element} host - an editing host with a baseline (handleEditableFocusIn)
 */
function reportEditableIfChanged(host) {
    const before = editableBaselines.get(host);
    editableBaselines.set(host, host.innerText);
    if (host.innerText === before) return;
    reportEvent('/input-info', {
        text: clipText(host.innerText),
        tagName: host.tagName.toLowerCase(),
        id: host.id || null,
        xpath: getXPath(host),
        ...describeElement(host)
    });
}

// --------------------------------------------------------------- drag and drop

/** The element a drag started on, until it is dropped or cancelled. */
let dragSource = null;

function elementOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement || null;
}

function handleDragStart(event) {
    dragSource = elementOf(event.target);
}

function handleDragEnd() {
    dragSource = null;
}

/**
 * Report an HTML5 drag-and-drop from one element of the page onto another.
 * A drop with no drag started on this page (a file from the desktop) has no
 * source to replay, so it is ignored. Drags driven by mouse events instead
 * of the HTML5 API (many sortable-list libraries) fire none of these events
 * and are not captured.
 * @param {DragEvent} event
 */
function handleDrop(event) {
    const source = dragSource;
    const target = elementOf(event.target);
    dragSource = null;
    if (!isRecording() || !source || !target || source === target) return;

    const sourceXpath = getXPath(source);
    const targetXpath = getXPath(target);
    if (!sourceXpath || !targetXpath) return;

    flushPendingReports();
    reportEvent('/drag-info', { sourceXpath, targetXpath });
}

/**
 * Follows password fields as the page changes, recording or not, since a
 * field can become one before Play: a field the page adds, and a field whose
 * type changes to or from "password".
 * @param {MutationRecord[]} mutations
 */
function mutationCallback(mutations) {
    mutations.forEach(mutation => {
        mutation.addedNodes.forEach(node => {
            if (node.nodeType !== 1) return;
            trackPasswordType(node);
            node.querySelectorAll('input').forEach(trackPasswordType);
        });

        if (mutation.type === 'attributes') {
            // A field turning INTO a password field.
            trackPasswordType(mutation.target);
            // "Show password": the type flips FROM password to text, which only
            // its old value (attributeOldValue below) still says. Once flagged,
            // isTextInput() excludes the field for good, whatever its type.
            if ((mutation.oldValue || '').toLowerCase() === 'password') {
                passwordFields.add(mutation.target);
            }
        }
    });
}

/**
 * Add event listeners
 */
function addEventListeners() {
    document.addEventListener('click', handleClick, true);  // Capture phase
    document.addEventListener('dblclick', handleDoubleClick, true);
    document.addEventListener('change', handleInputCommit, true);  // Fires once the field is committed, not per keystroke
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    document.addEventListener('scroll', handleScroll, true);
    document.addEventListener('focusin', handleEditableFocusIn, true);
    document.addEventListener('focusout', handleEditableFocusOut, true);
    document.addEventListener('dragstart', handleDragStart, true);
    document.addEventListener('dragend', handleDragEnd, true);
    document.addEventListener('drop', handleDrop, true);
    if (window.navigation) window.navigation.addEventListener('navigate', handleNavigate);
}

/**
 * Reports this page's current viewport size on request. Answering from here
 * (a content script that's already running, declared unconditionally in
 * manifest.json) instead of panel.js injecting a script via
 * chrome.scripting.executeScript sidesteps that API's permission model:
 * executeScript only works on the one tab Chrome granted `activeTab` to -
 * whichever tab was focused the moment the extension's icon was clicked -
 * and the side panel is designed to stay open across tab switches, so asking
 * for the viewport of a DIFFERENT tab than that one silently failed.
 * chrome.tabs.sendMessage, by contrast, just needs a content script already
 * listening in the target tab, which this one always is.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== EYENAV_MESSAGE_TYPES.GET_VIEWPORT) return false;
    sendResponse({ width: window.innerWidth, height: window.innerHeight });
    return false; // synchronous response, no need to keep the channel open
});


/**
 * Main initialization function
 */
function initialize() {
    // Password fields already on the page when this script runs also need
    // to be flagged up front, not just ones that arrive/change afterward.
    document.querySelectorAll('input').forEach(trackPasswordType);

    addEventListeners();
    askWhetherRecording();

    const observer = new MutationObserver(mutationCallback);
    observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['type'],
        attributeOldValue: true
    });
}

// Call the main initialization function
initialize();

