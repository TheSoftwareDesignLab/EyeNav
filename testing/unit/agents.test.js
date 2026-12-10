// Run from the repo root:  node --test testing/unit/*.test.js
//
// The guides for AI agents (AGENTS.md, docs/agents/, .claude/skills/) still
// describe the code: every step definition, event type, backend route and
// bench scenario that exists is in them, nothing they list is gone, and
// every file, heading and npm script they point to is there. A guide that
// describes a project that no longer exists is worse than none: an agent
// trusts it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repo = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(repo, ...parts), 'utf8');
const GUIDES = path.join('docs', 'agents');
const SKILLS = path.join('.claude', 'skills');

// Only the guides and the skills' folders: a file a system leaves next to
// them (macOS's .DS_Store, an editor's backup) is neither.
const guideNames = () => fs.readdirSync(path.join(repo, GUIDES)).filter(name => name.endsWith('.md'));
const skillNames = () => fs.readdirSync(path.join(repo, SKILLS), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);

/** Every Markdown file of the guides, as paths from the repository's root. */
function guideFiles() {
    return ['AGENTS.md', ...guideNames().map(name => path.join(GUIDES, name)), ...skillNames().map(name => path.join(SKILLS, name, 'SKILL.md'))];
}

/** The rows of the first Markdown table after `heading`, as arrays of cells. */
function tableAfter(markdown, heading) {
    const start = markdown.indexOf(`\n${heading}\n`);
    assert.notEqual(start, -1, `no heading "${heading}"`);
    const lines = markdown.slice(start).split('\n');
    const first = lines.findIndex(line => line.startsWith('|'));
    const rows = [];
    for (const line of lines.slice(first + 2)) {
        if (!line.startsWith('|')) break;
        rows.push(line.slice(1, -1).split(' | ').map(cell => cell.trim()));
    }
    return rows;
}

/** The text between backticks of a cell, or null. */
const code = (cell) => (/^`([^`]+)`$/.exec(cell) || [])[1] || null;

/** What GitHub makes of a heading for its #anchor. */
function slug(heading) {
    return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

test('every step definition is in the step table of recorded-tests.md, and every step there exists', () => {
    const defined = [...read('testing', 'features', 'web', 'step_definitions', 'step.js').matchAll(/^(?:Given|When|Then)\('([^']+)'/gm)].map(match => match[1]);
    assert.ok(defined.length > 30, 'step.js was not read');
    // Kraken's own step, the one every recording opens its first page with (kraken-node's lib/steps/web.js).
    const kraken = ['I navigate to page {kraken-string}'];
    const documented = tableAfter(read(GUIDES, 'recorded-tests.md'), '## Every step').map(([step]) => code(step));

    assert.deepEqual([...defined, ...kraken].filter(step => !documented.includes(step)), [], 'steps missing from docs/agents/recorded-tests.md');
    assert.deepEqual(documented.filter(step => !defined.includes(step) && !kraken.includes(step)), [],
        'steps in docs/agents/recorded-tests.md that step.js no longer defines');
});

test("every event type is in recorded-tests.md's step table", () => {
    const model = read('backend', 'event_model.py');
    const allowed = /ALLOWED_TYPES_BY_SOURCE = \{([\s\S]*?)\n\}/.exec(model)[1];
    const types = new Set([...allowed.matchAll(/"(\w+)"(?!:)/g)].map(match => match[1]));
    assert.ok(types.has('click') && types.has('go'), 'event_model.py was not read');
    const documented = new Set(tableAfter(read(GUIDES, 'recorded-tests.md'), '## Every step').map(([, event]) => code(event)));

    assert.deepEqual([...types].filter(type => !documented.has(type)), [], 'event types missing from docs/agents/recorded-tests.md');
});

test('every backend route is in architecture.md, and every capture route there exists', () => {
    const routes = [...read('backend', 'main.py').matchAll(/@app\.route\('([^']+)'/g)].map(match => match[1]);
    assert.ok(routes.includes('/tag-info'), 'main.py was not read');
    const architecture = read(GUIDES, 'architecture.md');
    const captureRoutes = tableAfter(architecture, '### The capture routes').map(([route]) => code(route));

    assert.deepEqual(routes.filter(route => !architecture.includes(`\`${route}\``)), [], 'routes missing from docs/agents/architecture.md');
    assert.deepEqual(captureRoutes.filter(route => !routes.includes(route)), [], 'routes in docs/agents/architecture.md that main.py no longer has');
});

