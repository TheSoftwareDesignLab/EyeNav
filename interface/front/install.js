/**
 * What the setup check (diagnostics.js) can install by itself, inside the
 * project, as the README's installation steps do: the backend's Python
 * environment and packages, Ruff, the clean environment's Chromium, Kraken
 * and ESLint. Python 3.10 and Java 17 go on the system, through their own
 * installers, so for those the check says where to get them; Node is what
 * runs the panel, so it is there already.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Where Python 3.10, Java 17 and Node are downloaded from, for what the panel can't install itself. */
const SYSTEM_DOWNLOADS = {
    node: 'https://nodejs.org/en/download',
    python: 'https://www.python.org/downloads/release/python-31011/',
    java: 'https://adoptium.net/temurin/releases/?version=17',
};

/** The system's Python 3.10, which the backend's environment is made with: through the py launcher on Windows. */
function systemPython(platform = process.platform) {
    return platform === 'win32' ? { command: 'py', args: ['-3.10'] } : { command: 'python3.10', args: [] };
}

/**
 * npm, run by this same Node through npm's own script: on Windows npm is
 * npm.cmd, which can't be started without a shell. npm run front says where
 * that script is; started otherwise, it is next to Node, where Node's
 * installers put it.
 */
function npmCommand(env = process.env, node = process.execPath) {
    const candidates = [
        env.npm_execpath,
        path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),             // Windows
        path.join(path.dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),  // macOS, Linux
    ];
    const script = candidates.find(file => file && path.basename(file) === 'npm-cli.js' && fs.existsSync(file));
    return script ? { command: node, args: [script] } : { command: 'npm', args: [] };
}

// Without its progress bars, which the panel's output would show as a line each.
const pip = (paths, requirements) => ({ command: paths.python, args: ['-m', 'pip', 'install', '--progress-bar', 'off', '-r', requirements], cwd: paths.backend });
function npmInstall(cwd) {
    const npm = npmCommand();
    return { command: npm.command, args: [...npm.args, 'install'], cwd, label: 'npm install' };
}
const pipCommand = (requirements, platform) => (platform === 'win32'
    ? `cd backend; venv\\Scripts\\pip install -r ${requirements}`
    : `cd backend && venv/bin/pip install -r ${requirements}`);

/**
 * Each thing the panel installs, by the id of its check: the command a
 * person would type for it (shown next to the button), and the steps the
 * panel runs. In the order they go when several are installed at once: the
 * backend's environment first, as its packages go into it.
 */
const INSTALLS = {
    python: {
        command: platform => (platform === 'win32'
            ? 'cd backend; py -3.10 -m venv venv; venv\\Scripts\\pip install -r requirements.txt'
            : 'cd backend && python3.10 -m venv venv && venv/bin/pip install -r requirements.txt'),
        steps: (paths, platform) => {
            const python = systemPython(platform);
            return [{ command: python.command, args: [...python.args, '-m', 'venv', 'venv'], cwd: paths.backend }, pip(paths, 'requirements.txt')];
        },
    },
    'backend-packages': {
        command: platform => pipCommand('requirements.txt', platform),
        steps: paths => [pip(paths, 'requirements.txt')],
    },
    ruff: {
        command: platform => pipCommand('requirements-dev.txt', platform),
        steps: paths => [pip(paths, 'requirements-dev.txt')],
    },
    chromium: {
        command: () => 'cd environment && npm install',
        steps: paths => [npmInstall(path.join(paths.repo, 'environment'))],
    },
    kraken: {
        command: () => 'cd testing && npm install',
        steps: paths => [npmInstall(path.join(paths.repo, 'testing'))],
    },
    eslint: {
        command: () => 'npm install',
        steps: paths => [npmInstall(paths.repo)],
    },
};

/** The command a person would type to install check `id`'s missing piece. */
const installCommand = (id, platform = process.platform) => INSTALLS[id].command(platform);

/**
 * The steps that install `ids`, in INSTALLS' order, each with the id it
 * installs (`for`), so the result can say which ones failed.
 */
function installSteps(ids, paths, platform = process.platform) {
    return Object.keys(INSTALLS)
        .filter(id => ids.includes(id))
        .flatMap(id => INSTALLS[id].steps(paths, platform).map(step => ({ ...step, for: id })));
}

module.exports = { INSTALLS, SYSTEM_DOWNLOADS, installCommand, installSteps, npmCommand, systemPython };
