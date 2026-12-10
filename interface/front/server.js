#!/usr/bin/env node
/**
 * EyeNav's control panel: a page on this computer to turn the backend on and
 * off, open the clean recording browser, replay recordings with Kraken and
 * run the project's tests and bench.
 *
 *   npm run front                       opens it in the default browser
 *   npm run front -- --port 5051 --no-open
 *
 * Ctrl+C, or closing its terminal, stops it and everything it started. It
 * only listens on 127.0.0.1, and refuses requests from any other web page:
 * it runs programs on this computer, which a site the user visits must not
 * be able to ask it to.
 */
const fs = require('node:fs');
const http = require('node:http');
const { setTimeout: wait } = require('node:timers/promises');
const path = require('node:path');
const {
    FrontError, projectPaths, listRecordings, readReplayRuns, recordingFile, saveRecording, trashRecording, reportFile,
    benchScenarios, latestBench, readEnvironment, writeEnvironment, openWithSystem,
} = require('./project');
const { defineJob } = require('./jobs');
const { diagnose, copyCommands } = require('./diagnostics');
const { Supervisor } = require('./supervisor');

const DEFAULT_PORT = 5050;
const MAX_BODY = 64 * 1024;
// How long the recordings list waits for reports not read yet before it answers without them.
const READ_REPORTS_WAIT_MS = 400;
const PUBLIC_DIR = path.join(__dirname, 'public');
const USAGE = 'Usage: npm run front [-- --port <n>] [--no-open]';

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.map': 'application/json; charset=utf-8',
};

// The page's own files, and the extension's logo it shares instead of a copy.
const PAGE_FILES = {
    '/': path.join(PUBLIC_DIR, 'index.html'),
    '/style.css': path.join(PUBLIC_DIR, 'style.css'),
    '/app.js': path.join(PUBLIC_DIR, 'app.js'),
    '/strings.js': path.join(PUBLIC_DIR, 'strings.js'),
    '/report.css': path.join(PUBLIC_DIR, 'report.css'),
    '/report.js': path.join(PUBLIC_DIR, 'report.js'),
};

// What a Kraken report page gets when the panel serves it: EyeNav's header,
// type and look (public/report.css and report.js), over Kraken's own.
const REPORT_HEAD = [
    '<link rel="preconnect" href="https://fonts.googleapis.com" />',
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />',
    '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap" rel="stylesheet" />',
    '<link rel="stylesheet" href="/report.css" />',
    '<script type="module" src="/report.js"></script>',
].join('\n');
const REPORT_HEADER = `<header class="eyenav-topbar">
    <div class="eyenav-brand">
        <img src="/assets/logo-light.png" alt="" width="40" height="40" />
        <div>
            <p class="eyenav-name">EyeNav</p>
            <p class="eyenav-subtitle">Kraken report</p>
        </div>
    </div>
</header>`;

/**
 * A page of Kraken's HTML report, as the panel serves it: with EyeNav's
 * look after Kraken's styles, and its header first in the body. The file on
 * disk is left as Kraken wrote it, so a report opened from its folder is
 * Kraken's own.
 */
function themeReport(html) {
    return html
        .replace(/<\/head>/i, `${REPORT_HEAD}\n</head>`)
        .replace(/<body\b([^>]*)>/i, (_, attributes) => `<body${attributes} data-eyenav-report>\n${REPORT_HEADER}`);
}

/**
 * Only this page may use the panel. A request must name the panel itself as
 * its Host (a DNS rebinding page can't), and one that changes anything must
 * come from the panel's own page (Origin) with a JSON body, which no other
 * site can send here without a CORS preflight this server never answers.
 */
function isAllowedRequest(req, port) {
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host)) return false;
    if (req.method === 'GET' || req.method === 'HEAD') return true;
    return hosts.some(host => req.headers.origin === `http://${host}`)
        && /^application\/json\b/.test(req.headers['content-type'] || '');
}

function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
    res.end(text);
}

