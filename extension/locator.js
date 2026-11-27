/**
 * How EyeNav points at the element an interaction happened on, so the replay
 * can find that same element again. Loaded before content.js (manifest.json),
 * which uses getXPath() for every interaction and describeClickTarget() for
 * clicks.
 *
 * A locator has to survive the page being loaded again, in another browser:
 * third-party widgets injecting elements at the top of <body>, lists
 * rendering in a different order, ids generated at runtime. So each one is
 * built from what is stable about the element - a test id, a real id, its
 * name or label, a link's target, its visible text - and is only used if, on
 * the page as it is right now, it matches no visible element but this one.
 * The absolute path from /html is the last resort.
 */

const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

// Attributes that exist to identify an element in tests, tried first.
const TEST_ID_ATTRIBUTES = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];

// Attributes that say what an element is, tried after its id.
const DESCRIPTIVE_ATTRIBUTES = ['name', 'aria-label', 'placeholder', 'title', 'alt'];

// Longest attribute value or visible text worth turning into a locator.
const MAX_LOCATOR_VALUE_LENGTH = 80;

/**
 * What a click on something inside it really is a click on: a click on the
 * <span> or <img> inside a link is a click on the link, and recording the
 * link lets its locator use the link's href or text instead of a long path
 * down to the span. An <a> without href counts too: pages make links out of
 * it with a script (a search box's suggestions, a menu's entries), and the
 * click otherwise lands on the <b> or <span> highlighting part of its text.
 */
const CLICKABLE_SELECTOR = [
    'a', 'area[href]', 'button', 'input', 'select', 'textarea', 'label', 'summary',
    '[role="button"]', '[role="link"]', '[role="menuitem"]', '[role="tab"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="option"]',
].join(', ');

/**
 * Builds an XPath 1.0 string literal for a value that may itself contain
 * quote characters. XPath string literals have no escape mechanism for
 * their own delimiter, so a value with only one quote type is wrapped in
 * the other, and a value with both is built via concat() instead - without
 * this, an id containing a literal `"` (valid in HTML) would produce an
 * unparsable xpath like //*[@id="he"llo"] that fails or matches the wrong
 * element at replay time no matter how the surrounding Gherkin line escapes it.
 * @param {string} value
 * @returns {string}
 */
function xpathLiteral(value) {
    if (!value.includes('"')) return `"${value}"`;
    if (!value.includes("'")) return `'${value}'`;
    const pieces = [];
    value.split('"').forEach((part, index, parts) => {
        pieces.push(`"${part}"`);
        if (index < parts.length - 1) pieces.push(`'"'`);
    });
    return `concat(${pieces.join(', ')})`;
}

/**
 * Whether an id looks generated at runtime, and so is likely to be different
 * the next time the page loads: React's useId (":r1:"), numbered ids such as
 * YouTube's "skip-button:2", Ember's "ember1234", Drupal's "edit-submit--2",
 * hashes and uuids.
 * @param {string} value
 * @returns {boolean}
 */
function looksGenerated(value) {
    return value.includes(':')
        || /\d{4,}/.test(value)
        || /--\d+$/.test(value)
        || (/^(ember|ext-gen|yui_|ui-id-|react-|radix-|headlessui-|mui-|downshift-|rc-|rc_)/i.test(value) && /\d/.test(value))
        || (/[0-9a-f]{8,}/i.test(value) && /\d/.test(value));
}

function isUsableValue(value) {
    return typeof value === 'string' && value.trim() !== '' &&
        value.length <= MAX_LOCATOR_VALUE_LENGTH && !/[\r\n]/.test(value);
}

/**
 * The element's text the way XPath's normalize-space() sees it: only space,
 * tab, CR and LF count as whitespace there (a no-break space does not), so a
 * text locator built from it matches what the replay will compare.
 * @param {Element} element
 * @returns {string}
 */
function visibleText(element) {
    return (element.textContent || '').replace(/[ \t\r\n]+/g, ' ').trim();
}

/** Elements that are identified by the text they show (a link, a button), not by their content. */
function isIdentifiedByText(element) {
    if (typeof element.matches !== 'function' || !element.matches(CLICKABLE_SELECTOR)) return false;
    return !['input', 'select', 'textarea'].includes(element.tagName.toLowerCase());
}

/**
 * XPath name test for one element. In an HTML document a plain name only
 * matches HTML elements, so an <svg> or <path> needs local-name() instead.
 * @param {Element} element
 * @returns {string}
 */
