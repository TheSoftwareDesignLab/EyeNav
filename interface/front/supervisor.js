/**
 * The processes the control panel starts and stops: the backend, the clean
 * recording browser (environment/record.js) and one task at a time (jobs.js).
 * It follows the backend through GET /status, keeps the last lines each
 * process printed, and tells the page about every change ('state', 'log',
 * 'recordings' events).
 */
const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { stopLeftoverSession } = require('../../environment/launch');
const { FrontError, normalizeTargetUrl } = require('./project');

const MAX_LOG_LINES = 2000;
const MAX_JOB_OUTPUT = 512 * 1024;
const BACKEND_START_TIMEOUT_MS = 30000;
const BROWSER_CLOSE_TIMEOUT_MS = 20000;
const STOP_TIMEOUT_MS = 8000;

// Kraken, Cucumber and npm color what they print; the page shows plain text.
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
// The backend logs every request; GET /status comes every few seconds (from
// this panel and from EyeNav's popup and side panel) and would bury the rest.
const STATUS_REQUEST = /"GET \/status HTTP\/[\d.]+" 200 /;

const isRunning = (child) => Boolean(child) && child.exitCode === null && child.signalCode === null;

/** Resolves true once `child` has exited, or false after `ms`. */
function exited(child, ms) {
    if (!isRunning(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        child.once('exit', () => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}

/** Resolves true once `check` resolves true, or false after `ms`. */
async function waitUntil(check, ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (await check()) return true;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
}

/** What `command` prints, or '' if it can't be run. */
function output(command, args) {
    return new Promise((resolve) => {
        execFile(command, args, { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(String(stdout || '')));
    });
}

/**
 * The process listening on `port` of this computer, or null if none is
 * found: lsof on macOS and most Linux, ss on a Linux without it, netstat on
 * Windows (where a listening socket is the one with no remote address, as
 * the state's name depends on the language Windows is in).
 */
async function listeningPid(port) {
    if (process.platform === 'win32') {
        for (const line of (await output('netstat', ['-ano', '-p', 'TCP'])).split(/\r?\n/)) {
            const [protocol, local, remote, , pid] = line.trim().split(/\s+/);
            if (protocol === 'TCP' && local && local.endsWith(`:${port}`) && /^(0\.0\.0\.0|\[::\]):0$/.test(remote) && /^\d+$/.test(pid || '')) return Number(pid);
        }
        return null;
    }
    const lsof = (await output('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).trim().split('\n')[0];
    if (/^\d+$/.test(lsof)) return Number(lsof);
    const ss = /pid=(\d+)/.exec(await output('ss', ['-Hltnp', `sport = :${port}`]));
    return ss ? Number(ss[1]) : null;
}

/** Asks process `pid` to stop as Ctrl+C would, or with `force` ends it; on Windows, ends it and what it started. */
function stopPid(pid, { force = false } = {}) {
    if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
        return;
    }
    try {
        process.kill(pid, force ? 'SIGKILL' : 'SIGINT');
    } catch {
        // Already gone.
    }
}

/**
 * Stops a process and whatever it started (Kraken's Cucumber and browser,
 * the bench's backend). Elsewhere it gets the Ctrl+C a terminal would send
 * to its whole group; on Windows, which has no such signal, the tree is
 * ended at once.
 */
function stopTree(child, { force = false } = {}) {
    if (!isRunning(child)) return;
    if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => child.kill());
        return;
    }
    const signal = force ? 'SIGKILL' : 'SIGINT';
    try {
        process.kill(-child.pid, signal);   // The group: spawned with detached, it leads one.
    } catch {
        child.kill(signal);
    }
}

class Supervisor extends EventEmitter {
    /**
     * @param {Object} options
     * @param {ReturnType<typeof import('./project').projectPaths>} options.paths
     * @param {string} [options.backendUrl]
     * @param {number} [options.pollMs] - how often the backend and the recordings folder are looked at
     */
    constructor({ paths, backendUrl = 'http://127.0.0.1:5001', pollMs = 1500 }) {
        super();
        this.paths = paths;
        this.backendUrl = backendUrl;
        this.pollMs = pollMs;
        this.backendChild = null;
        this.browserChild = null;
        this.jobChild = null;
        this.logLines = [];
        this.backend = { state: 'off', owner: null, session: { active: false, mode: null, errors: [] } };
        this.browser = { state: 'closed', url: null };
        this.job = null;
        this.jobStarting = false;
        this.results = {};
        this.recordingsSignature = null;
        this.timer = null;
    }

    snapshot() {
        return { backend: this.backend, browser: this.browser, job: this.job, results: this.results };
    }

    changed() {
        this.emit('state', this.snapshot());
    }

    log(source, text) {
        const entry = { source, text, at: Date.now() };
        this.logLines.push(entry);
        if (this.logLines.length > MAX_LOG_LINES) this.logLines.splice(0, this.logLines.length - MAX_LOG_LINES);
        this.emit('log', entry);
    }

    /**
     * Starts a process in a group of its own (so it can be stopped with
     * everything it starts), sending each line it prints to the log.
     */
    spawnLogged(source, command, args, { cwd, ipc = false, onLine = null } = {}) {
        const child = spawn(command, args, {
            cwd,
            env: { ...process.env, PYTHONUNBUFFERED: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
            stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])],
            detached: process.platform !== 'win32',
            windowsHide: true,
        });
        for (const stream of [child.stdout, child.stderr]) {
            let rest = '';
            stream.setEncoding('utf8');
            stream.on('data', (chunk) => {
                const lines = (rest + chunk).split(/\r?\n|\r/);
                rest = lines.pop();
                for (const line of lines) this.emitLine(source, line, onLine);
            });
            stream.on('end', () => {
                if (rest) this.emitLine(source, rest, onLine);
                rest = '';
            });
        }
        child.on('error', (error) => this.log(source, `Could not start ${path.basename(command)}: ${error.message}`));
        return child;
    }

    emitLine(source, line, onLine) {
        const text = line.replace(ANSI, '');
        if (!text.trim() || STATUS_REQUEST.test(text)) return;
        this.log(source, text);
        if (onLine) onLine(text);
    }

    // ------------------------------------------------------------- backend

    /**
     * What the backend's GET /status answers, or null when nothing does. Only
     * an answer shaped as EyeNav's counts, so another program on the port is
     * never taken for the backend (nor offered to be stopped as one).
     */
    async backendStatus() {
        try {
            const response = await fetch(`${this.backendUrl}/status`, { signal: AbortSignal.timeout(1000) });
            const status = response.ok ? await response.json() : null;
            return status && typeof status.sessionActive === 'boolean' ? status : null;
        } catch {
            return null;
        }
    }

    /** Looks at the backend and the recordings folder once, telling the page what changed. */
    async poll() {
        const status = await this.backendStatus();
        const before = JSON.stringify(this.backend);
        const session = status
            ? { active: Boolean(status.sessionActive), mode: status.captureMode || null, errors: status.errors || [] }
            : { active: false, mode: null, errors: [] };
        let { state } = this.backend;
        if (state !== 'starting' && state !== 'stopping') state = status ? 'on' : 'off';
        let owner = null;
        if (isRunning(this.backendChild)) owner = 'front';
        else if (status) owner = this.job && this.job.kind === 'bench' ? 'bench' : 'other';
        this.backend = { state, owner, session };
        if (JSON.stringify(this.backend) !== before) this.changed();

        const signature = this.readRecordingsSignature();
        if (signature !== this.recordingsSignature) {
            this.recordingsSignature = signature;
            this.emit('recordings');
        }
        return status;
    }

    readRecordingsSignature() {
        try {
            return fs.readdirSync(this.paths.recordings)
                .map(name => `${name}:${fs.statSync(path.join(this.paths.recordings, name)).mtimeMs}`)
                .join('|');
        } catch {
            return '';
        }
    }

    startPolling() {
        if (this.timer) return;
        const tick = () => this.poll().finally(() => {
            if (this.timer) this.timer = setTimeout(tick, this.pollMs);
        });
        this.timer = setTimeout(tick, 0);
    }

    stopPolling() {
        clearTimeout(this.timer);
        this.timer = null;
    }

    async startBackend() {
        if (this.backend.state === 'starting' || isRunning(this.backendChild)) return;
        if (this.job && this.job.kind === 'bench') throw new FrontError('job-running', { status: 409 });
        if (await this.backendStatus()) throw new FrontError('backend-elsewhere', { status: 409 });
        if (!fs.existsSync(this.paths.python)) throw new FrontError('python-missing', { status: 409, detail: this.paths.python });

        this.backend = { ...this.backend, state: 'starting', owner: 'front' };
        this.changed();
        const child = this.spawnLogged('backend', this.paths.python, [path.join('backend', 'main.py')], { cwd: this.paths.repo });
        this.backendChild = child;
        child.on('exit', (code) => {
            if (this.backendChild === child) this.backendChild = null;
            this.log('backend', `The backend stopped${code ? ` (exit code ${code})` : ''}.`);
            this.backend = { ...this.backend, state: 'off', owner: null, session: { active: false, mode: null, errors: [] } };
            this.changed();
        });

        const deadline = Date.now() + BACKEND_START_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (!isRunning(child)) throw new FrontError('backend-exited', { status: 500 });
            if (await this.backendStatus()) {
                this.backend = { ...this.backend, state: 'on' };
                this.changed();
                await this.poll();
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        stopTree(child, { force: true });
        throw new FrontError('backend-timeout', { status: 500 });
    }

    /**
     * Stops the backend. A clean browser still open is closed first, and a
     * session still recording is stopped as Stop would, so its test is
     * written. One this panel didn't start - left on by an earlier panel
     * that was ended without stopping it, or started in a terminal - is only
     * stopped with `includeOthers`, once the user agreed to it in the page.
     */
    async stopBackend({ includeOthers = false } = {}) {
        const child = this.backendChild;
        const ours = isRunning(child);
        let pid = null;
        if (!ours) {
            if (this.job && this.job.kind === 'bench') throw new FrontError('job-running', { status: 409 });
            if (!(await this.backendStatus())) return;
            if (!includeOthers) throw new FrontError('backend-elsewhere', { status: 409 });
            pid = await listeningPid(Number(new URL(this.backendUrl).port) || 80);
            if (!pid) throw new FrontError('backend-not-found', { status: 409 });
        }
        this.backend = { ...this.backend, state: 'stopping' };
        this.changed();
        try {
            await this.closeBrowser();
            try {
                if (await stopLeftoverSession(fetch, `${this.backendUrl}/status`)) this.log('backend', 'The session still recording was stopped and its test saved, as Stop does.');
            } catch (error) {
                this.log('backend', error.message);
            }
            if (ours) {
                stopTree(child);
                if (!(await exited(child, STOP_TIMEOUT_MS))) {
                    stopTree(child, { force: true });
                    await exited(child, STOP_TIMEOUT_MS);
                }
                return;
            }
            const gone = async () => !(await this.backendStatus());
            stopPid(pid);
            if (!(await waitUntil(gone, STOP_TIMEOUT_MS))) {
                stopPid(pid, { force: true });
                await waitUntil(gone, STOP_TIMEOUT_MS);
            }
            this.log('backend', `The backend started outside the panel (process ${pid}) was stopped.`);
        } finally {
            if (!ours) {
                this.backend = { ...this.backend, state: 'off' };
                await this.poll();
            }
        }
    }

    // ------------------------------------------------------------- browser

    /**
     * Opens the clean recording browser on `address`. The backend must be on
     * (record.js refuses otherwise); with `startBackend` this panel starts it
     * first.
     */
    async openBrowser(address, { startBackend = false } = {}) {
        const url = normalizeTargetUrl(address);
        if (isRunning(this.browserChild)) throw new FrontError('browser-open', { status: 409 });
        if (this.job && this.job.kind === 'bench') throw new FrontError('job-running', { status: 409 });
        let status = await this.backendStatus();
        if (!status && startBackend) {
            await this.startBackend();
            status = await this.backendStatus();
        }
        if (!status) throw new FrontError('backend-off', { status: 409 });
        if (status.sessionActive) throw new FrontError('session-active', { status: 409 });

        const child = this.spawnLogged('browser', process.execPath, [path.join(this.paths.repo, 'environment', 'record.js'), url], { cwd: this.paths.repo, ipc: true });
        this.browserChild = child;
        this.browser = { state: 'open', url };
        this.changed();
        child.on('exit', () => {
            if (this.browserChild === child) this.browserChild = null;
            this.browser = { state: 'closed', url: null };
            this.changed();
            this.emit('recordings');
        });
        return url;
    }

    /** Closes the clean browser the way closing its window does: its profile deleted, a session left recording stopped. */
    async closeBrowser() {
        const child = this.browserChild;
        if (!isRunning(child)) return;
        this.browser = { ...this.browser, state: 'closing' };
        this.changed();
        try {
            child.send('close');
        } catch {
            stopTree(child);
        }
        if (!(await exited(child, BROWSER_CLOSE_TIMEOUT_MS))) {
            stopTree(child, { force: true });
            await exited(child, STOP_TIMEOUT_MS);
        }
    }

    // ---------------------------------------------------------------- jobs

    /**
     * Runs a task (jobs.js), one at a time. The bench starts its own backend
     * on port 5001, so the one running is stopped first if `stopBackend`
     * says the user agreed to it.
     * @param {string} kind
     * @param {ReturnType<typeof import('./jobs').defineJob>} job
     * @param {{stopBackend?: boolean}} [options]
     */
    async startJob(kind, job, { stopBackend = false } = {}) {
        if (this.job || this.jobStarting) throw new FrontError('job-running', { status: 409 });
        this.jobStarting = true;
        try {
            if (kind === 'bench') {
                if (isRunning(this.browserChild)) throw new FrontError('browser-open', { status: 409 });
                if (isRunning(this.backendChild) || await this.backendStatus()) {
                    if (!stopBackend) throw new FrontError('backend-on', { status: 409 });
                    await this.stopBackend({ includeOthers: true });
                }
            }
            this.job = { kind, startedAt: Date.now(), current: null, names: job.names || null, stopping: false };
        } finally {
            this.jobStarting = false;
        }
        this.changed();
        this.runJob(kind, job);
    }

    async runJob(kind, job) {
        let output = '';
        const codes = [];
        const onLine = (line) => {
            if (output.length < MAX_JOB_OUTPUT) output += `${line}\n`;
            const replaying = /^Replaying (\S+\.feature)/.exec(line);
            if (replaying) {
                this.job = { ...this.job, current: replaying[1] };
                this.changed();
            }
        };
        for (const step of job.steps) {
            if (this.job.stopping) break;
            this.log('job', `> ${step.label || `${path.basename(step.command)} ${step.args.map(arg => this.shortPath(arg)).join(' ')}`}`);
            const child = this.spawnLogged('job', step.command, step.args, { cwd: step.cwd, onLine });
            this.jobChild = child;
            const code = await new Promise((resolve) => {
                child.once('error', () => resolve(-1));
                child.once('exit', (exitCode) => resolve(exitCode === null ? -1 : exitCode));
            });
            codes.push(code);
        }
        this.jobChild = null;
        const stopped = this.job.stopping;
        let result;
        try {
            result = stopped ? { ok: false, stopped: true } : job.summarize(output, codes);
        } catch (error) {
            result = { ok: false, error: error.message };
        }
        this.results[kind] = { ...result, finishedAt: Date.now() };
        this.job = null;
        this.changed();
        if (kind === 'replay') this.emit('recordings');
    }

    /** A path in the repository as the README writes it (testing/replay.js); anything else as it is. */
    shortPath(arg) {
        if (!path.isAbsolute(arg)) return arg;
        const relative = path.relative(this.paths.repo, arg);
        return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : arg;
    }

    async stopJob() {
        if (!this.job) return;
        this.job = { ...this.job, stopping: true };
        this.changed();
        const child = this.jobChild;
        stopTree(child);
        if (!(await exited(child, STOP_TIMEOUT_MS))) stopTree(child, { force: true });
    }

    // ------------------------------------------------------------ shutdown

    /** Stops everything this panel started: the browser first, so its session is saved while the backend is still up. */
    async shutdown() {
        this.stopPolling();
        await Promise.all([this.closeBrowser(), this.stopJob()]);
        await this.stopBackend().catch(() => {});
    }

    /** For an exit that can't wait (an uncaught error): nothing this panel started is left running. */
    killAll() {
        for (const child of [this.browserChild, this.jobChild, this.backendChild]) stopTree(child, { force: true });
    }
}

module.exports = { Supervisor, stopTree, isRunning, listeningPid };
