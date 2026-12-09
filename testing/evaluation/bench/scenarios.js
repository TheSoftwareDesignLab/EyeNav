/**
 * What the bench records on its site (site.js): each scenario starts on one
 * of its pages and does what a person would, through Playwright - real
 * clicks, keys and mouse wheel in the clean recording browser, with EyeNav
 * recording. `covers` says which recorded actions it is there for.
 *
 * Each act(page, browser) gets the scenario's tab and:
 *   browser.reload()          the browser's reload button
 *   browser.typeAddress(path) an address typed in the address bar
 *   browser.back(), forward() the browser's Back and Forward
 *   browser.pause(ms)         a person's pause between two actions
 */
module.exports = [
    {
        name: 'form',
        start: '/form',
        covers: 'typing, a <select>, a checkbox through its label, text on several lines, a form sent by POST',
        async act(page, browser) {
            await page.click('#name');
            await page.keyboard.type('Ana María');
            await browser.pause();
            await page.selectOption('#country', 'Colombia');
            await browser.pause();
            await page.click('label[for="news"]');
            await browser.pause();
            await page.click('#notes');
            await page.keyboard.type('First line');
            await page.keyboard.press('Enter');
            await page.keyboard.type('C:\\Users\\ana "quoted"');
            await browser.pause();
            await page.click('button[type="submit"]');
            await page.waitForURL('**/form/sent');
        },
    },
    {
        name: 'search',
        start: '/search',
        covers: 'text typed and a suggestion clicked right away, which loads another page at once',
        async act(page) {
            await page.click('#q');
            await page.keyboard.type('Civ');
            // At once, as a quick person does: the click's page then replaces
            // this one before the typed text has gone through, the race that
            // lost the click while content.js waited between reports.
            await page.click('#suggestions b');
            await page.waitForURL('**/search/results**');
        },
    },
    {
        name: 'notice',
        start: '/notice',
        covers: 'Escape, the browser\'s reload, an address typed in the address bar',
        async act(page, browser) {
            await page.keyboard.press('Escape');
            await browser.pause();
            await page.click('#covered');
            await browser.pause();
            await browser.reload();
            await browser.pause();
            await browser.typeAddress('/notice/typed');
            await browser.pause();
            await page.click('text=Arrived');
        },
    },
    {
        name: 'history',
        start: '/history',
        covers: 'links, then the browser\'s Back and Forward',
        async act(page, browser) {
            await page.click('text=Second page');
            await page.waitForURL('**/history/2');
            await browser.pause();
            await page.click('text=Third page');
            await page.waitForURL('**/history/3');
            await browser.pause();
            await browser.back();
            await browser.back();
            await browser.pause();
            await browser.forward();
            await browser.forward();
            await browser.pause();
            await page.click('text=On the third page');
        },
    },
    {
        name: 'menu',
        start: '/menu',
        covers: 'links in menus that open when the mouse is over their entry (CSS :hover and a script), '
            + 'with a hidden phone-only copy of the same links',
        async act(page, browser) {
            await page.hover('text=Programs');
            await browser.pause();
            await page.click('text=Study plan');
            await page.waitForURL('**/menu/plan');
            await browser.pause();
            await page.click('text=On the study plan');
            await browser.pause();
            await page.click('text=Back to the menu');
            await page.waitForURL('**/menu');
            await browser.pause();
            await page.hover('#people');
            await browser.pause();
            await page.click('text=Staff');
            await page.waitForURL('**/menu/staff');
            await browser.pause();
            await page.click('text=On the staff page');
        },
    },
    {
        name: 'tabs',
        start: '/tabs',
        covers: 'a link that opens a new tab, a click in it, closing it, a click back in the first tab',
        async act(page, browser) {
            const [opened] = await Promise.all([page.context().waitForEvent('page'), page.click('text=Open in a new tab')]);
            await opened.waitForLoadState('domcontentloaded');
            await browser.pause();
            await opened.click('text=In the new tab');
            await browser.pause();
            await opened.close();
            await page.bringToFront();
            await browser.pause();
            await page.click('text=In the first tab');
        },
    },
    {
        name: 'dynamic',
        start: '/dynamic',
        covers: 'buttons with ids made up on every load, and a button that appears 1.5 s after the page',
        async act(page, browser) {
            await page.click('text=Tue');
            await browser.pause();
            await page.click('text=Loaded late');
        },
    },
    {
        name: 'components',
        start: '/components',
        covers: 'a button inside a shadow root (a cookie banner), a link drawn on an image (image map)',
        async act(page, browser) {
            await page.click('[data-testid="accept"]');
            await browser.pause();
            const image = await page.locator('img').boundingBox();
            await page.mouse.click(image.x + 300, image.y + 50);   // the right half
            await page.waitForURL('**/components/right');
        },
    },
    {
        name: 'long',
        start: '/long',
        covers: 'scrolling the page and a box of its own with the mouse wheel, clicks far down',
        async act(page, browser) {
            await page.mouse.move(150, 80);                       // over the box
            await page.mouse.wheel(0, 500);
            await browser.pause(1200);
            await page.click('text=Inside the box');
            await page.mouse.move(600, 400);                      // over the page
            await page.mouse.wheel(0, 2500);
            await browser.pause(1200);
            await page.click('text=At the bottom');
        },
    },
    {
        name: 'busy',
        start: '/busy',
        covers: 'what a person waits for or clicks anyway: a cover while the page loads, buttons disabled until ready '
            + '(one through its <fieldset>), a field with its label over it, a button that never stops moving',
        async act(page, browser) {
            await page.waitForSelector('#cover', { state: 'detached' });   // the person waits for "Loading..." to go
            await page.click('text=Continue');
            await page.waitForSelector('#save:enabled');                  // and for Save to be usable
            await browser.pause(300);
            await page.click('text=Save');
            await browser.pause();
            await page.click('#email-label');                             // the label over the empty field
            await page.keyboard.type('ana@example.com');
            await page.click('text=Continue');                            // leaving the field
            await page.waitForSelector('#join:enabled');
            await browser.pause(300);
            await page.click('text=Join');
            await browser.pause();
            await page.click('#offer', { force: true });                  // a person clicks it while it moves
        },
    },
    {
        name: 'double',
        start: '/double',
        covers: 'double clicks: opening a file, a button pressed twice in a row, a word selected and then quoted, '
            + 'and one on a button its first click turns into another',
        async act(page, browser) {
            await page.dblclick('text=Report.pdf');
            await browser.pause();
            await page.dblclick('#plus');
            await browser.pause();
            await page.dblclick('#word');
            await browser.pause();
            await page.click('#quote');
            await browser.pause();
            await page.dblclick('#edit');                                // "Edit" becomes "Save" under the second click
        },
    },
    {
        name: 'editor',
        start: '/editor',
        covers: 'text typed into a rich text editor (contenteditable), Escape in it, a click elsewhere',
        async act(page, browser) {
            await page.click('#editor');
            await page.keyboard.type('Hello @ana');
            await page.keyboard.press('Escape');
            await page.keyboard.type(', look at this');
            await browser.pause();
            await page.click('text=Save');
        },
    },
];