function xpathNameTest(element) {
    const name = element.localName || element.tagName.toLowerCase();
    if (element.namespaceURI && element.namespaceURI !== XHTML_NAMESPACE) {
        return `*[local-name()=${xpathLiteral(name)}]`;
    }
    return name;
}

/**
 * One positional step ("div[3]") from the element's parent to it, or null
 * for an element with no parent.
 * @param {Element} element
 * @returns {string|null}
 */
function positionalStep(element) {
    const parent = element.parentNode;
    if (!parent) return null;
    let index = 0;
    for (const sibling of Array.from(parent.childNodes)) {
        if (sibling.nodeType !== Node.ELEMENT_NODE) continue;
        if (sibling.tagName === element.tagName && sibling.namespaceURI === element.namespaceURI) index++;
        if (sibling === element) return `${xpathNameTest(element)}[${index}]`;
    }
    return null;
}

/** Positional steps from `ancestor` (exclusive) down to `element`, or null if it is not inside it. */
function stepsFrom(ancestor, element) {
    const steps = [];
    for (let node = element; node !== ancestor; node = node.parentNode) {
        if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
        const step = positionalStep(node);
        if (!step) return null;
        steps.unshift(step);
    }
    return steps;
}

/** The full positional path from /html: the last resort, since anything added above the element shifts it. */
function absoluteXPath(element) {
    const steps = [];
    for (let node = element; node && node.nodeType === Node.ELEMENT_NODE; node = node.parentNode) {
        const step = positionalStep(node);
        if (!step) break;
        steps.unshift(step);
    }
    return steps.length ? '/' + steps.join('/') : null;
}

/**
 * Whether an element is visible the way the replay checks it (isRendered in
 * step.js, Playwright's definition): it takes up space and isn't
 * visibility: hidden.
 * @param {Element} element
 * @returns {boolean}
 */
function isRendered(element) {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && getComputedStyle(element).visibility === 'visible';
}

/**
 * Whether `xpath` finds `element` and nothing else. The replay acts on the
 * first visible match of an xpath, so copies the page keeps hidden don't
 * count against a visible element: many sites repeat a link in a copy that
 * only shows on a phone, and counting it would push such links down to a
 * long positional path. Anything else the xpath matches could be acted on
 * instead, so it has to match nothing else that is visible.
 * @param {string} xpath
 * @param {Element} element
 * @returns {boolean}
 */
function locatesOnly(xpath, element) {
    let matches;
    try {
        const snapshot = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        matches = Array.from({ length: snapshot.snapshotLength }, (_, index) => snapshot.snapshotItem(index));
    } catch (error) {
        return false;
    }
    if (matches.length > 1 && isRendered(element)) matches = matches.filter(isRendered);
    return matches.length === 1 && matches[0] === element;
}

function stableIdOf(element) {
    const id = element.id;
    return isUsableValue(id) && !looksGenerated(id) ? id : null;
}

function tagOf(element) {
    return element.localName || element.tagName.toLowerCase();
}

/**
 * The element's own attributes to locate it by, most stable first: test ids,
 * its id (unless generated), then the ones that say what it is, and a link's
 * target. The XPath and the shadow DOM selector are both built from this one
 * list; an ancestor used as an anchor only gets the identifying ones.
 * @param {Element} element
 * @param {{identifyingOnly?: boolean}} [options]
 * @returns {Array<[string, string]>} [attribute, value] pairs
 */
function locatorAttributes(element, { identifyingOnly = false } = {}) {
    const pairs = [];
    const add = (attribute, value) => {
        if (isUsableValue(value)) pairs.push([attribute, value]);
    };
    TEST_ID_ATTRIBUTES.forEach(attribute => add(attribute, element.getAttribute(attribute)));
    add('id', stableIdOf(element));
    if (identifyingOnly) return pairs;
    DESCRIPTIVE_ATTRIBUTES.forEach(attribute => add(attribute, element.getAttribute(attribute)));
    // A link's target - also an image map's <area>, a link drawn on an image.
    const href = element.getAttribute('href');
    if (['a', 'area'].includes(tagOf(element)) && !/^javascript:/i.test(href || '')) add('href', href);
    return pairs;
}