test("every bench scenario is in playwright.md's table, and every scenario there exists", () => {
    const scenarios = require(path.join(repo, 'testing', 'evaluation', 'bench', 'scenarios.js')).map(({ name }) => name);
    const documented = tableAfter(read(GUIDES, 'playwright.md'), '### The scenarios').map(([name]) => code(name));

    assert.deepEqual(scenarios.filter(name => !documented.includes(name)), [], 'scenarios missing from docs/agents/playwright.md');
    assert.deepEqual(documented.filter(name => !scenarios.includes(name)), [], 'scenarios in docs/agents/playwright.md that scenarios.js no longer has');
});

test('every link in the guides leads to a file that exists, and to a heading it has', () => {
    const broken = [];
    for (const file of guideFiles()) {
        for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
            if (/^[a-z]+:/.test(target)) continue;
            const [linked, anchor] = target.split('#');
            const resolved = linked ? path.join(path.dirname(file), linked) : file;
            if (!fs.existsSync(path.join(repo, resolved))) {
                broken.push(`${file}: ${target} (no such file)`);
            } else if (anchor && resolved.endsWith('.md')) {
                const headings = [...read(resolved).matchAll(/^#{1,6} (.+)$/gm)].map(match => slug(match[1]));
                if (!headings.includes(anchor)) broken.push(`${file}: ${target} (no such heading)`);
            }
        }
    }
    assert.deepEqual(broken, []);
});

test('every npm script the guides run exists', () => {
    const scripts = new Set(['', 'testing', 'environment'].flatMap(dir => Object.keys(JSON.parse(read(dir, 'package.json')).scripts || {})));
    const missing = guideFiles().flatMap(file => [...read(file).matchAll(/npm run ([\w-]+)/g)].map(match => match[1]).filter(name => !scripts.has(name)).map(name => `${file}: npm run ${name}`));
    assert.deepEqual(missing, []);
});

test('every skill names itself and says when to use it, and AGENTS.md lists it', () => {
    const agents = read('AGENTS.md');
    for (const name of skillNames()) {
        const skill = read(SKILLS, name, 'SKILL.md');
        const front = /^---\n([\s\S]*?)\n---\n/.exec(skill);
        assert.ok(front, `${name}: no frontmatter`);
        assert.match(front[1], new RegExp(`^name: ${name}$`, 'm'), `${name}: its name is not its folder's`);
        assert.match(front[1], /^description: \S.{40,}$/m, `${name}: no description`);
        assert.ok(agents.includes(`(.claude/skills/${name}/SKILL.md)`), `${name}: not listed in AGENTS.md`);
    }
});

test('AGENTS.md lists every guide, CLAUDE.md loads it, and its map has every folder of the repository', () => {
    const agents = read('AGENTS.md');
    for (const name of guideNames()) {
        assert.ok(agents.includes(`(docs/agents/${name})`), `${name}: not listed in AGENTS.md`);
    }
    assert.match(read('CLAUDE.md'), /^@AGENTS\.md$/m);

    let tracked;
    try {
        tracked = execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' });
    } catch {
        return;   // not a git checkout: there is no list of the repository's own folders
    }
    const folders = new Set(tracked.split('\n').filter(file => file.includes('/')).map(file => file.split('/')[0]));
    assert.deepEqual([...folders].filter(folder => !agents.includes(`](${folder}/`)), [], 'folders missing from the map in AGENTS.md');
});
