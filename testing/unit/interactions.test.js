// Run from the repo root:  node --test testing/unit/*.test.js
//
// The interactions beyond click, typing and resize - choosing an option in a
// <select>, scrolling, rich-text (contenteditable) editing, and HTML5
// drag-and-drop - from the page that captures them to the step that replays them;
// and that none of them is worked out or reported while no session is recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    flush, plain, loadContentScript, loadBackground, loadStepsWithPage, makeDriver, names, registerFakeElement,
} = require('./support');

let uniqueId = 0;

/** A minimal DOM element, findable by its id: enough for locator.js's getXPath (which needs an id or a parent chain). */
function fakeElement(props = {}) {
    return registerFakeElement({
        nodeType: 1, tagName: 'DIV', id: '', className: '', parentNode: null, parentElement: null,
        isContentEditable: false, getAttribute: () => null,
        ...props,
    });
}

/** Delivers `event` to one of content.js's handlers, by name. */
function fire(page, handler, event) {
    page.sandbox.__event = event;
    return page.run(`${handler}(__event)`);
}

function fakeSelect(props = {}) {
    return fakeElement({
        tagName: 'SELECT', id: 'country', multiple: false,
        selectedOptions: [{ text: 'Colombia' }],
        ...props,
    });
}

// ------------------------------------------------------------------- <select>

test('choosing an option reports its visible text and the select', async () => {
    const page = loadContentScript();
    fire(page, 'handleInputCommit', { target: fakeSelect({ selectedOptions: [{ text: '  Costa \n Rica ' }] }) });
    await flush();

    assert.deepEqual(page.endpoints(), ['/select-info']);
    assert.deepEqual(plain(page.sent[0].data), { text: 'Costa Rica', id: 'country', xpath: '//*[@id="country"]', role: 'dropdown', name: '' });
});