/** "//*[@data-testid=...]" for an attribute that identifies by itself, "//a[@href=...]" for one that describes. */
function attributeXPath(element, [attribute, value]) {
    const identifying = attribute === 'id' || TEST_ID_ATTRIBUTES.includes(attribute);
    return `//${identifying ? '*' : xpathNameTest(element)}[@${attribute}=${xpathLiteral(value)}]`;
}

/** Locators made only from the element's own attributes and text, most stable first. */
function ownXPathCandidates(element) {
    const candidates = locatorAttributes(element).map(pair => attributeXPath(element, pair));
    if (isIdentifiedByText(element)) {
        const text = visibleText(element);
        if (isUsableValue(text)) candidates.push(`//${xpathNameTest(element)}[normalize-space()=${xpathLiteral(text)}]`);
    }
    return candidates;
}

/**
 * A short path from the nearest ancestor that can be located by itself, so
 * elements injected elsewhere on the page (a widget's divs at the top of
 * <body>) don't shift it the way they shift an absolute path.
 * @param {Element} element
 * @returns {string|null}
 */
function anchoredXPath(element) {
    for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const anchor = locatorAttributes(ancestor, { identifyingOnly: true })
            .map(pair => attributeXPath(ancestor, pair))
            .find(xpath => locatesOnly(xpath, ancestor));
        if (!anchor) continue;
        const steps = stepsFrom(ancestor, element);
        if (!steps) return null;
        const xpath = `${anchor}/${steps.join('/')}`;
        return locatesOnly(xpath, element) ? xpath : null;
    }
    return null;
}

/** The shadow root an element lives in, or null when it is part of the page itself. */
function shadowRootOf(element) {
    if (typeof element.getRootNode !== 'function') return null;
    const root = element.getRootNode();
    return root && root !== document && root.host ? root : null;
}

/**
 * The best XPath for an element of the page: the first of its own locators
 * that matches only it, else a path from a locatable ancestor, else the
 * absolute path. Null for an element XPath cannot reach (inside a shadow
 * root, or detached from the page).
 * @param {Element} element
 * @returns {string|null}
 */
function getXPath(element) {
    if (shadowRootOf(element)) return null;
    if (element === document.body) return '/html/body';
    return ownXPathCandidates(element).find(xpath => locatesOnly(xpath, element))
        || anchoredXPath(element)
        || absoluteXPath(element);
}

// ------------------------------------------------------------------ shadow DOM

/** Every open shadow root on the page, nested ones included. Closed ones can't be reached by anyone. */
function openShadowRoots(root = document, found = []) {
    root.querySelectorAll('*').forEach(element => {
        if (element.shadowRoot) {
            found.push(element.shadowRoot);
            openShadowRoots(element.shadowRoot, found);
        }
    });
    return found;
}

/**
 * CSS selectors for an element inside a shadow root, for the replay's ">>>"
 * lookup (WebdriverIO's deep selector, which searches every open shadow
 * root). Values with quotes, backslashes or combinator characters are left
 * out: that lookup strips the spaces around > + ~ even inside quotes.
 */
