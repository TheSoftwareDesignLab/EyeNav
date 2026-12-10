/**
 * Whether everything the control panel runs is installed, as the README's
 * installation steps leave it, and the command that fixes each thing that
 * isn't. Copying commands.json into the extension is the one fix the panel
 * makes itself.
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const WINDOWS = process.platform === 'win32';
// The backend's own imports, besides the standard library.
const BACKEND_MODULES = ['flask', 'flask_cors', 'gevent', 'geventwebsocket', 'vosk', 'sounddevice', 'pyautogui', 'pyperclip', 'tobii_research'];

/** Runs a command, resolving with what it printed and whether it worked; never rejects. */
function run(command, args, options = {}) {
    return new Promise((resolve) => {
        execFile(command, args, { timeout: 30000, windowsHide: true, ...options }, (error, stdout, stderr) => {
            resolve({ ok: !error, out: `${stdout || ''}${stderr || ''}`.trim() });
        });
    });
}

/** Whether something accepts connections on 127.0.0.1:`port`. */
function portInUse(port) {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        socket.setTimeout(1000);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
        socket.once('timeout', () => { socket.destroy(); resolve(false); });
    });
}

const pip = (requirements) => (WINDOWS
    ? `cd backend; venv\\Scripts\\pip install -r ${requirements}`
    : `cd backend && venv/bin/pip install -r ${requirements}`);

/**
 * @param {ReturnType<typeof import('./project').projectPaths>} paths
 * @param {{backendAnswering: boolean}} context
 * @returns {Promise<Array<{id: string, status: 'ok'|'warn'|'error', detail: string, fix?: {command?: string, action?: string}}>>}
 */
async function diagnose(paths, { backendAnswering }) {
    const checks = [];
    const add = (id, status, detail, fix) => checks.push({ id, status, detail, ...(fix ? { fix } : {}) });

    const nodeMajor = Number(process.versions.node.split('.')[0]);
    add('node', nodeMajor >= 22 ? 'ok' : 'error', `Node ${process.versions.node}`);

    if (!fs.existsSync(paths.python)) {
        add('python', 'error', path.relative(paths.repo, paths.python), {
            command: WINDOWS
                ? 'cd backend; py -3.10 -m venv venv; venv\\Scripts\\pip install -r requirements.txt'
                : 'cd backend && python3.10 -m venv venv && venv/bin/pip install -r requirements.txt',
        });
    } else {
        const version = await run(paths.python, ['--version']);
        add('python', /^Python 3\.10\./.test(version.out) ? 'ok' : 'warn', version.out || 'Python');
        const modules = await run(paths.python, ['-c', `import ${BACKEND_MODULES.join(', ')}`], { cwd: paths.backend });
        add('backend-packages', modules.ok ? 'ok' : 'error', modules.ok ? BACKEND_MODULES.join(', ') : modules.out.split('\n').pop(), modules.ok ? null : { command: pip('requirements.txt') });
        const ruff = await run(paths.python, ['-m', 'ruff', '--version']);
        add('ruff', ruff.ok ? 'ok' : 'warn', ruff.ok ? ruff.out : 'ruff', ruff.ok ? null : { command: pip('requirements-dev.txt') });
    }

    try {
        // Cached by require, which is fine: a later npm install restarts nothing that needs it.
        const executable = require(path.join(paths.repo, 'environment', 'launch')).chromiumExecutablePath();
        add('chromium', 'ok', executable);
    } catch {
        add('chromium', 'error', 'environment/node_modules', { command: 'cd environment && npm install' });
    }

    const kraken = path.join(paths.repo, 'testing', 'node_modules', 'kraken-node', 'package.json');
    add('kraken', fs.existsSync(kraken) ? 'ok' : 'error', fs.existsSync(kraken) ? `kraken-node ${JSON.parse(fs.readFileSync(kraken, 'utf8')).version}` : 'testing/node_modules', fs.existsSync(kraken) ? null : { command: 'cd testing && npm install' });

    // On macOS, the java command a system without Java has opens a dialog
    // offering to install it; java_home answers quietly whether there is one.
    const hasJava = process.platform !== 'darwin' || (await run('/usr/libexec/java_home')).ok;
    const java = hasJava ? await run('java', ['-version']) : { ok: false, out: '' };
    const javaVersion = /version "([^"]+)"/.exec(java.out);
    add('java', java.ok && javaVersion ? 'ok' : 'warn', javaVersion ? `Java ${javaVersion[1]}` : 'java');

    const eslint = fs.existsSync(path.join(paths.repo, 'node_modules', 'eslint', 'package.json'));
    add('eslint', eslint ? 'ok' : 'warn', eslint ? 'node_modules/eslint' : 'node_modules', eslint ? null : { command: 'npm install' });

    const commands = path.join(paths.repo, 'commands.json');
    const copy = path.join(paths.repo, 'extension', 'commands.json');
    const same = fs.existsSync(copy) && fs.readFileSync(commands, 'utf8') === fs.readFileSync(copy, 'utf8');
    add('commands', same ? 'ok' : 'error', 'extension/commands.json', same ? null : { action: 'copy-commands' });

    if (backendAnswering) {
        add('ports', 'ok', '5001, 5002');
    } else {
        const busy = [];
        for (const port of [5001, 5002]) if (await portInUse(port)) busy.push(port);
        add('ports', busy.length ? 'error' : 'ok', busy.length ? busy.join(', ') : '5001, 5002');
    }
    return checks;
}

/** The fix the panel makes itself: the extension reads the voice commands from its own copy (README, Voice commands). */
function copyCommands(paths) {
    fs.copyFileSync(path.join(paths.repo, 'commands.json'), path.join(paths.repo, 'extension', 'commands.json'));
}

module.exports = { diagnose, copyCommands };