test('a multiple-select is not reported, since its change only carries the final set', async () => {
    const page = loadContentScript();
    fire(page, 'handleInputCommit', { target: fakeSelect({ multiple: true }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a select with nothing selected is not reported', async () => {
    const page = loadContentScript();
    fire(page, 'handleInputCommit', { target: fakeSelect({ selectedOptions: [] }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a text longer than the backend accepts is cut before it is sent', async () => {
    const page = loadContentScript();
    fire(page, 'handleInputCommit', { target: fakeElement({ tagName: 'TEXTAREA', id: 'bio', value: 'x'.repeat(10000) }) });
    await flush();

    assert.equal(page.sent[0].data.text.length, 4096);
});

// ------------------------------------------------------------------- scrolling

test('a scroll is reported once, at the position it settled on', async () => {
    const page = loadContentScript();
    for (const y of [100, 400, 900]) {
        page.window.scrollX = 0;
        page.window.scrollY = y;
        fire(page, 'handleScroll', { target: page.document });
        page.clock.advance(50);
    }
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.endpoints(), ['/scroll-info']);
    assert.deepEqual(plain(page.sent[0].data), { x: 0, y: 900, xpath: null });
});

test('fractional scroll positions are rounded to whole numbers', async () => {
    const page = loadContentScript();
    page.window.scrollX = 0.4;
    page.window.scrollY = 1234.6;
    fire(page, 'handleScroll', { target: page.document });
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(plain(page.sent[0].data), { x: 0, y: 1235, xpath: null });
});

test('scrolling back to a position that was already reported is not reported again', async () => {
    const page = loadContentScript();
    page.window.scrollY = 500;
    fire(page, 'handleScroll', { target: page.document });
    page.clock.advance(1000);
    fire(page, 'handleScroll', { target: page.document });   // a scroll event, but nowhere new
    page.clock.advance(1000);
    await flush();

    assert.equal(page.endpoints().length, 1);
});

test('an element that scrolls is reported with its own offsets and xpath', async () => {
    const page = loadContentScript();
    const list = fakeElement({ id: 'results', scrollLeft: 0, scrollTop: 320 });
    fire(page, 'handleScroll', { target: list });
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(plain(page.sent[0].data), { x: 0, y: 320, xpath: '//*[@id="results"]' });
});

test('the page and an element scroll independently', async () => {
    const page = loadContentScript();
    page.window.scrollY = 700;
    fire(page, 'handleScroll', { target: page.document });
    fire(page, 'handleScroll', { target: fakeElement({ id: 'panel', scrollTop: 90 }) });
    page.clock.advance(1000);
    await flush();

    assert.equal(page.endpoints().length, 2);
    assert.deepEqual(page.sent.map(m => m.data.xpath).sort(), [null, '//*[@id="panel"]'].sort());
});

test('an element whose xpath cannot be computed is not reported as a page scroll', async () => {
    const page = loadContentScript();
    fire(page, 'handleScroll', { target: fakeElement({ id: '', scrollTop: 50 }) });   // detached: no id, no parent
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a scroll caused by typing is not a scroll the user made', async () => {
    const page = loadContentScript();
    for (const target of [
        fakeElement({ tagName: 'TEXTAREA', id: 'notes', scrollTop: 60 }),
        fakeElement({ tagName: 'INPUT', id: 'q', scrollLeft: 30 }),
        fakeElement({ id: 'editor', scrollTop: 10, isContentEditable: true }),
    ]) {
        fire(page, 'handleScroll', { target });
    }
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a text node or other non-element scroll target is ignored', async () => {
    const page = loadContentScript();
    fire(page, 'handleScroll', { target: { nodeType: 3 } });
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a click made right after a scroll is reported after it', async () => {
    const page = loadContentScript();
    page.window.scrollY = 800;
    fire(page, 'handleScroll', { target: page.document });
    page.clock.advance(100);
    page.click();
    page.clock.advance(5000);
    await flush();

    assert.deepEqual(page.endpoints(), ['/scroll-info', '/tag-info']);
});

test('a resize and a scroll that are both pending are reported in the order they began', async () => {
    const page = loadContentScript();
    page.resize();
    page.clock.advance(50);
    page.window.scrollY = 300;
    fire(page, 'handleScroll', { target: page.document });
    page.click();
    page.clock.advance(5000);
    await flush();

    assert.deepEqual(page.endpoints(), ['/viewport-info', '/scroll-info', '/tag-info']);
});

// ------------------------------------------------------ rich text (contenteditable)

function fakeEditor(text, props = {}) {
    return fakeElement({ id: `editor-${++uniqueId}`, isContentEditable: true, innerText: text, ...props });
}

test('text typed into a contenteditable region is reported when focus leaves it', async () => {
    const page = loadContentScript();
    const editor = fakeEditor('Hello');
    fire(page, 'handleEditableFocusIn', { target: editor });
    editor.innerText = 'Hello world';
    fire(page, 'handleEditableFocusOut', { target: editor });
    await flush();

    assert.deepEqual(page.endpoints(), ['/input-info']);
    assert.equal(page.sent[0].data.text, 'Hello world');
    assert.equal(page.sent[0].data.xpath, `//*[@id="${editor.id}"]`);
});

test('focusing a contenteditable region and leaving it unchanged reports nothing', async () => {
    const page = loadContentScript();
    const editor = fakeEditor('Same');
    fire(page, 'handleEditableFocusIn', { target: editor });
    fire(page, 'handleEditableFocusOut', { target: editor });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('focus events from inside the region are credited to the region itself', async () => {
    const page = loadContentScript();
    const editor = fakeEditor('a');
    const inner = fakeElement({ id: 'inner', isContentEditable: true, parentElement: editor });
    fire(page, 'handleEditableFocusIn', { target: inner });
    editor.innerText = 'ab';
    fire(page, 'handleEditableFocusOut', { target: inner });
    await flush();

    assert.equal(page.sent[0].data.xpath, `//*[@id="${editor.id}"]`);
});

test('leaving an element that was never focused as an editor reports nothing', async () => {
    const page = loadContentScript();
    fire(page, 'handleEditableFocusOut', { target: fakeEditor('x') });
    fire(page, 'handleEditableFocusOut', { target: fakeElement({ id: 'plain' }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('an edit is reported once, not again on a later blur with the same text', async () => {
    const page = loadContentScript();
    const editor = fakeEditor('a');
    fire(page, 'handleEditableFocusIn', { target: editor });
    editor.innerText = 'ab';
    fire(page, 'handleEditableFocusOut', { target: editor });
    fire(page, 'handleEditableFocusOut', { target: editor });
    await flush();

    assert.equal(page.endpoints().length, 1);
});

// ---------------------------------------------------------------- drag and drop

test('a drag that is dropped on another element is reported with both xpaths', async () => {
    const page = loadContentScript();
    fire(page, 'handleDragStart', { target: fakeElement({ id: 'card-1' }) });
    fire(page, 'handleDrop', { target: fakeElement({ id: 'column-2' }) });
    await flush();

    assert.deepEqual(page.endpoints(), ['/drag-info']);
    assert.deepEqual(plain(page.sent[0].data), { sourceXpath: '//*[@id="card-1"]', targetXpath: '//*[@id="column-2"]' });
});

test('a drop with no drag started on the page (a file from the desktop) is ignored', async () => {
    const page = loadContentScript();
    fire(page, 'handleDrop', { target: fakeElement({ id: 'zone' }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a drag that ends without a drop is forgotten, so a later foreign drop is still ignored', async () => {
    const page = loadContentScript();
    fire(page, 'handleDragStart', { target: fakeElement({ id: 'card-1' }) });
    fire(page, 'handleDragEnd', {});
    fire(page, 'handleDrop', { target: fakeElement({ id: 'zone' }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('dropping an element onto itself is not a move', async () => {
    const page = loadContentScript();
    const card = fakeElement({ id: 'card-1' });
    fire(page, 'handleDragStart', { target: card });
    fire(page, 'handleDrop', { target: card });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('dragging selected text, whose source is a text node, is credited to its parent element', async () => {
    const page = loadContentScript();
    const paragraph = fakeElement({ id: 'para' });
    fire(page, 'handleDragStart', { target: { nodeType: 3, parentElement: paragraph } });
    fire(page, 'handleDrop', { target: fakeElement({ id: 'box' }) });
    await flush();

    assert.equal(page.sent[0].data.sourceXpath, '//*[@id="para"]');
});

test('a drag between elements whose xpaths cannot be computed is not reported', async () => {
    const page = loadContentScript();
    fire(page, 'handleDragStart', { target: fakeElement({ id: '' }) });
    fire(page, 'handleDrop', { target: fakeElement({ id: 'box' }) });
    await flush();

    assert.deepEqual(page.endpoints(), []);
});

test('a pending scroll is reported before the drop that follows it', async () => {
    const page = loadContentScript();
    page.window.scrollY = 250;
    fire(page, 'handleScroll', { target: page.document });
    fire(page, 'handleDragStart', { target: fakeElement({ id: 'a' }) });
    fire(page, 'handleDrop', { target: fakeElement({ id: 'b' }) });
    await flush();

    assert.deepEqual(page.endpoints(), ['/scroll-info', '/drag-info']);
});

// ------------------------------------------------------------------- relay

// ------------------------------------------------------------------ Enter key

function fakeField(props = {}) {
    return fakeElement({ tagName: 'INPUT', id: `field-${++uniqueId}`, value: '', defaultValue: '', getAttribute: (name) => (name === 'type' ? 'search' : null), ...props });
}

test('Enter in a text field reports what was typed, then the key', async () => {
    const page = loadContentScript();
    const field = fakeField({ value: 'hola' });
    fire(page, 'handleKeyDown', { key: 'Enter', target: field });
    fire(page, 'handleInputCommit', { target: field });   // the change Enter also fires: same value, not again
    await flush();

    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info']);
    assert.equal(page.sent[0].data.text, 'hola');
    assert.deepEqual(plain(page.sent[1].data), { key: 'Enter' });
});

test('Enter in a field whose text was already reported reports only the key', async () => {
    const page = loadContentScript();
    const field = fakeField({ value: 'hola' });
    fire(page, 'handleInputCommit', { target: field });
    fire(page, 'handleKeyDown', { key: 'Enter', target: field });
    await flush();
    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info']);
});

test('other keys, Enter in a textarea, and Enter while composing text are not reported', async () => {
    const page = loadContentScript();
    fire(page, 'handleKeyDown', { key: 'a', target: fakeField({ value: 'a' }) });
    fire(page, 'handleKeyDown', { key: 'Enter', target: fakeField({ tagName: 'TEXTAREA', value: 'line' }) });
    fire(page, 'handleKeyDown', { key: 'Enter', isComposing: true, target: fakeField({ value: 'にほん' }) });
    await flush();
    assert.deepEqual(page.endpoints(), []);
});

// ---------------------------------------------------------------- double click

test('a double click is its first click, then the double click; its second click is not reported on its own', async () => {
    // What a person's double click gives a page: click (detail 1), click (detail 2), dblclick.
    const page = loadContentScript();
    const item = fakeElement({ tagName: 'LI', id: 'report' });
    fire(page, 'handleClick', { target: item, detail: 1 });
    fire(page, 'handleClick', { target: item, detail: 2 });
    fire(page, 'handleDoubleClick', { target: item, detail: 2 });
    fire(page, 'handleClick', { target: item, detail: 3 });               // a third, as in a triple click
    await flush();
    assert.deepEqual(page.endpoints(), ['/tag-info', '/tag-info']);
    assert.equal(page.sent[0].data.double, undefined);
    assert.equal(page.sent[1].data.double, true);
    assert.equal(page.sent[1].data.xpath, '//*[@id="report"]');
});

test('a double click on the bare page, or with no session recording, is not reported', async () => {
    const page = loadContentScript();
    page.run('handleDoubleClick({ target: document.body, detail: 2 })');
    const idle = loadContentScript({ recording: false });
    fire(idle, 'handleDoubleClick', { target: fakeElement({ id: 'x' }), detail: 2 });
    await flush();
    assert.deepEqual(page.endpoints(), []);
    assert.deepEqual(idle.endpoints(), []);
});

// ---------------------------------------------------------------- Escape key

test('Escape is reported wherever it is pressed: closing a dialog, a menu', async () => {
    const page = loadContentScript();
    fire(page, 'handleKeyDown', { key: 'Escape', target: fakeElement({ tagName: 'DIV', id: 'dialogo' }) });
    await flush();
    assert.deepEqual(page.endpoints(), ['/key-info']);
    assert.deepEqual(plain(page.sent[0].data), { key: 'Escape' });
});

test('Escape in a text field reports what was typed first, so the replay types it before pressing Escape', async () => {
    // A list of suggestions closed with Escape, or a search field it empties.
    const page = loadContentScript();
    fire(page, 'handleKeyDown', { key: 'Escape', target: fakeField({ value: 'Ing' }) });
    await flush();
    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info']);
    assert.equal(page.sent[0].data.text, 'Ing');
});

test('Escape in an editor (contenteditable) reports its text first, and leaving it then reports nothing more', async () => {
    // A mention or emoji list closed with Escape while writing a comment.
    const page = loadContentScript();
    const editor = fakeEditor('');
    fire(page, 'handleEditableFocusIn', { target: editor });
    editor.innerText = 'Hola @ana';
    fire(page, 'handleKeyDown', { key: 'Escape', target: editor });
    fire(page, 'handleEditableFocusOut', { target: editor });
    await flush();
    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info']);
    assert.equal(page.sent[0].data.text, 'Hola @ana');

    // Text written after the Escape is reported when focus leaves, as always.
    fire(page, 'handleEditableFocusIn', { target: editor });
    fire(page, 'handleKeyDown', { key: 'Escape', target: editor });
    editor.innerText = 'Hola @ana, mira esto';
    fire(page, 'handleEditableFocusOut', { target: editor });
    await flush();
    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info', '/key-info', '/input-info']);
    assert.equal(page.sent[3].data.text, 'Hola @ana, mira esto');
});

test('Escape held down, while composing text, or with no session recording is not reported', async () => {
    const page = loadContentScript();
    fire(page, 'handleKeyDown', { key: 'Escape', repeat: true, target: fakeElement({ tagName: 'DIV' }) });
    fire(page, 'handleKeyDown', { key: 'Escape', isComposing: true, target: fakeField({ value: 'にほん' }) });
    const idle = loadContentScript({ recording: false });
    fire(idle, 'handleKeyDown', { key: 'Escape', target: fakeElement({ tagName: 'DIV' }) });
    await flush();
    assert.deepEqual(page.endpoints(), []);
    assert.deepEqual(idle.endpoints(), []);
});

test('Escape in a password field reports only the key, never what was typed', async () => {
    const page = loadContentScript();
    const field = fakeField({ value: 'secreto', getAttribute: (name) => (name === 'type' ? 'password' : null) });
    fire(page, 'handleKeyDown', { key: 'Escape', target: field });
    await flush();
    assert.deepEqual(page.endpoints(), ['/key-info']);
    assert.equal(JSON.stringify(page.sent).includes('secreto'), false);
});

// ------------------------------------------------- reload and the address bar

test("the browser's reload and an address typed in the address bar or a bookmark are recorded", async () => {
    const background = loadBackground();
    await background.navigate('/inicio');
    await background.navigate('/inicio', { reload: true });
    await background.navigate('https://example.com/buscar?q=a', { transition: 'typed', qualifiers: ['from_address_bar'] });
    await background.navigate('https://www.google.com/search?q=uniandes', { transition: 'generated', qualifiers: ['from_address_bar'] });
    await background.navigate('https://example.com/favorito', { transition: 'auto_bookmark' });
    assert.deepEqual(plain(background.pageSteps()), [
        { action: 'reload' },
        { action: 'navigate', url: 'https://example.com/buscar?q=a' },
        { action: 'navigate', url: 'https://www.google.com/search?q=uniandes' },
        { action: 'navigate', url: 'https://example.com/favorito' },
    ]);
});

test('a page that reloads or moves itself, a link, a form, and the browser\'s own pages are not recorded as page steps', async () => {
    // Measured in Chromium: location.reload() and location.href = ... from a
    // script are "link" with "client_redirect"; the click that ran them replays them.
    const background = loadBackground();
    await background.navigate('/inicio', { qualifiers: ['client_redirect'] });
    await background.navigate('/enviado', { transition: 'form_submit' });
    await background.navigate('/otra');
    await background.navigate('chrome://settings/', { transition: 'typed', qualifiers: ['from_address_bar'] });
    await background.navigate('about:blank', { transition: 'typed' });
    assert.deepEqual(background.pageSteps(), []);
});

test('an address typed in a session tab is followed by Back to the page it left', async () => {
    const background = loadBackground({ sessionActive: false, tabUrl: '/inicio' });
    background.startSession(1);
    await background.navigate('https://example.com/otra', { transition: 'typed' });
    await background.navigate('/inicio', { backForward: true });
    // The addresses the page went to come after each (the harness's '/inicio' is no web address).
    assert.deepEqual(background.steps(), ['/page-info', '/address-info', '/history-info']);
    assert.deepEqual(background.historyReports(), ['back']);
});

// --------------------------------------------------------- the page's address

const addresses = (background) => background.requests.filter(r => r.url.endsWith('/address-info')).map(r => r.body.url);

test('where a link, Back or a single-page app took the page is reported for the replay to check, after its step', async () => {
    const background = loadBackground({ sessionActive: false, tabUrl: 'https://site.test/a' });
    background.startSession(1);
    await background.navigate('https://site.test/b');                                   // a link
    await background.navigate('https://site.test/b?tab=2', { transition: 'link' });     // the app changing its address
    await background.navigate('https://site.test/a', { backForward: true });            // Back, two entries
    await background.navigate('file:///tmp/x.html');                                    // no web address
    assert.deepEqual(addresses(background), ['https://site.test/b', 'https://site.test/b?tab=2', 'https://site.test/a']);
    assert.deepEqual(background.steps(), ['/address-info', '/address-info', '/history-info', '/history-info', '/address-info']);
});

test("a tab closed right after a click in it is closed after that click, even when the click is answered slowly", async () => {
    // A page's own "Close window" button: the click, then the tab going away.
    const background = loadBackground({ held: ['/tag-info'] });
    background.startSession(1);
    await background.openTab(1, 2);
    for (let i = 0; i < 30; i++) await flush();
    background.reportFrom(2, '/tag-info');
    background.closeTab(2);
    for (let i = 0; i < 30; i++) await flush();
    background.answer('/tag-info');
    for (let i = 0; i < 30; i++) await flush();
    assert.deepEqual(background.steps().filter(step => step !== '/address-info'), ['/tag-info', 'close 2']);
});

test('the address a click took the page to is written after that click, even when the text typed before it is answered slowly', async () => {
    // A search suggestion: the text typed, the click, then the new page. The
    // reports wait for one another; the new page's address got ahead of the click.
    const background = loadBackground({ held: ['/input-info'] });
    background.reportFrom(1, '/input-info');
    background.reportFrom(1, '/tag-info');
    background.navigate('https://site.test/results?q=civil');
    for (let i = 0; i < 30; i++) await flush();
    background.answer('/input-info');
    for (let i = 0; i < 30; i++) await flush();
    assert.deepEqual(background.steps(), ['/input-info', '/tag-info', '/address-info']);
});

test("the value of a secret in an address never leaves the browser: a password sent by GET, a sign-in code, a token", async () => {
    const background = loadBackground({ sessionActive: false, tabUrl: 'https://site.test/a' });
    background.startSession(1);
    await background.navigate('https://site.test/login?user=ana&password=hunter2', { transition: 'form_submit' });
    await background.navigate('https://site.test/callback?code=4%2F0Ab&state=xyz&lang=es');
    await background.navigate('https://site.test/app#access_token=eyJhbGci&token_type=Bearer');
    await background.navigate('https://site.test/search?q=code+review');               // a search for the word "code" is no secret
    assert.deepEqual(addresses(background), [
        'https://site.test/login?user=ana&password=*',
        'https://site.test/callback?code=*&state=*&lang=es',
        'https://site.test/app#access_token=*&token_type=Bearer',
        'https://site.test/search?q=code+review',
    ]);
    for (const secret of ['hunter2', '4%2F0Ab', 'xyz', 'eyJhbGci']) {
        assert.equal(JSON.stringify(background.requests).includes(secret), false, secret);
    }
});

test('a tab the replay is not acting on is not checked: one loading behind, one opened by hand', async () => {
    const background = loadBackground({ sessionActive: false, tabUrl: 'https://site.test/a' });
    background.startSession(1);
    await background.openTab(1, 2);                                                      // Cmd+click: the replay follows it...
    await background.navigate('https://site.test/new', { tabId: 2 });
    background.activateTab(1);                                                           // ...but the user stays in the first tab
    for (let i = 0; i < 30; i++) await flush();
    await background.navigate('https://site.test/new?more=1', { tabId: 2 });             // still loading behind
    await background.navigate('https://elsewhere.test/', { tabId: 9 });                  // a tab opened by hand
    assert.deepEqual(addresses(background), ['https://site.test/new']);
});

test('what is done in a tab opened by hand is not recorded: the replay has no such tab', async () => {
    const background = loadBackground({ sessionActive: false });
    background.startSession(1);
    for (let i = 0; i < 30; i++) await flush();
    await background.navigate('/ayuda', { tabId: 7 });
    await background.navigate('/ayuda', { tabId: 7, reload: true });
    await background.navigate('https://example.com/', { tabId: 7, transition: 'typed' });
    await background.navigate('/ayuda', { tabId: 7, backForward: true });
    assert.deepEqual(background.steps(), []);
});

// --------------------------------------------------------- browser Back/Forward

test("the browser's Back and Forward are recorded from the browser, one step per page moved", async () => {
    const background = loadBackground();
    for (const url of ['/inicio', '/documento.pdf', '/eventos']) await background.navigate(url);
    await background.navigate('/documento.pdf', { backForward: true });   // Back
    await background.navigate('/eventos', { backForward: true });         // Forward
    await background.navigate('/inicio', { backForward: true });          // two back, from the Back button's list
    assert.deepEqual(background.historyReports(), ['back', 'forward', 'back', 'back']);
});

test("the page's own history.back(), reloads, links and frames are not recorded as Back or Forward", async () => {
    const background = loadBackground();
    for (const url of ['/inicio', '/eventos']) await background.navigate(url);
    background.pageMoved();                                               // its "Volver" button: the click is the step
    await background.navigate('/inicio', { backForward: true });
    await background.navigate('/inicio', { reload: true });
    await background.navigate('/anuncio', { frameId: 3 });
    assert.deepEqual(background.historyReports(), []);

    background.advance(5000);                                             // a later Back, by the user
    await background.navigate('/eventos', { backForward: true });         // (Forward, in fact)
    assert.deepEqual(background.historyReports(), ['forward']);
});

test("the browser's Back after a click that loaded a page reaches the backend after that click, however slow its answer", async () => {
    const background = loadBackground({ held: ['/tag-info'] });
    for (const url of ['/inicio', '/eventos']) await background.navigate(url);
    background.reportFrom(1, '/tag-info');                            // a click, still unanswered
    background.navigate('/inicio', { backForward: true });            // then Back
    for (let i = 0; i < 30; i++) await flush();
    assert.deepEqual(background.steps(), ['/tag-info']);

    background.answer('/tag-info');
    for (let i = 0; i < 30; i++) await flush();
    assert.deepEqual(background.steps(), ['/tag-info', '/history-info']);
});

test('which way the tab went is still known after Chrome restarts the background worker', async () => {
    const before = loadBackground();
    for (const url of ['/inicio', '/documento.pdf']) await before.navigate(url);
    const after = loadBackground({ storage: before.storage });
    await after.navigate('/inicio', { backForward: true });
    assert.deepEqual(after.historyReports(), ['back']);
});

test('no address of any tab is kept while no session is recording', async () => {
    const background = loadBackground({ sessionActive: false });
    for (const url of ['/correo', '/banco']) await background.navigate(url);
    assert.deepEqual(plain(background.tabHistories()), {});
});

test('a Back to the page where Play was pressed is recorded, and Stop forgets every address', async () => {
    const background = loadBackground({ sessionActive: false, tabUrl: '/inicio' });
    background.startSession(1);
    await background.navigate('/eventos');
    await background.navigate('/inicio', { backForward: true });
    await background.navigate('/eventos', { backForward: true });
    assert.deepEqual(background.historyReports(), ['back', 'forward']);

    background.stopSession();
    await flush();
    await flush();
    assert.deepEqual(plain(background.tabHistories()), {});
});

test("a tab's list of addresses stops growing, and Back still works", async () => {
    const background = loadBackground();
    for (let page = 1; page <= 80; page++) await background.navigate(`/pagina-${page}`);
    const kept = background.tabHistories()['1'];
    assert.equal(kept.urls.length, 50);
    assert.equal(kept.urls.at(-1), '/pagina-80');

    await background.navigate('/pagina-78', { backForward: true });
    assert.deepEqual(background.historyReports(), ['back', 'back']);
});

// ---------------------------------------------------------------- tabs

// Lets background.js finish the tab updates it queued.
const settled = async () => { for (let i = 0; i < 30; i++) await flush(); };

test('a tab a link opened, then closed, is one "close" step: the replay is back in the first tab', async () => {
    // As on bingofopre.uniandes.edu.co: "Comprar aquí" opens /checkout in a new tab.
    const background = loadBackground();
    background.startSession(1);
    await background.reportFrom(1);              // the click on the link
    await background.openTab(1, 2);              // its new tab, which the replay moves to by itself
    background.activateTab(2);
    await background.reportFrom(2, '/scroll-info');
    background.closeTab(2);
    background.activateTab(1);                   // Chrome brings the first tab back
    await settled();
    await background.reportFrom(1);              // the next click, in the first tab

    assert.deepEqual(background.steps(), ['/tag-info', '/scroll-info', 'close 2', '/tag-info']);
});

test('a tab opened in the background (Cmd+click) is followed by a switch back when the first tab is used', async () => {
    const background = loadBackground();
    background.startSession(1);
    await background.openTab(1, 2);
    await background.reportFrom(1);
    assert.deepEqual(background.steps(), ['switch 1', '/tag-info']);
});

test('going back to an earlier tab is a switch, numbered by the order the tabs opened in', async () => {
    const background = loadBackground();
    background.startSession(1);
    await background.openTab(1, 7);
    await background.openTab(7, 9);
    background.activateTab(7);
    await settled();
    background.closeTab(1);
    await settled();
    await background.reportFrom(9);
    // Tab 7 was the second to open; once tab 1 closed, 9 is the second left.
    assert.deepEqual(background.steps(), ['switch 2', 'close 1', 'switch 2', '/tag-info']);
});

test('closing the last tab is not recorded, and tabs outside the session are ignored', async () => {
    const background = loadBackground();
    background.startSession(1);
    background.activateTab(5);                   // a tab that was open before Play
    await background.reportFrom(5);
    background.closeTab(5);
    background.closeTab(1);
    await settled();
    assert.deepEqual(background.steps(), ['/tag-info']);
});

test('the session\'s tabs are still known after Chrome restarts the background worker', async () => {
    const before = loadBackground();
    before.startSession(1);
    await before.openTab(1, 2);
    await settled();
    const after = loadBackground({ storage: before.storage });
    after.closeTab(2);
    await settled();
    assert.deepEqual(after.steps(), ['close 2']);
});

test('tab steps are not sent once the session has stopped', async () => {
    const background = loadBackground();
    background.startSession(1);
    background.stopSession();
    await background.openTab(1, 2);
    background.closeTab(2);
    await settled();
    assert.deepEqual(background.steps(), []);
});

test('history moves are only sent while a session is recording', async () => {
    const background = loadBackground({ sessionActive: false });
    for (const url of ['/inicio', '/documento.pdf']) await background.navigate(url);
    await background.navigate('/inicio', { backForward: true });
    assert.deepEqual(background.historyReports(), []);
});

test("the page tells the browser when it moved by itself, and commits the focused field before the browser's moves", async () => {
    const page = loadContentScript();
    page.window.navigation = { currentEntry: { index: 3 } };
    fire(page, 'handleNavigate', { navigationType: 'traverse', userInitiated: false, destination: { index: 2 } });
    page.document.activeElement = fakeField({ value: 'hola' });
    fire(page, 'handleNavigate', { navigationType: 'traverse', userInitiated: true, destination: { index: 2 } });
    fire(page, 'handleNavigate', { navigationType: 'push', userInitiated: true, destination: { index: 4 } });
    await flush();

    assert.deepEqual(plain(page.sent.map(message => message.type === 'EYENAV_REPORT' ? message.endpoint : message.type)),
        ['EYENAV_PAGE_MOVED', '/input-info']);
});

test('the relay passes the select, scroll, drag, key and history reports through', async () => {
    for (const endpoint of ['/select-info', '/scroll-info', '/drag-info', '/key-info', '/history-info']) {
        const background = loadBackground();
        const response = await background.report(endpoint);
        assert.equal(response.success, true, endpoint);
        assert.ok(background.requests.some(r => r.url.endsWith(endpoint)), endpoint);
    }
});

// ------------------------------------------------------------------- replay steps

test('the select step waits for the dropdown, then picks the option by its visible text', async () => {
    const log = [];
    const { steps } = loadStepsWithPage();
    await steps['I select {string} in the dropdown with xpath {string}'].call(
        { driver: makeDriver(log, { renderAfterCalls: 3 }) }, 'Colombia', '//*[@id="country"]');

    assert.deepEqual(names(log), ['waitUntil', 'selectByVisibleText']);
    assert.equal(log[1][1], 'Colombia');
});

test('the page scroll step scrolls the window to the recorded position', async () => {
    const log = [];
    const { steps, page } = loadStepsWithPage();
    await steps['I scroll the page to {int},{int}'].call({ driver: makeDriver(log) }, 0, 1200);

    assert.deepEqual(plain(page.calls), [['window.scrollTo', 0, 1200]]);
});

test('the element scroll step waits for the element, then scrolls that element', async () => {
    const log = [];
    const { steps } = loadStepsWithPage();
    await steps['I scroll the element with xpath {string} to {int},{int}'].call(
        { driver: makeDriver(log, { renderAfterCalls: 2 }) }, '//*[@id="list"]', 0, 320);

    assert.deepEqual(names(log), ['waitUntil', 'execute', 'element.scrollTo']);
    assert.deepEqual(plain(log[2].slice(1)), [0, 320]);
});

test('the drag step waits for both elements, then drags the first onto the second', async () => {
    const log = [];
    const { steps } = loadStepsWithPage();
    await steps['I drag the element with xpath {string} onto the element with xpath {string}'].call(
        { driver: makeDriver(log) }, '//li[1]', '//li[2]');

    assert.deepEqual(names(log), ['waitUntil', 'waitUntil', 'dragAndDrop']);
});

test('the new element steps fail with a clear message when the element never appears', async () => {
    const { steps } = loadStepsWithPage();
    const never = () => ({ driver: makeDriver([], { renderAfterCalls: Infinity }) });
    await assert.rejects(steps['I select {string} in the dropdown with xpath {string}'].call(never(), 'A', '//*[@id="ghost"]'),
        /No element found for xpath/);
    await assert.rejects(steps['I scroll the element with xpath {string} to {int},{int}'].call(never(), '//*[@id="ghost"]', 0, 1),
        /No element found for xpath/);
    await assert.rejects(steps['I drag the element with xpath {string} onto the element with xpath {string}'].call(never(), '//a', '//b'),
        /No element found for xpath/);
});

// ------------------------------------------------ while no session is recording

test('while no session is recording, no locator is worked out and nothing is reported', async () => {
    const page = loadContentScript({ recording: false });
    page.run("getXPath = getShadowSelector = () => { throw new Error('a locator was worked out'); }");
    const field = fakeField({ value: 'hola' });
    const editor = fakeElement({ isContentEditable: true, innerText: 'antes' });

    fire(page, 'handleClick', { target: fakeElement({ tagName: 'BUTTON', id: 'idle-button' }) });
    fire(page, 'handleInputCommit', { target: field });
    fire(page, 'handleKeyDown', { key: 'Enter', target: field });
    page.window.scrollY = 300;
    fire(page, 'handleScroll', { target: page.document });
    page.window.innerWidth = 900;
    page.resize();
    fire(page, 'handleEditableFocusIn', { target: editor });
    editor.innerText = 'después';
    fire(page, 'handleEditableFocusOut', { target: editor });
    fire(page, 'handleDragStart', { target: fakeElement({ id: 'idle-source' }) });
    fire(page, 'handleDrop', { target: fakeElement({ id: 'idle-target' }) });
    fire(page, 'handleNavigate', { navigationType: 'traverse', userInitiated: false });
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.sent, []);
});

test('Play and Stop reach the page: only what happens in between is reported', async () => {
    const page = loadContentScript({ recording: false });
    page.click();
    page.announceRecording(true);
    page.click();
    page.announceRecording(false);
    page.click();
    await flush();
    assert.deepEqual(page.endpoints(), ['/tag-info']);
});

test('until background.js answers, the page reports; an answer older than a Stop does not undo it', async () => {
    const page = loadContentScript({ recording: 'later' });
    page.click();                      // not known yet: a report too many beats a step lost
    page.announceRecording(false);     // Stop
    page.answerRecording(true);        // the answer to the question asked when the page loaded
    page.click();
    await flush();
    assert.deepEqual(page.endpoints(), ['/tag-info']);
});

test('a scroll still settling when Stop is pressed is dropped', async () => {
    const page = loadContentScript();
    page.window.scrollY = 500;
    fire(page, 'handleScroll', { target: page.document });
    page.announceRecording(false);
    page.clock.advance(1000);
    await flush();
    assert.deepEqual(page.endpoints(), []);
});