function shadowSelectorCandidates(element) {
    return locatorAttributes(element)
        .filter(([, value]) => !/["\\>+~]/.test(value))
        .map(([attribute, value]) => `${tagOf(element)}[${attribute}="${value}"]`);
}

/** Every element of the page and of its open shadow roots that matches `selector`, or null if it isn't valid CSS. */
function deepMatches(roots, selector) {
    try {
        return roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
    } catch (error) {
        return null;
    }
}

/** The element's parent, or its host at the top of a shadow root - how the ">>>" lookup climbs. */
function parentOrHost(element) {
    const parent = element.parentNode;
    return parent && parent.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? parent.host || null : parent;
}

/** The first of the element's own selectors that matches it and nothing else, in any root. */
function ownShadowSelector(element, roots) {
    return shadowSelectorCandidates(element).find(selector => {
        const matches = deepMatches(roots, selector);
        return matches !== null && matches.length === 1 && matches[0] === element;
    }) || null;
}

/** "p:nth-child(2)": the element's position among its parent's (or shadow root's) children. */
function nthChildStep(element) {
    return `${element.localName}:nth-child(${Array.from(element.parentNode.children).indexOf(element) + 1})`;
}

/**
 * For an element with nothing stable of its own - the text of a cookie
 * banner, a wrapper div - the nearest ancestor that has, in the same shadow
 * root or as its host, followed by the positions down to the element: the
 * shadow DOM counterpart of anchoredXPath. The ">>>" lookup reads
 * "anchor > a > b" as a b that is a child of a, itself a child of anchor (or
 * at the top of anchor's shadow root, when anchor is the host).
 * @param {Element} element
 * @param {Array<Document|ShadowRoot>} roots
 * @returns {string|null}
 */
function anchoredShadowSelector(element, roots) {
    const chain = [];
    for (let node = element; node.parentNode; node = node.parentNode) {
        chain.unshift(nthChildStep(node));
        const anchorNode = parentOrHost(node);
        if (!anchorNode || anchorNode.nodeType !== Node.ELEMENT_NODE) return null;
        const anchor = ownShadowSelector(anchorNode, roots);
        if (anchor) {
            const path = chain.join(' > ');
            // A CSS query can't cross into a shadow root, so the step from
            // the anchor to the top of the path is checked by hand.
            const matches = (deepMatches(roots, path) || []).filter(match => {
                let top = match;
                for (let step = 1; step < chain.length; step++) top = top.parentNode;
                const above = parentOrHost(top);
                return above && above.nodeType === Node.ELEMENT_NODE && above.matches(anchor);
            });
            return matches.length === 1 && matches[0] === element ? `${anchor} > ${path}` : null;
        }
        // Reached the host and it has nothing stable either.
        if (anchorNode !== node.parentNode) return null;
    }
    return null;
}

/**
 * A selector that finds this element, and nothing else, across the page and
 * every open shadow root - or null when neither it nor any ancestor up to its
 * host has anything stable to build one from.
 * @param {Element} element
 * @returns {string|null}
 */
function getShadowSelector(element) {
    const roots = [document, ...openShadowRoots()];
    return ownShadowSelector(element, roots) || anchoredShadowSelector(element, roots);
}

/** The element in the page itself that hosts `element`, through every level of shadow roots. */
function outermostHost(element) {
    for (let root = shadowRootOf(element); root; root = shadowRootOf(element)) element = root.host;
    return element;
}

// ---------------------------------------------------------------------- clicks

/**
 * The element a click was really on. A listener on the document only gets
 * the shadow host as event.target for a click inside a shadow root (a cookie
 * banner, a web component), so the composed path is read instead; and a
 * click inside a link or button counts as a click on it. content.js decides
 * from this element whether the click is recorded at all.
 * @param {MouseEvent} event
 * @returns {Element}
 */
function clickedElement(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const target = path.find(node => node && node.nodeType === Node.ELEMENT_NODE) || event.target;
    const clickable = typeof target.closest === 'function' ? target.closest(CLICKABLE_SELECTOR) : null;
    return clickable || target;
}

/**
 * Where a click on something that isn't a control landed: how many pixels
 * from the element's center, or null to replay it at the center. The replay
 * clicks a link, button or field at its center, which is safest if it has
 * changed size; but a click on a banner, a section or an image that is no
 * link landed on that element's own area, and its center may hold something
 * else entirely - a carousel's link, a card's button - that the replay would
 * click instead. Only a real pointer click has a position (a click from the
 * keyboard has detail 0).
 * @param {Element} element the element the click is recorded on
 * @param {MouseEvent} [event]
 * @returns {?{x: number, y: number}}
 */
function clickOffset(element, event) {
    if (!event || !(event.detail > 0) || typeof event.clientX !== 'number') return null;
    if (typeof element.matches === 'function' && element.matches(CLICKABLE_SELECTOR)) return null;
    const box = element.getBoundingClientRect();
    return {
        x: Math.round(event.clientX - (box.left + box.width / 2)),
        y: Math.round(event.clientY - (box.top + box.height / 2)),
    };
}

// The longest name a description keeps: enough to tell two buttons apart.
const MAX_DESCRIPTION_NAME_LENGTH = 60;

/**
 * What a role="..." on the element says it is, in the one-word roles a step
 * names what it acts on with (ELEMENT_ROLES in backend/main.py).
 */
const ARIA_ROLES = {
    button: 'button', link: 'link', checkbox: 'checkbox', radio: 'radio', switch: 'switch', tab: 'tab',
    menuitem: 'menuitem', option: 'option', textbox: 'field', searchbox: 'field', combobox: 'dropdown', listbox: 'dropdown', img: 'image',
};

function roleOf(element) {
    const aria = (element.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (ARIA_ROLES[aria]) return ARIA_ROLES[aria];
    if (element.isContentEditable) return 'field';
    const tag = tagOf(element);
    const type = (element.getAttribute('type') || '').toLowerCase();
    if (tag === 'a' || tag === 'area') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'dropdown';
    if (tag === 'textarea') return 'field';
    if (tag === 'img' || tag === 'svg') return 'image';
    if (tag === 'label') return 'label';
    if (tag === 'option') return 'option';
    if (tag === 'input') {
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        return 'field';
    }
    return 'element';
}

/**
 * The words of a label, without the text of a control it holds: a
 * <label>Country <select>...</select></label> is "Country", not the
 * options' text after it, and a <textarea> inside one holds text, not words
 * that name it.
 */
function labelWords(label) {
    let words = '';
    for (const child of label.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) words += child.textContent;
        else if (child.nodeType === Node.ELEMENT_NODE && !['input', 'select', 'textarea'].includes(tagOf(child))) words += labelWords(child);
    }
    return words;
}

/**
 * The name a person would call the element by: its aria-label, the text of
 * what aria-labelledby points to, a field's label, what it shows (a link's or
 * button's text, an <input> button's value; for one that only shows an
 * image, the image's alt), its own alt, its title, a field's placeholder.
 * Never what was typed into a field, and never the text of something that
 * isn't a control (a whole section's text would be the page's).
 */
function nameOf(element) {
    const clean = (text) => (text || '').replace(/\s+/g, ' ').trim();
    const root = typeof element.getRootNode === 'function' ? element.getRootNode() : document;
    const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
        .map(id => (root.getElementById ? root.getElementById(id) : document.getElementById(id)))
        .filter(Boolean).map(node => clean(node.textContent)).join(' ');
    const fieldLabel = element.labels && element.labels.length ? clean(labelWords(element.labels[0])) : '';
    const tag = tagOf(element);
    const isInputButton = tag === 'input' && ['button', 'submit', 'reset'].includes((element.getAttribute('type') || '').toLowerCase());
    let shown = '';
    if (isInputButton) shown = clean(element.value);
    else if (tag === 'label') shown = clean(labelWords(element));
    else if (isIdentifiedByText(element) || tag === 'option') {
        shown = visibleText(element);
        const picture = !shown && typeof element.querySelector === 'function' ? element.querySelector('img[alt]') : null;
        if (picture) shown = clean(picture.getAttribute('alt'));
    }
    const name = [clean(element.getAttribute('aria-label')), labelledBy, fieldLabel, shown, clean(element.getAttribute('alt')),
        clean(element.getAttribute('title')), clean(element.getAttribute('placeholder'))].find(Boolean) || '';
    return name.length > MAX_DESCRIPTION_NAME_LENGTH ? `${name.slice(0, MAX_DESCRIPTION_NAME_LENGTH - 1)}…` : name;
}

/**
 * What a step names the element it acts on with, as a person would: its role
 * (ELEMENT_ROLES) and its name (nameOf). The replay says it in what it
 * reports - 'Could not click button "Save"' - so a failure says what it was
 * about, not only where it was looked for.
 * @param {Element} element
 * @returns {{role: string, name: string}}
 */
function describeElement(element) {
    return { role: roleOf(element), name: nameOf(element) };
}

/**
 * Everything the backend needs to turn a click on `element` (see
 * clickedElement) into replayable steps: one locator, which the replay both
 * scrolls to and clicks. An element of the page gets its xpath, which
 * already uses a link's href or an element's id when those are what
 * identifies it best (getXPath). An element inside a shadow root gets a
 * shadow selector instead (XPath can't reach into one), built from the
 * element itself or from its nearest ancestor with something stable. Only if
 * nothing up to its host has, the click falls back to the host.
 * A click on something that isn't a control also says where it landed
 * (clickOffset).
 * @param {Element} element
 * @param {MouseEvent} [event] the click, for where it landed
 * @returns {{tagName: string, xpath: ?string, shadowSelector: ?string, offsetX: ?number, offsetY: ?number, role: string, name: string}}
 */
function describeClickTarget(element, event) {
    let xpath = null;
    let shadowSelector = null;
    if (shadowRootOf(element)) shadowSelector = getShadowSelector(element);
    if (!shadowSelector) {
        element = outermostHost(element);
        xpath = getXPath(element);
    }
    const offset = clickOffset(element, event);
    return {
        tagName: element.localName || element.tagName.toLowerCase(),
        xpath,
        shadowSelector,
        offsetX: offset ? offset.x : null,
        offsetY: offset ? offset.y : null,
        ...describeElement(element),
    };
}