function sendFile(res, file) {
    res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY) {
                reject(new FrontError('too-large', { status: 413 }));
                req.destroy();
            } else {
                chunks.push(chunk);
            }
        });
        req.on('end', () => {
            try {
                const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
                resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
            } catch {
                reject(new FrontError('bad-json'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * @param {Object} [options]
 * @param {ReturnType<typeof projectPaths>} [options.paths]
 * @param {number} [options.port] - 0 for any free one
 * @param {string} [options.backendUrl]
 * @param {number} [options.pollMs]
 */
function createFrontServer({ paths = projectPaths(), port = DEFAULT_PORT, backendUrl, pollMs } = {}) {
    const supervisor = new Supervisor({ paths, backendUrl, pollMs });
    const listeners = new Set();
    const assets = path.join(paths.repo, 'extension', 'assets');

    const broadcast = (event, data) => {
        const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const res of listeners) res.write(message);
    };
    supervisor.on('state', state => broadcast('state', state));
    supervisor.on('log', entry => broadcast('log', entry));
    supervisor.on('recordings', () => broadcast('recordings', {}));

    function events(req, res) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`event: state\ndata: ${JSON.stringify(supervisor.snapshot())}\n\n`);
        res.write(`event: backlog\ndata: ${JSON.stringify(supervisor.logLines)}\n\n`);
        listeners.add(res);
        const heartbeat = setInterval(() => res.write(': still here\n\n'), 15000);
        req.on('close', () => {
            clearInterval(heartbeat);
            listeners.delete(res);
        });
    }

    const benchNames = () => benchScenarios(paths).map(s => s.name);

    /**
     * The recordings, with the replays of the reports read so far. Reports
     * not read yet (all of them, the first time) are read in the background:
     * if that takes more than a moment the answer says so (readingReports),
     * and the page is told to ask again once they are read.
     */
    async function recordings() {
        const reading = readReplayRuns(paths.reports);
        const read = await Promise.race([reading.then(() => true), wait(READ_REPORTS_WAIT_MS, false)]);
        if (!read) reading.then(() => supervisor.emit('recordings'));
        return { recordings: listRecordings(paths), readingReports: !read };
    }

    // [method, path pattern, handler(params, body)] - the handler's return value is the JSON answer.
    const routes = [
        ['GET', /^\/api\/state$/, () => supervisor.snapshot()],
        ['POST', /^\/api\/backend\/start$/, async () => { await supervisor.startBackend(); return supervisor.snapshot(); }],
        ['POST', /^\/api\/backend\/stop$/, async (_, body) => { await supervisor.stopBackend({ includeOthers: body.includeOthers === true }); return supervisor.snapshot(); }],
        ['POST', /^\/api\/browser\/open$/, async (_, body) => ({ url: await supervisor.openBrowser(body.url, { startBackend: body.startBackend === true }) })],
        ['POST', /^\/api\/browser\/close$/, async () => { await supervisor.closeBrowser(); return supervisor.snapshot(); }],
        ['GET', /^\/api\/environment$/, () => readEnvironment(paths)],
        ['POST', /^\/api\/environment$/, (_, body) => writeEnvironment(paths, body)],
        ['GET', /^\/api\/recordings$/, () => recordings()],
        ['GET', /^\/api\/recordings\/([^/]+)$/, ([name]) => ({ name, text: fs.readFileSync(recordingFile(paths, name), 'utf8') })],
        ['POST', /^\/api\/recordings\/([^/]+)\/save$/, ([name]) => ({ result: saveRecording(paths, name) })],
        ['POST', /^\/api\/recordings\/([^/]+)\/reveal$/, ([name]) => { openWithSystem({ reveal: recordingFile(paths, name) }); return {}; }],
        ['POST', /^\/api\/recordings\/([^/]+)\/trash$/, async ([name]) => {
            const { job } = supervisor;
            if (job && job.kind === 'replay' && (job.names || []).includes(name)) throw new FrontError('recording-in-use', { status: 409 });
            await trashRecording(paths, name);
            return {};
        }],
        ['GET', /^\/api\/bench$/, () => ({ scenarios: benchScenarios(paths), last: latestBench(paths) })],
        ['POST', /^\/api\/jobs\/stop$/, async () => { await supervisor.stopJob(); return supervisor.snapshot(); }],
        ['POST', /^\/api\/jobs\/([a-z-]+)$/, async ([kind], body) => {
            await supervisor.startJob(kind, defineJob(kind, body, paths, kind === 'bench' ? benchNames() : []), { stopBackend: body.stopBackend === true });
            return supervisor.snapshot();
        }],
        ['GET', /^\/api\/diagnostics$/, async () => diagnose(paths, { backendAnswering: Boolean(await supervisor.backendStatus()) })],
        ['POST', /^\/api\/diagnostics\/copy-commands$/, () => { copyCommands(paths); return {}; }],
    ];

    async function handle(req, res) {
        const address = server.address();
        if (!isAllowedRequest(req, address && address.port)) {
            sendJson(res, 403, { error: 'forbidden' });
            return;
        }
        let pathname;
        try {
            pathname = decodeURIComponent(new URL(req.url, 'http://panel').pathname);
        } catch {
            sendJson(res, 400, { error: 'bad-path' });
            return;
        }

        if (req.method === 'GET' && PAGE_FILES[pathname]) return sendFile(res, PAGE_FILES[pathname]);
        if (req.method === 'GET' && /^\/assets\/logo-(light|dark)\.png$/.test(pathname)) return sendFile(res, path.join(assets, path.basename(pathname)));
        if (req.method === 'GET' && pathname.startsWith('/reports/')) {
            const file = reportFile(paths, pathname.slice('/reports/'.length));
            if (!file) return sendJson(res, 404, { error: 'not-found' });
            if (path.extname(file).toLowerCase() !== '.html') return sendFile(res, file);
            res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            return res.end(themeReport(fs.readFileSync(file, 'utf8')));
        }
        if (req.method === 'GET' && pathname === '/api/events') return events(req, res);

        for (const [method, pattern, handler] of routes) {
            const match = pattern.exec(pathname);
            if (!match || method !== req.method) continue;
            try {
                const body = method === 'POST' ? await readBody(req) : {};
                sendJson(res, 200, await handler(match.slice(1), body));
            } catch (error) {
                if (error instanceof FrontError) {
                    sendJson(res, error.status, { error: error.code, detail: error.detail });
                } else {
                    supervisor.log('panel', error.stack || error.message);
                    sendJson(res, 500, { error: 'internal', detail: error.message });
                }
            }
            return;
        }
        sendJson(res, 404, { error: 'not-found' });
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
            supervisor.log('panel', error.stack || error.message);
            if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
        });
    });

    return {
        server,
        supervisor,
        /** @returns {Promise<string>} the panel's address */
        listen() {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', () => {
                    server.off('error', reject);
                    supervisor.startPolling();
                    resolve(`http://127.0.0.1:${server.address().port}/`);
                });
            });
        },
        /** Stops the panel and everything it started. */
        async close() {
            for (const res of listeners) res.end();
            listeners.clear();
            await supervisor.shutdown();
            await new Promise(resolve => server.close(() => resolve()));
        },
    };
}

