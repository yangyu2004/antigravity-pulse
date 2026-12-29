"""Dependency-free Antigrative Dashboard installer, switch, uninstaller and packager."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import socket
import subprocess
import sys
import time
import uuid
import zipfile
from functools import wraps

SOURCE = Path(__file__).resolve().parent
_path_spec = importlib.util.spec_from_file_location('pulse_paths', SOURCE / 'compat' / 'platform_paths.py')
_paths_module = importlib.util.module_from_spec(_path_spec)
_path_spec.loader.exec_module(_paths_module)
_paths = _paths_module.platform_paths()
HOME = _paths['home']
LOCAL = _paths['local']
PLUGIN = HOME / '.gemini' / 'config' / 'plugins' / 'antigravity-pulse'
CONFIG = HOME / '.gemini' / 'config' / 'config.json'
SETTINGS = _paths['settings']
APP = _paths['app']
PROFILE = _paths['profile']
BACKUPS = _paths['backups']
RUNTIME_FILES = ('assets', 'compat', 'sidecars', 'hooks', 'hooks.json', 'rules', 'plugin.json', 'manage.py', 'README.md')
DIST_FILES = ('plugin.json', 'assets', 'sidecars', 'compat', 'hooks', 'hooks.json', 'rules', 'cli', 'ide', 'manage.py', 'install.ps1',
              'uninstall.ps1', 'install.sh', 'uninstall.sh', 'README.md', 'LICENSE', 'CHANGELOG.md', 'COMPATIBILITY.md', 'docs', 'package.json',
              '.gitignore', '.gitattributes', 'tests', 'tools', 'GITHUB_RELEASE.md', 'README.zh-CN.md')
IGNORED = {'__pycache__', '.data', 'node_modules', '.git', 'dist', 'data', 'history-v1', 'usage-v1', 'sdk'}

def lifecycle_operation(function):
    @wraps(function)
    def locked(*args, **kwargs):
        spec = importlib.util.spec_from_file_location('pulse_update_lock', SOURCE / 'compat/update-lock.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with module.lifecycle_lock(PLUGIN):
            transaction = PLUGIN.parent / '.antigravity-pulse-update-transaction'
            if (transaction / 'journal.json').exists():
                raise RuntimeError('An interrupted update requires recovery. Run the saved recover.py helper before installing or uninstalling.')
            return function(*args, **kwargs)
    return locked

def json_read(file, default=None, ignore_errors=False):
    if not file.exists():
        return {} if default is None else default
    try:
        return json.loads(file.read_text(encoding='utf-8-sig'))
    except (OSError, json.JSONDecodeError):
        if ignore_errors:
            return {} if default is None else default
        raise

def atomic_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    temporary = file.with_name(f'{file.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp')
    try:
        with temporary.open('w', encoding='utf-8') as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, file)
    finally:
        if temporary.exists():
            try:
                temporary.unlink()
            except OSError:
                pass

def _write_bytes_atomic(file, data):
    temporary = file.with_name(f'{file.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp')
    try:
        with temporary.open('wb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, file)
    finally:
        if temporary.exists():
            try:
                temporary.unlink()
            except OSError:
                pass

def own_plugin():
    if PLUGIN.is_symlink() or (PLUGIN.exists() and PLUGIN.resolve().parent != (HOME / '.gemini' / 'config' / 'plugins').resolve()):
        raise RuntimeError('Plugin destination must be a regular directory inside the customization root.')
    if PLUGIN.exists() and json_read(PLUGIN / 'plugin.json').get('name') != 'antigravity-pulse':
        raise RuntimeError('Destination is not an Antigrative Dashboard installation; refusing to overwrite it.')

def adapter():
    spec = importlib.util.spec_from_file_location('pulse_adapter', SOURCE / 'compat' / 'patch-loader.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.APP = APP
    module.BACKUPS = BACKUPS
    return module

def original_for_current(current):
    digest = hashlib.sha256(current).hexdigest()
    if not BACKUPS.exists():
        return None
    for directory in sorted(BACKUPS.iterdir(), reverse=True):
        note = json_read(directory / 'patch.json')
        if note.get('patchedSha256') == digest:
            original = (directory / 'app.asar').read_bytes()
            if hashlib.sha256(original).hexdigest() != note.get('originalSha256'):
                raise RuntimeError('Original application backup failed its integrity check.')
            return original
    return None

def _set_enabled_unlocked(enabled):
    own_plugin()
    if not (PLUGIN / 'plugin.json').exists():
        raise RuntimeError('Install Antigrative Dashboard before changing its state.')
    config = json_read(CONFIG)
    entry = config.setdefault('plugins', {}).setdefault('antigravity-pulse', {})
    entry['enabled'] = bool(enabled)
    atomic_json(CONFIG, config)
    settings = json_read(SETTINGS)
    settings['enabled'] = bool(enabled)
    atomic_json(SETTINGS, settings)
    print('Antigrative Dashboard enabled.' if enabled else 'Antigrative Dashboard disabled; the toolbar hides on its next poll.')

@lifecycle_operation
def set_enabled(enabled):
    _set_enabled_unlocked(enabled)

def remove_verified_legacy_adapter():
    if not APP.is_file():
        return
    current = APP.read_bytes()
    original = original_for_current(current)
    if original is not None:
        _write_bytes_atomic(APP, original)
        if APP.read_bytes() != original:
            raise RuntimeError('Legacy adapter restoration verification failed.')
        print('Restored the exact verified legacy archive; future updates need no archive patches.')
    elif b'// AG_PULSE_INLINE_V1' in current:
        raise RuntimeError('The legacy adapter has unknown app changes; refusing to overwrite them. Inspect its backup first.')


def install_auto_update_schedule():
    """Register OS-level background auto-update task on real user installations."""
    try:
        if HOME.resolve() != Path.home().resolve():
            return
    except OSError:
        return
    updater_script = PLUGIN / 'compat' / 'auto-updater.py'
    if not updater_script.is_file():
        return
    if sys.platform == 'darwin':
        plist_dir = HOME / 'Library' / 'LaunchAgents'
        plist_path = plist_dir / 'com.antigravity.pulse.autoupdate.plist'
        plist_dir.mkdir(parents=True, exist_ok=True)
        plist_bytes = plistlib.dumps({
            'Label': 'com.antigravity.pulse.autoupdate',
            'ProgramArguments': [str(sys.executable), str(updater_script)],
            'RunAtLoad': True,
            'StartInterval': 3600,
            'StandardOutPath': '/dev/null',
            'StandardErrorPath': '/dev/null',
        })
        _write_bytes_atomic(plist_path, plist_bytes)
        uid = os.getuid()
        subprocess.run(['launchctl', 'bootout', f'gui/{uid}', str(plist_path)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        subprocess.run(['launchctl', 'bootstrap', f'gui/{uid}', str(plist_path)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    elif sys.platform == 'win32':
        pyw = Path(sys.executable).with_name('pythonw.exe')
        runner = pyw if pyw.is_file() else Path(sys.executable)
        subprocess.run(
            ['schtasks', '/Create', '/F', '/SC', 'HOURLY', '/TN', 'AntigravityPulseAutoUpdate',
             '/TR', f'"{runner}" "{updater_script}"'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000)
        )


def remove_auto_update_schedule():
    try:
        real_home = HOME.resolve() == Path.home().resolve()
    except OSError:
        real_home = False
    if sys.platform == 'darwin':
        plist_path = HOME / 'Library' / 'LaunchAgents' / 'com.antigravity.pulse.autoupdate.plist'
        if real_home and plist_path.is_file():
            subprocess.run(['launchctl', 'bootout', f'gui/{os.getuid()}', str(plist_path)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if plist_path.is_file():
            try:
                plist_path.unlink()
            except OSError:
                pass
    elif sys.platform == 'win32' and real_home:
        subprocess.run(
            ['schtasks', '/Delete', '/F', '/TN', 'AntigravityPulseAutoUpdate'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000)
        )


@lifecycle_operation
def install(panel_only=False, legacy_loader=False, auto_update=None):
    own_plugin()
    config = json_read(CONFIG)
    if not isinstance(config, dict) or not isinstance(config.get('plugins', {}), dict):
        raise RuntimeError('Existing customization configuration has an incompatible shape.')
    if not panel_only:
        if not APP.is_file():
            raise RuntimeError('Antigravity desktop app not found. Use --app-path /path/to/resources/app.asar for a custom installation. See COMPATIBILITY.md.')
    if legacy_loader:
        if sys.platform != 'win32':
            raise RuntimeError('The historical app.asar loader is Windows-only. Use the default runtime adapter.')
        module = adapter()
        module.build(module.unpatched_original(APP.read_bytes()))
    elif not panel_only:
        remove_verified_legacy_adapter()
    PLUGIN.mkdir(parents=True, exist_ok=True)
    for name in RUNTIME_FILES:
        source, target = SOURCE / name, PLUGIN / name
        if source.resolve() == target.resolve():
            continue
        if source.is_dir():
            base_ignore = shutil.ignore_patterns('__pycache__', '*.pyc', '*.log', '.data', 'node_modules', 'data', 'history-v1', 'sdk')
            def _ignore_runtime(directory, contents, _src=source, _base=base_ignore):
                ignored = set(_base(directory, contents))
                if Path(directory).resolve() == (_src / 'reminders-sync').resolve():
                    ignored.update({'bin', 'state', 'logs'} & set(contents))
                return ignored
            shutil.copytree(source, target, dirs_exist_ok=True, ignore=_ignore_runtime)
        else:
            shutil.copy2(source, target)
    if legacy_loader:
        subprocess.run([sys.executable, str(SOURCE / 'compat' / 'patch-loader.py'), '--apply'], check=True,
                       env={**os.environ, 'AG_PULSE_APP_ASAR': str(APP)})
    settings = json_read(SETTINGS)
    settings.update({'inline': not panel_only, 'mode': 'legacy' if legacy_loader else 'runtime'})
    if auto_update is None:
        settings.setdefault('autoUpdate', True)
    else:
        settings['autoUpdate'] = bool(auto_update)
    if APP.is_file():
        settings['appResources'] = str(APP.parent)
    if os.environ.get('AG_PULSE_PROFILE'):
        settings['profile'] = str(_paths['profile'])
    atomic_json(SETTINGS, settings)
    _set_enabled_unlocked(True)
    if settings.get('autoUpdate', True):
        install_auto_update_schedule()
    else:
        remove_auto_update_schedule()
    launcher_path = None
    if not panel_only and not legacy_loader and APP.is_file():
        try:
            launcher_path = install_launcher(quiet=True)
        except Exception as err:
            launcher_path = None
            print(f'Warning: could not auto-create CDP launcher ({err}). Run: python3 manage.py install-launcher', file=sys.stderr)
    print('Installed:', PLUGIN)
    if launcher_path is not None:
        print('Launcher (2.33.0+ CDP debug port):', launcher_path)
    print('Fully quit and reopen Antigravity to start the plugin runtime. App updates no longer overwrite the inline adapter.')

@lifecycle_operation
def uninstall():
    own_plugin()
    # Restore before deleting the runtime. An unknown archive is never overwritten.
    if APP.exists():
        module = adapter()
        current = APP.read_bytes()
        original = original_for_current(current)
        if original is not None:
            _write_bytes_atomic(APP, original)
            if APP.read_bytes() != original:
                raise RuntimeError('Restored application verification failed.')
            print('Original Antigravity archive restored.')
        elif b'// AG_PULSE_INLINE_V1' in current:
            header, base = module.archive(current)
            entry = header['files']['dist']['files']['preload.js']
            preload = current[base + int(entry['offset']):base + int(entry['offset']) + entry['size']]
            if module.MARKER.encode() in preload:
                raise RuntimeError('Application changed since patching. Inspect the backup before uninstalling.')
    remove_auto_update_schedule()
    remove_launcher()
    if PLUGIN.exists():
        _set_enabled_unlocked(False)
        resolved = PLUGIN.resolve()
        expected_parent = (HOME / '.gemini' / 'config' / 'plugins').resolve()
        if PLUGIN.is_symlink() or resolved.parent != expected_parent or resolved.name != 'antigravity-pulse':
            raise RuntimeError('Plugin target is outside the expected directory; refusing to delete it.')
        shutil.rmtree(resolved)
    else:
        atomic_json(SETTINGS, {'enabled': False})
    print('Antigrative Dashboard removed. Backups and diagnostic logs are retained for recovery.')
    print('Fully quit and reopen Antigravity to unload the UI adapter.')

def _active_debug_port(active_port_file):
    try:
        lines = active_port_file.read_text(encoding='utf-8').splitlines()
    except OSError:
        return None
    if not lines or not lines[0].strip().isdigit():
        return None
    port = int(lines[0].strip())
    if port < 1 or port > 65535:
        return None
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.3):
            return port
    except OSError:
        return None


def status():
    installed = (PLUGIN / 'plugin.json').is_file()
    enabled = installed and json_read(CONFIG).get('plugins', {}).get('antigravity-pulse', {}).get('enabled', True)
    settings = json_read(SETTINGS)
    health_file = HOME / '.gemini' / 'antigravity' / 'sidecar_data' / 'antigravity-pulse' / 'panel' / 'data' / 'integration-state.json'
    print(json.dumps({'installed': installed, 'enabled': bool(enabled), 'autoUpdate': settings.get('autoUpdate', True) is not False,
                      'pluginDirectory': str(PLUGIN),
                      'integrationMode': settings.get('mode', 'legacy'),
                      'debugPortActive': _active_debug_port(PROFILE / 'DevToolsActivePort') is not None,
                      'inlineIntegration': json_read(health_file, None, ignore_errors=True),
                      'toolbarAdapterRecoverable': APP.exists() and original_for_current(APP.read_bytes()) is not None}, indent=2))


def resolve_desktop_entry():
    if sys.platform == 'darwin':
        if APP.is_file() and len(APP.parents) >= 3 and APP.parents[2].suffix == '.app':
            return APP.parents[2]
        for candidate in (Path('/Applications/Antigravity.app'), HOME / 'Applications' / 'Antigravity.app'):
            if candidate.exists():
                return candidate
        raise RuntimeError('Antigravity.app not found in /Applications or ~/Applications.')
    if sys.platform == 'win32':
        exe = APP.parents[1] / 'Antigravity.exe' if len(APP.parents) >= 2 else None
        if exe and exe.is_file():
            return exe
        raise RuntimeError('Antigravity.exe not found next to app.asar.')
    if APP.is_file() and len(APP.parents) >= 2:
        exe = APP.parents[1] / 'antigravity'
        if exe.is_file():
            return exe
    found = shutil.which('antigravity')
    if found:
        return Path(found)
    raise RuntimeError('Antigravity executable not found.')


def _is_desktop_running():
    if sys.platform == 'darwin':
        return subprocess.run(['pgrep', '-u', str(os.getuid()), '-x', 'Antigravity'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode == 0
    if sys.platform == 'win32':
        res = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq Antigravity.exe', '/NH'],
                             capture_output=True, text=True, check=False,
                             creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000))
        return 'Antigravity.exe' in (res.stdout or '')
    return subprocess.run(['pgrep', '-u', str(os.getuid()), '-x', 'antigravity'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode == 0


def launch(restart=False, wait_timeout=8.0):
    entry = resolve_desktop_entry()
    active_port_file = PROFILE / 'DevToolsActivePort'
    if _is_desktop_running():
        if not restart:
            if _active_debug_port(active_port_file) is not None:
                print('Antigravity is already running with DevToolsActivePort enabled.')
                return
            raise RuntimeError('Antigravity is currently running without a debug port. Quit Antigravity first or run: python3 manage.py launch --restart')
        if sys.platform == 'darwin':
            subprocess.run(['osascript', '-e', 'tell application "Antigravity" to quit'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        elif sys.platform == 'win32':
            subprocess.run(['taskkill', '/IM', 'Antigravity.exe'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000))
        else:
            subprocess.run(['pkill', '-TERM', '-u', str(os.getuid()), '-x', 'antigravity'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline and _is_desktop_running():
            time.sleep(0.25)
        if _is_desktop_running():
            raise RuntimeError('Timed out waiting for Antigravity to quit. Please close it manually and retry.')
    if active_port_file.exists():
        try:
            active_port_file.unlink()
        except OSError:
            pass
    debug_flags = ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1']
    if sys.platform == 'darwin':
        subprocess.run(['open', '-a', str(entry), '--args', *debug_flags], check=True)
    elif sys.platform == 'win32':
        subprocess.Popen([str(entry), *debug_flags],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=getattr(subprocess, 'DETACHED_PROCESS', 0x00000008))
    else:
        subprocess.Popen([str(entry), *debug_flags], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + wait_timeout
    port = None
    while time.monotonic() < deadline:
        port = _active_debug_port(active_port_file)
        if port is not None:
            break
        time.sleep(0.2)
    if port is not None:
        print(f'Launched {entry} with CDP debug port {port}.')
    else:
        print(f'Launched {entry} with {" ".join(debug_flags)}.')


def _windows_shortcut_dirs():
    try:
        real_home = HOME.resolve() == Path.home().resolve()
    except OSError:
        real_home = False
    roaming = Path(os.environ['APPDATA']) if real_home and os.environ.get('APPDATA') else (HOME / 'AppData' / 'Roaming')
    candidates = [HOME / 'Desktop', HOME / 'OneDrive' / 'Desktop']
    if real_home:
        for env_key in ('OneDrive', 'OneDriveCommercial', 'OneDriveConsumer'):
            val = os.environ.get(env_key)
            if val:
                candidates.append(Path(val) / 'Desktop')
    candidates.append(roaming / 'Microsoft' / 'Windows' / 'Start Menu' / 'Programs')
    out, seen = [], set()
    for p in candidates:
        key = str(p).lower()
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def _create_windows_shortcut(lnk_path, target, arguments):
    script = (
        "$ws = New-Object -ComObject WScript.Shell; "
        "$sc = $ws.CreateShortcut($env:AGP_LNK_PATH); "
        "$sc.TargetPath = $env:AGP_LNK_TARGET; "
        "$sc.Arguments = $env:AGP_LNK_ARGS; "
        "$sc.WorkingDirectory = $env:AGP_LNK_CWD; "
        "$sc.IconLocation = ($env:AGP_LNK_TARGET + ',0'); "
        "$sc.Save()"
    )
    env = {
        **os.environ,
        'AGP_LNK_PATH': str(lnk_path),
        'AGP_LNK_TARGET': str(target),
        'AGP_LNK_ARGS': str(arguments),
        'AGP_LNK_CWD': str(Path(target).parent),
    }
    subprocess.run(
        ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=30, env=env,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000),
    )


def install_launcher(quiet=False):
    entry = resolve_desktop_entry()
    debug_arg_str = '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1'
    if sys.platform == 'darwin':
        app_dir = HOME / 'Applications' / 'Antigravity (Pulse).app'
        contents_dir = app_dir / 'Contents'
        macos_dir = contents_dir / 'MacOS'
        res_dir = contents_dir / 'Resources'
        for p in (app_dir, contents_dir, macos_dir, res_dir, contents_dir / 'Info.plist', macos_dir / 'launch'):
            if p.is_symlink():
                raise RuntimeError(f'Refusing to write through symlink: {p}')
        macos_dir.mkdir(parents=True, exist_ok=True)
        res_dir.mkdir(parents=True, exist_ok=True)
        plist_bytes = plistlib.dumps({
            'CFBundleName': 'Antigravity (Pulse)',
            'CFBundleDisplayName': 'Antigravity (Pulse)',
            'CFBundleIdentifier': 'com.antigravity.pulse.launcher',
            'CFBundleVersion': '1.0',
            'CFBundleExecutable': 'launch',
            'CFBundleIconFile': 'icon.icns',
            'LSUIElement': True,
        })
        _write_bytes_atomic(contents_dir / 'Info.plist', plist_bytes)
        icon_src = Path(entry) / 'Contents' / 'Resources' / 'icon.icns'
        if icon_src.is_file():
            shutil.copy2(icon_src, res_dir / 'icon.icns')
        script = macos_dir / 'launch'
        quoted_entry = shlex.quote(str(entry))
        script.write_text(
            '#!/bin/sh\n'
            f'exec open -a {quoted_entry} --args {debug_arg_str} "$@"\n',
            encoding='utf-8',
        )
        os.chmod(script, 0o755)
        if not quiet:
            print('Created macOS launcher:', app_dir)
        return app_dir
    if sys.platform.startswith('linux'):
        desktop_dir = HOME / '.local' / 'share' / 'applications'
        desktop_dir.mkdir(parents=True, exist_ok=True)
        desktop_file = desktop_dir / 'antigravity-pulse.desktop'
        if desktop_file.is_symlink():
            raise RuntimeError(f'Refusing to write through symlink: {desktop_file}')
        escaped_entry = (str(entry)
                         .replace('\\', '\\\\')
                         .replace('"', '\\"')
                         .replace('`', '\\`')
                         .replace('$', '\\$')
                         .replace('%', '%%'))
        desktop_file.write_text(
            '[Desktop Entry]\n'
            'Type=Application\n'
            'Name=Antigravity (Pulse)\n'
            f'Exec="{escaped_entry}" {debug_arg_str} %F\n'
            'Terminal=false\n'
            'Categories=Development;IDE;\n',
            encoding='utf-8',
        )
        os.chmod(desktop_file, 0o755)
        if not quiet:
            print('Created Linux desktop entry:', desktop_file)
        return desktop_file
    if sys.platform == 'win32':
        created, last_err = [], None
        for parent in _windows_shortcut_dirs():
            if parent.is_dir():
                lnk = parent / 'Antigravity (Pulse).lnk'
                try:
                    _create_windows_shortcut(lnk, entry, debug_arg_str)
                    created.append(lnk)
                except (OSError, subprocess.SubprocessError) as err:
                    last_err = err
        if created:
            if not quiet:
                print('Created Windows launcher:', created[0])
            return created[0]
        if last_err is not None:
            raise RuntimeError(f'Failed to create Windows shortcut: {last_err}')
        if not quiet:
            print(f'Launch {entry} with: {debug_arg_str}')
        return None
    if not quiet:
        print(f'Launch {entry} with: {debug_arg_str}')
    return None


def remove_launcher():
    if sys.platform == 'darwin':
        app_dir = HOME / 'Applications' / 'Antigravity (Pulse).app'
        if app_dir.exists() and not app_dir.is_symlink():
            shutil.rmtree(app_dir, ignore_errors=True)
    elif sys.platform.startswith('linux'):
        desktop_file = HOME / '.local' / 'share' / 'applications' / 'antigravity-pulse.desktop'
        try:
            if desktop_file.is_file():
                desktop_file.unlink()
        except OSError:
            pass
    elif sys.platform == 'win32':
        for parent in _windows_shortcut_dirs():
            lnk = parent / 'Antigravity (Pulse).lnk'
            try:
                if lnk.is_file():
                    lnk.unlink()
            except OSError:
                pass

def package(output=None):
    version = json_read(SOURCE / 'plugin.json')['version']
    output = Path(output) if output else SOURCE / 'dist' / f'antigrative-dashboard-{version}.zip'
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as bundle:
        for name in DIST_FILES:
            path = SOURCE / name
            if not path.exists():
                raise RuntimeError(f'Required release file missing: {name}')
            files = sorted(path.rglob('*')) if path.is_dir() else [path]
            for file in files:
                rel = file.relative_to(SOURCE)
                if not file.is_file() or any(p in IGNORED for p in rel.parts):
                    continue
                if len(rel.parts) >= 3 and rel.parts[:2] == ('compat', 'reminders-sync') and rel.parts[2] in {'bin', 'state', 'logs'}:
                    continue
                if file.suffix in {'.log', '.pyc'}:
                    continue
                bundle.write(file, Path('antigrative-dashboard') / rel)
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    output.with_suffix('.zip.sha256').write_text(f'{digest}  {output.name}\n', encoding='utf-8')
    print('Package:', output)
    print('SHA256:', digest)

def _reminders_sync_dir():
    local_dir = SOURCE / 'compat' / 'reminders-sync'
    return local_dir if local_dir.is_dir() else (PLUGIN / 'compat' / 'reminders-sync')


def _detect_reminders_agent(runtime_bin):
    agents_dir = HOME / 'Library' / 'LaunchAgents'
    if agents_dir.is_dir():
        for plist_file in sorted(agents_dir.glob('*.plist')):
            try:
                with plist_file.open('rb') as fh:
                    doc = plistlib.load(fh)
                pargs = doc.get('ProgramArguments') or []
                label = doc.get('Label') or ''
                if isinstance(pargs, list) and pargs and pargs[0] == str(runtime_bin) and isinstance(label, str) and label:
                    return label, plist_file
            except Exception:
                continue
    env_label = (os.environ.get('PULSE_REMINDERS_BUNDLE_ID') or '').strip()
    if env_label:
        cand = agents_dir / f'{env_label}.plist'
        return env_label, (cand if cand.is_file() else None)
    info_plist = runtime_bin.parent.parent / 'Info.plist'
    if info_plist.is_file():
        try:
            with info_plist.open('rb') as fh:
                info_doc = plistlib.load(fh)
            bid = (info_doc.get('CFBundleIdentifier') or '').strip()
            if bid:
                cand = agents_dir / f'{bid}.plist'
                return bid, (cand if cand.is_file() else None)
        except Exception:
            pass
    default_label = 'com.antigravity.pulse.reminders-sync'
    default_plist = agents_dir / f'{default_label}.plist'
    return default_label, (default_plist if default_plist.is_file() else None)


def _print_utf8(text):
    if hasattr(sys.stdout, 'reconfigure'):
        try:
            sys.stdout.reconfigure(encoding='utf-8')
            print(text)
            return
        except Exception:
            pass
    sys.stdout.buffer.write((text + '\n').encode('utf-8'))
    sys.stdout.buffer.flush()


def reminders_command(subaction, allow_mass_delete=False):
    runtime_dir = HOME / 'Library' / 'Application Support' / 'PulseRemindersSync'
    runtime_app = runtime_dir / 'PulseRemindersSync.app'
    runtime_bin = runtime_app / 'Contents' / 'MacOS' / 'PulseRemindersSync'
    runtime_engine = runtime_dir / 'sync_engine.py'
    state_file = runtime_dir / 'state' / 'sync_state.json'
    log_dir = runtime_dir / 'logs'
    log_file = log_dir / 'sync.log'

    if subaction == 'status':
        supported = sys.platform == 'darwin'
        label, plist_file = _detect_reminders_agent(runtime_bin) if supported else ('com.antigravity.pulse.reminders-sync', None)
        loaded = False
        if supported and plist_file is not None:
            probe = subprocess.run(
                ['launchctl', 'print', f'gui/{os.getuid()}/{label}'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            )
            loaded = probe.returncode == 0
        state_doc = json_read(state_file, default={}, ignore_errors=True) if state_file.is_file() else {}
        mappings = state_doc.get('mappings') if isinstance(state_doc.get('mappings'), dict) else {}
        payload = {
            'supported': supported,
            'runtimeDirectory': str(runtime_dir),
            'appInstalled': runtime_bin.is_file(),
            'engineInstalled': runtime_engine.is_file(),
            'launchAgentInstalled': plist_file is not None,
            'launchAgentLoaded': loaded,
            'label': label,
            'listName': state_doc.get('listName') or 'Pulse待办',
            'listId': state_doc.get('listId'),
            'lastSyncAt': state_doc.get('lastSyncAt'),
            'lastAuthStatus': state_doc.get('lastAuthStatus'),
            'mappedCount': len(mappings),
        }
        _print_utf8(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if sys.platform != 'darwin':
        raise RuntimeError('Apple Reminders bidirectional sync is only supported on macOS 14+.')

    sync_dir = _reminders_sync_dir()
    if subaction == 'enable':
        return subprocess.run(['bash', str(sync_dir / 'scripts' / 'authorize_and_enable.sh')], check=False).returncode
    if subaction == 'disable':
        return subprocess.run(['bash', str(sync_dir / 'scripts' / 'disable_and_uninstall.sh')], check=False).returncode
    if subaction in ('sync', 'dry-run'):
        if not runtime_bin.is_file() or not runtime_engine.is_file():
            raise RuntimeError('Reminders sync runtime is not installed yet. Run: python3 manage.py reminders enable')
        state_file.parent.mkdir(parents=True, exist_ok=True)
        res_tmp = state_file.parent / f'.result.{os.getpid()}.{uuid.uuid4().hex[:8]}.json'
        try:
            cmd = [
                'open', '-W', '-n', '-a', str(runtime_app), '--args', 'run-sync',
                f'--python={sys.executable}',
                f'--engine={runtime_engine}',
                f'--state-file={state_file}',
                f'--log-file={log_file}',
                f'--log-dir={log_dir}',
                '--dry-run' if subaction == 'dry-run' else '--once',
                '--json',
                f'--result-file={res_tmp}',
            ]
            if allow_mass_delete and subaction == 'sync':
                cmd.insert(-2, '--allow-mass-delete')
            state_doc = json_read(state_file, default={}, ignore_errors=True) if state_file.is_file() else {}
            if isinstance(state_doc.get('listId'), str) and state_doc['listId'].strip():
                cmd.insert(-3, f"--list-id={state_doc['listId'].strip()}")
            rc = subprocess.run(cmd, check=False).returncode
            if not res_tmp.is_file() or res_tmp.stat().st_size == 0:
                raise RuntimeError('PulseRemindersSync did not return a result file.')
            out = res_tmp.read_text(encoding='utf-8').strip()
            if out:
                _print_utf8(out)
            parsed = json_read(res_tmp, default={}, ignore_errors=True)
            if isinstance(parsed, dict) and parsed.get('ok') is False:
                return 1
            return rc
        finally:
            if res_tmp.exists():
                try:
                    res_tmp.unlink()
                except OSError:
                    pass
    raise RuntimeError(f'Unknown reminders subcommand: {subaction}')


def main():
    global APP
    if len(sys.argv) >= 2 and sys.argv[1] == 'todo':
        cli_path = (PLUGIN / 'compat' / 'todo-cli.py') if not (SOURCE / 'compat' / 'todo-cli.py').is_file() else (SOURCE / 'compat' / 'todo-cli.py')
        spec = importlib.util.spec_from_file_location('pulse_todo_cli', cli_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.main(sys.argv[2:], prog='manage.py todo')
    parser = argparse.ArgumentParser(description='Antigrative Dashboard lifecycle manager')
    sub = parser.add_subparsers(dest='action', required=True)
    p = sub.add_parser('install'); group = p.add_mutually_exclusive_group()
    group.add_argument('--panel-only', action='store_true')
    group.add_argument('--legacy-loader', action='store_true', help='Opt in to the old, version-specific app.asar adapter')
    p.add_argument('--app-path', type=Path, help='Path to the desktop app resources/app.asar for a custom installation')
    p.add_argument('--no-auto-update', action='store_true', help='Disable background automatic updates on install')
    for action in ('enable', 'disable', 'status', 'uninstall', 'install-launcher'): sub.add_parser(action)
    p = sub.add_parser('launch', help='Launch Antigravity desktop with CDP debug port enabled (required for 2.33.0+)')
    p.add_argument('--restart', action='store_true', help='Quit currently running Antigravity and relaunch with debug port')
    p = sub.add_parser('auto-update', help='Check GitHub Releases and apply updates automatically')
    p.add_argument('--force', action='store_true', help='Bypass interval throttle and check immediately')
    p = sub.add_parser('install-cli', help='Install the official CLI statusLine adapter independently of desktop')
    p.add_argument('--node', help='Node.js 20+ executable (defaults to PATH)')
    p.add_argument('--language', choices=('en', 'zh-CN', 'zh-TW'), help='Override shared desktop language choice')
    for action in ('uninstall-cli', 'status-cli'): sub.add_parser(action)
    p = sub.add_parser('reminders', help='Manage macOS Apple Reminders (Pulse待办) bidirectional sync')
    p.add_argument('subaction', nargs='?', default='status', choices=('status', 'enable', 'disable', 'sync', 'dry-run'))
    p.add_argument('--allow-mass-delete', action='store_true', help='Override >=10 remote delete circuit breaker when todos list is emptied')
    p = sub.add_parser('package'); p.add_argument('--output')
    args = parser.parse_args()
    if args.action == 'install' and args.app_path:
        APP = args.app_path.expanduser().resolve()
    try:
        if args.action in ('install-cli', 'uninstall-cli', 'status-cli'):
            spec = importlib.util.spec_from_file_location('pulse_cli_lifecycle', SOURCE / 'cli' / 'lifecycle.py')
            cli = importlib.util.module_from_spec(spec)
            cli.install(SOURCE, HOME, args.node, args.language) if (spec.loader.exec_module(cli) or args.action == 'install-cli') else (cli.uninstall(HOME) if args.action == 'uninstall-cli' else cli.status(HOME))
            return 0
        if args.action == 'auto-update':
            updater_path = (PLUGIN / 'compat' / 'auto-updater.py') if (PLUGIN / 'compat' / 'auto-updater.py').is_file() else (SOURCE / 'compat' / 'auto-updater.py')
            spec = importlib.util.spec_from_file_location('pulse_auto_updater', updater_path)
            auto_mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(auto_mod)
            result = auto_mod.run_auto_update(home=HOME, target=PLUGIN, force=args.force)
            print(json.dumps(result, ensure_ascii=False))
            return 0 if result.get('status') != 'error' else 1
        if args.action == 'install': install(args.panel_only, args.legacy_loader, auto_update=False if args.no_auto_update else None)
        elif args.action == 'enable': set_enabled(True)
        elif args.action == 'disable': set_enabled(False)
        elif args.action == 'uninstall': uninstall()
        elif args.action == 'status': status()
        elif args.action == 'launch': launch(args.restart)
        elif args.action == 'install-launcher': install_launcher()
        elif args.action == 'reminders': return reminders_command(args.subaction, allow_mass_delete=args.allow_mass_delete)
        elif args.action == 'package': package(args.output)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f'Antigrative Dashboard: {error}', file=sys.stderr)
        return 1
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
