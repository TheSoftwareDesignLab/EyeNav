/**
 * Whether everything the control panel runs is installed, as the README's
 * installation steps leave it, and how to fix each thing that isn't: what
 * goes inside the project the panel installs itself (install.js) and also
 * gives as a command; Node, Python 3.10 and Java go on the system, with
 * their own installers, so for those it says where to download them.
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { SYSTEM_DOWNLOADS, installCommand, systemPython } = require('./install');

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

/** A fix the panel makes with its install task, given also as the command a person would type. */
const install = id => ({ command: installCommand(id), install: true });

/**
 * @param {ReturnType<typeof import('./project').projectPaths>} paths
 * @param {{backendAnswering: boolean}} context
 * @returns {Promise<Array<{id: string, status: 'ok'|'warn'|'error', detail: string, fix?: {command?: string, install?: boolean, download?: string, action?: string}}>>}
 */
async function diagnose(paths, { backendAnswering }) {
    const checks = [];
    const add = (id, status, detail, fix) => checks.push({ id, status, detail, ...(fix ? { fix } : {}) });

    const nodeMajor = Number(process.versions.node.split('.')[0]);
    add('node', nodeMajor >= 22 ? 'ok' : 'error', `Node ${process.versions.node}`, nodeMajor >= 22 ? null : { download: SYSTEM_DOWNLOADS.node });

    if (!fs.existsSync(paths.python)) {
        // The backend's environment is made with the system's Python 3.10.
        const system = systemPython();
        const found = /^Python 3\.10\./.test((await run(system.command, [...system.args, '--version'])).out);
        add('python', 'error', found ? path.relative(paths.repo, paths.python) : '', found ? install('python') : { download: SYSTEM_DOWNLOADS.python });
    } else {
        const version = await run(paths.python, ['--version']);
        add('python', /^Python 3\.10\./.test(version.out) ? 'ok' : 'warn', version.out || 'Python');
        const modules = await run(paths.python, ['-c', `import ${BACKEND_MODULES.join(', ')}`], { cwd: paths.backend });
        add('backend-packages', modules.ok ? 'ok' : 'error', modules.ok ? BACKEND_MODULES.join(', ') : modules.out.split('\n').pop(), modules.ok ? null : install('backend-packages'));
        const ruff = await run(paths.python, ['-m', 'ruff', '--version']);
        add('ruff', ruff.ok ? 'ok' : 'warn', ruff.ok ? ruff.out : 'ruff', ruff.ok ? null : install('ruff'));
    }

    try {
        // Cached by require, which is fine: a later npm install restarts nothing that needs it.
        const executable = require(path.join(paths.repo, 'environment', 'launch')).chromiumExecutablePath();
        add('chromium', 'ok', executable);
    } catch {
        add('chromium', 'error', 'environment/node_modules', install('chromium'));
    }

    const kraken = path.join(paths.repo, 'testing', 'node_modules', 'kraken-node', 'package.json');
    add('kraken', fs.existsSync(kraken) ? 'ok' : 'error', fs.existsSync(kraken) ? `kraken-node ${JSON.parse(fs.readFileSync(kraken, 'utf8')).version}` : 'testing/node_modules', fs.existsSync(kraken) ? null : install('kraken'));

    // On macOS, the java command a system without Java has opens a dialog
    // offering to install it; java_home answers quietly whether there is one.
    const hasJava = process.platform !== 'darwin' || (await run('/usr/libexec/java_home')).ok;
    const java = hasJava ? await run('java', ['-version']) : { ok: false, out: '' };
    const javaVersion = /version "([^"]+)"/.exec(java.out);
    add('java', java.ok && javaVersion ? 'ok' : 'warn', javaVersion ? `Java ${javaVersion[1]}` : 'java', javaVersion ? null : { download: SYSTEM_DOWNLOADS.java });

    const eslint = fs.existsSync(path.join(paths.repo, 'node_modules', 'eslint', 'package.json'));
    add('eslint', eslint ? 'ok' : 'warn', eslint ? 'node_modules/eslint' : 'node_modules', eslint ? null : install('eslint'));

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

/** The fix the panel makes itself: the extension reads the voice commands from its own copy (README, installation step 3). */
function copyCommands(paths) {
    fs.copyFileSync(path.join(paths.repo, 'commands.json'), path.join(paths.repo, 'extension', 'commands.json'));
}

module.exports = { diagnose, copyCommands };
