# macOS and Windows

EyeNav supports macOS and Windows. Most of it is the same on both: Chrome, Node, Python and Kraken don't care. This guide lists where they differ, how the code branches, and what hasn't been checked on a real Windows computer.

## The rule

A fix for one platform leaves the other exactly as it was:

- Branch on the platform: `process.platform` (`'darwin'`, `'win32'`) in Node, `platform.system()` (`"Darwin"`, `"Windows"`) in Python.
- Leave the other platform's branch as it was.
- Test both branches from any computer:
  - in Python, patch `platform.system()`;
  - in Node, pass `platform` to the function where it takes one (as `installSteps` and `systemPython` in `interface/front/install.js` do).
- Add a test that pins the untouched platform's behavior.

## Where they differ

| What | macOS | Windows | Where |
|---|---|---|---|
| Browser Back and Forward from a voice command | <kbd>Cmd</kbd>+<kbd>[</kbd> / <kbd>]</kbd> | <kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>→</kbd> | `voice_control.py` |
| Pasting a dictation | <kbd>Cmd</kbd>+<kbd>V</kbd> | <kbd>Ctrl</kbd>+<kbd>V</kbd> | `voice_control.py` |
| A voice scroll | 10 lines (`pyautogui.scroll` counts lines) | 4 notches of 120 (`pyautogui.scroll` sends the raw wheel delta, positive is up) | `_turn_wheel` in `voice_control.py` |
| Python packages | `pyobjc-*` and `rubicon-objc` too | Skipped by their markers in `requirements.txt` | `backend/requirements.txt` |
| The venv's Python | `venv/bin/python3` | `venv\Scripts\python.exe` | `interface/front/project.js`, `testing/evaluation/bench/run.js` |
| The system's Python 3.10 | `python3.10` | `py -3.10` | `systemPython` in `interface/front/install.js` |
| npm, from Node | `npm` | `node npm-cli.js`: `npm.cmd` can't be started without a shell | `npmCommand` in `interface/front/install.js` |
| Owner-only recording folders | `0700` / `0600` | Ignored: the files get the user folder's permissions | `backend/settings.py` |
| Stopping a process and what it started | Ctrl+C (SIGINT) to its process group (`detached`) | The whole tree ended at once: there is no such signal | `stopTree` in `interface/front/supervisor.js` |
| Finding who listens on a port | `lsof` (`ss` on Linux without it) | `netstat`: a listening socket is the one with no remote address, since the state's name depends on Windows' language | `listeningPid` in `supervisor.js` |
| Moving a recording to the Trash | `trash` (macOS 15+), or Finder | PowerShell, to the Recycle Bin, with the path in an environment variable | `moveToTrash` in `interface/front/project.js` |
| Showing a file in its folder | `open -R` | `explorer /select,"…"` | `openWithSystem` in `project.js` |
| Closing the clean browser from the panel | A message over the IPC channel | The same: a signal would end it before its profile is deleted | `environment/record.js` |
| Links a replay's folder makes | Symbolic links | Junctions, which need no administrator | `testing/replay.js` |
| Bash scripts (`*.sh`) | Run as they are | Git Bash or WSL. `.gitattributes` keeps them with `LF` line endings, which Bash needs. | `.gitattributes` |
| Java, for the setup check | `/usr/libexec/java_home` first: without Java, the `java` command opens a dialog offering to install it | `java -version` | `diagnostics.js` |

## Not checked on a real Windows computer yet

Windows support has been reviewed by reading the code, simulating, and testing both branches from macOS. These have never run on Windows:

- the microphone and Vosk, and whether Vosk opens its model when the user folder's name has accents or `ñ`;
- the Tobii eye tracker;
- the extension in Chrome talking to the backend;
- the clean recording window, and closing it with Ctrl+C;
- the voice scroll's 400 px;
- the control panel's install button (`py -3.10 -m venv`, and npm through `npm-cli.js`).

Whoever runs EyeNav on Windows first should go through this list, and remove each item from it once it works.