function parseArguments(argv) {
    const options = { port: Number(process.env.EYENAV_FRONT_PORT) || DEFAULT_PORT, open: true };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--port') {
            options.port = Number(argv[++i]);
            if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error(`--port must be a port number\n${USAGE}`);
        } else if (argv[i] === '--no-open') {
            options.open = false;
        } else {
            throw new Error(`Unknown option ${argv[i]}\n${USAGE}`);
        }
    }
    return options;
}

async function main() {
    const options = parseArguments(process.argv.slice(2));
    const front = createFrontServer({ port: options.port });
    let url;
    try {
        url = await front.listen();
    } catch (error) {
        front.supervisor.stopPolling();
        throw error.code === 'EADDRINUSE'
            ? new Error(`Port ${options.port} is already in use (is the panel already open?). Pick another one: npm run front -- --port ${options.port + 1}`)
            : error;
    }
    // The backend, browser and task run in process groups of their own, so
    // neither Ctrl+C nor closing the terminal reaches them: this stops them,
    // in order (the browser first, so a session still recording is saved).
    // One Ctrl+C arrives twice (the terminal signals the group, and npm run
    // passes it on): the first stops everything in order, and only one
    // pressed again a moment later stops without waiting.
    // A closed terminal takes the panel's output with it: what is still
    // written there fails (EPIPE), and that must not cut the orderly stop
    // short, as it saves a session still recording.
    for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
    let stoppingSince = null;
    const stop = () => {
        if (stoppingSince !== null) {
            if (Date.now() - stoppingSince < 1000) return;
            front.supervisor.killAll();
            process.exit(130);
        }
        stoppingSince = Date.now();
        console.log('\nStopping the panel and what it started...');
        front.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);     // The terminal was closed (on Windows, its console window).
    process.on('uncaughtException', (error) => {
        console.error(error);
        front.supervisor.killAll();
        process.exit(1);
    });

    // Only once it can be stopped does it say where it is.
    front.supervisor.on('log', ({ source, text }) => console.log(`[${source}] ${text}`));
    console.log(`EyeNav control panel: ${url}`);
    console.log('Ctrl+C (or closing this terminal) stops it, with the backend, browser and task it started.');
    if (options.open) openWithSystem({ url });
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { createFrontServer, isAllowedRequest, parseArguments, themeReport };
