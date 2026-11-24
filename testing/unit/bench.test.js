// Run from the repo root:  node --test testing/unit/*.test.js
//
// The controlled bench's own logic (testing/evaluation/bench/): what it reads
// from a replay, how it compares what the site received, and its site. The
// bench itself records and replays in real browsers: npm run bench.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArguments, parseReplayOutput, compareRequests } = require('../evaluation/bench/run');
const { startSite, PAGES } = require('../evaluation/bench/site');
const scenarios = require('../evaluation/bench/scenarios');

test("a replay's verdict is read from what testing/replay.js prints", () => {
    assert.deepEqual(parseReplayOutput('Replaying a.feature\nRun 1: passed 7/7 steps\n    report: reports/x\n'),
        { passed: true, steps: 7, text: 'passed 7/7 steps' });
    assert.deepEqual(parseReplayOutput('Run 1: failed at step 3 of 7: And I click on tag with xpath "//a"\n    Error: function timed out\n    report: reports/x\n'),
        { passed: false, steps: 7, text: 'failed at step 3 of 7: And I click on tag with xpath "//a" - Error: function timed out' });
    assert.equal(parseReplayOutput('Kraken produced no report:\nboom').passed, false);
});

test('a replay reproduces the recording only with the same requests in the same order', () => {
    const recorded = ['GET /search', 'GET /search/results?q=Civil Engineering'];
    assert.deepEqual(compareRequests(recorded, [...recorded]), { same: true });
    assert.deepEqual(compareRequests(recorded, ['GET /search']),
        { same: false, at: 2, expected: 'GET /search/results?q=Civil Engineering', got: '(nothing more)' });
    assert.deepEqual(compareRequests(recorded, [recorded[1], recorded[0]]).at, 1);
    assert.equal(compareRequests(recorded, [...recorded, 'POST /extra']).same, false);
});

test('the bench takes how many replays and which scenarios, and refuses anything else', () => {
    const names = scenarios.map(s => s.name);
    assert.deepEqual(parseArguments([], names), { times: 3, only: null });
    assert.deepEqual(parseArguments(['--times', '5', '--only', 'form,search'], names), { times: 5, only: ['form', 'search'] });
    for (const bad of [['--times', '0'], ['--times', 'x'], ['--only', 'nope'], ['--only'], ['--fast']]) {
        assert.throws(() => parseArguments(bad, names), /Usage/, bad.join(' '));
    }
});

test('every scenario starts on a page of the site and says what it covers', () => {
    assert.equal(new Set(scenarios.map(s => s.name)).size, scenarios.length);
    for (const scenario of scenarios) {
        assert.ok(PAGES[scenario.start], scenario.name);
        assert.ok(scenario.covers && typeof scenario.act === 'function', scenario.name);
    }
});

test("every script of the site's pages is valid JavaScript", () => {
    for (const [address, make] of Object.entries(PAGES)) {
        const made = make();
        if (typeof made !== 'string') continue;
        const scripts = [...made.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
        const handlers = [...made.matchAll(/onclick="([^"]*)"/g)].map(match => match[1].replace(/&quot;/g, '"'));
        for (const code of [...scripts, ...handlers]) {
            assert.doesNotThrow(() => new Function(code), `${address}: ${code.trim().slice(0, 80)}`);
        }
    }
});

test("the site serves the same pages on every load, uncached, and keeps every request a page makes", async () => {
    const site = await startSite();
    try {
        const first = await fetch(`${site.url}/form`);
        const second = await fetch(`${site.url}/form`);
        assert.equal(first.headers.get('cache-control'), 'no-store');
        assert.equal(await first.text(), await second.text());
        assert.equal((await fetch(`${site.url}/notice/pressed`, { method: 'POST' })).status, 204);
        await fetch(`${site.url}/form/sent`, { method: 'POST', body: 'notes=First+line%0D%0AC%3A%5Cana' });
        await fetch(`${site.url}/favicon.ico`);
        assert.equal((await fetch(`${site.url}/nowhere`)).status, 404);
        assert.deepEqual(site.requests, [
            'GET /form', 'GET /form', 'POST /notice/pressed', 'POST /form/sent notes=First line\r\nC:\\ana', 'GET /nowhere',
        ]);
    } finally {
        await site.close();
    }
});
