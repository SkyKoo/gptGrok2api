"""Offline tests for sync-mac-fonts.sh and deploy/release.py font precheck; no SSH or sudo."""
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
SYNC_SCRIPT = HERE / 'sync-mac-fonts.sh'
RELEASE_SCRIPT = HERE.parent / 'release.py'
PROGRAM = SYNC_SCRIPT.read_text().split("<<'PY_SYNC_MAC_FONTS'\n", 1)[1].split('\nPY_SYNC_MAC_FONTS', 1)[0]
implementation = {'__name__': 'sync_mac_fonts_test'}
exec(compile(PROGRAM, str(SYNC_SCRIPT), 'exec'), implementation)


class SyncMacFontsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()

        self.local_repo = self.root / 'local-cfm'
        (self.local_repo / 'deploy' / 'release-tools').mkdir(parents=True)
        (self.local_repo / 'grok-browser' / 'mac-fonts').mkdir(parents=True)
        (self.local_repo / 'grok-browser' / 'mac-fonts' / '.gitkeep').write_bytes(b'')
        self.script_copy = self.local_repo / 'deploy' / 'release-tools' / 'sync-mac-fonts.sh'
        shutil.copy2(SYNC_SCRIPT, self.script_copy)
        os.chmod(self.script_copy, 0o755)

        self.remote_repo = self.root / 'remote-cfm'
        (self.remote_repo / 'grok-browser' / 'mac-fonts').mkdir(parents=True)
        (self.remote_repo / 'grok-browser' / 'Dockerfile').write_text('FROM scratch\n')
        (self.remote_repo / 'grok-browser' / 'mac-fonts' / '.gitkeep').write_bytes(b'')

        self.bin_dir = self.root / 'bin'
        self.bin_dir.mkdir()
        self.ssh_log = self.root / 'ssh-calls.log'
        ssh_shim = self.bin_dir / 'ssh'
        ssh_shim.write_text(
            '#!/usr/bin/env bash\n'
            'set -euo pipefail\n'
            f'printf "SSH_CALL\\n" >> {str(self.ssh_log)!r}\n'
            'while [[ $# -gt 0 ]]; do\n'
            '  case "$1" in\n'
            '    -o) shift 2 ;;\n'
            '    --) shift; break ;;\n'
            '    *) break ;;\n'
            '  esac\n'
            'done\n'
            'shift  # host\n'
            'exec bash -c "$1"\n'
        )
        os.chmod(ssh_shim, 0o755)
        self.env = dict(os.environ, PATH=f'{self.bin_dir}:{os.environ.get("PATH", "")}')

    def run_sync(self, *args):
        return subprocess.run(
            [str(self.script_copy), *args],
            capture_output=True, text=True, env=self.env, timeout=20,
        )

    def test_help_and_invalid_arguments_never_invoke_ssh(self):
        for args in ((), ('help',), ('--help',), ('-h',)):
            res = self.run_sync(*args)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn('sync-mac-fonts.sh', res.stdout)
        for bad in (('only-one',), ('-bad-host', str(self.remote_repo)),
                    ('fixture-host', 'relative/path'), ('fixture-host', '/tmp/../etc')):
            res = self.run_sync(*bad)
            self.assertEqual(res.returncode, 2)
        self.assertFalse(self.ssh_log.exists())

    def test_empty_local_fonts_fails_before_ssh(self):
        res = self.run_sync('fixture-host', str(self.remote_repo))
        self.assertNotEqual(res.returncode, 0)
        self.assertFalse(self.ssh_log.exists())

    def test_syncs_when_missing_skips_when_identical_and_updates_on_change(self):
        local_fonts = self.local_repo / 'grok-browser' / 'mac-fonts'
        (local_fonts / 'Arial.ttf').write_bytes(b'arial-font-bytes')
        (local_fonts / 'Apple Color Emoji.ttc').write_bytes(b'emoji-font-bytes')

        # 1. Remote missing fonts -> transfers and verifies manifest.
        first = self.run_sync('fixture-host', str(self.remote_repo))
        self.assertEqual(first.returncode, 0, first.stderr)
        first_out = json.loads(first.stdout)
        self.assertEqual(first_out['status'], 'synced')
        self.assertEqual(first_out['files'], 2)
        remote_fonts = self.remote_repo / 'grok-browser' / 'mac-fonts'
        self.assertTrue((remote_fonts / '.gitkeep').is_file())
        self.assertEqual((remote_fonts / 'Arial.ttf').read_bytes(), b'arial-font-bytes')
        self.assertEqual((remote_fonts / 'Apple Color Emoji.ttc').read_bytes(), b'emoji-font-bytes')
        self.assertEqual(len(self.ssh_log.read_text().splitlines()), 2)

        # 2. Remote matches -> skips transfer (only 1 remote-check SSH call).
        second = self.run_sync('fixture-host', str(self.remote_repo))
        self.assertEqual(second.returncode, 0, second.stderr)
        second_out = json.loads(second.stdout)
        self.assertEqual(second_out['status'], 'skipped')
        self.assertEqual(second_out['reason'], 'already_synced')
        self.assertEqual(second_out['manifest_sha256'], first_out['manifest_sha256'])
        self.assertEqual(len(self.ssh_log.read_text().splitlines()), 3)

        # 3. Local changes -> resyncs and removes stale remote font.
        (local_fonts / 'Arial.ttf').unlink()
        (local_fonts / 'Menlo.ttc').write_bytes(b'menlo-font-bytes')
        third = self.run_sync('fixture-host', str(self.remote_repo))
        self.assertEqual(third.returncode, 0, third.stderr)
        third_out = json.loads(third.stdout)
        self.assertEqual(third_out['status'], 'synced')
        self.assertNotEqual(third_out['manifest_sha256'], first_out['manifest_sha256'])
        self.assertFalse((remote_fonts / 'Arial.ttf').exists())
        self.assertEqual((remote_fonts / 'Menlo.ttc').read_bytes(), b'menlo-font-bytes')
        self.assertTrue((remote_fonts / '.gitkeep').is_file())

    def test_receive_rejects_unsafe_tar_members_without_touching_target(self):
        remote_fonts = self.remote_repo / 'grok-browser' / 'mac-fonts'
        (remote_fonts / 'Existing.ttf').write_bytes(b'keep-me')
        for name, kind in (('../escape.ttf', tarfile.REGTYPE),
                           ('.hidden.ttf', tarfile.REGTYPE),
                           ('Link.ttf', tarfile.SYMTYPE)):
            with self.subTest(name=name, kind=kind):
                raw = io.BytesIO()
                with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as archive:
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    if kind == tarfile.REGTYPE:
                        payload = b'bad'
                        member.size = len(payload)
                        archive.addfile(member, io.BytesIO(payload))
                    else:
                        member.linkname = '/etc/passwd'
                        archive.addfile(member)
                raw.seek(0)
                with self.assertRaisesRegex(RuntimeError, 'Invalid tar member'):
                    implementation['receive_fonts'](str(self.remote_repo), 'a' * 64, raw)
        self.assertEqual((remote_fonts / 'Existing.ttf').read_bytes(), b'keep-me')
        self.assertFalse((self.remote_repo / 'grok-browser' / 'escape.ttf').exists())

    def test_release_entrypoint_requires_regular_mac_fonts(self):
        spec = importlib.util.spec_from_file_location('cfm_release_entry_test', RELEASE_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        class DummyParser:
            def __init__(self):
                self.errors = []

            def error(self, message):
                self.errors.append(message)
                raise SystemExit(2)

        parser = DummyParser()
        with self.assertRaises(SystemExit) as ctx:
            module.check_mac_fonts(self.local_repo, parser)
        self.assertEqual(ctx.exception.code, 2)
        self.assertIn('sync-mac-fonts.sh', parser.errors[-1])

        (self.local_repo / 'grok-browser' / 'mac-fonts' / 'link.ttf').symlink_to('/etc/hosts')
        with self.assertRaises(SystemExit) as ctx:
            module.check_mac_fonts(self.local_repo, parser)
        self.assertEqual(ctx.exception.code, 2)
        self.assertIn('regular font files', parser.errors[-1])

        (self.local_repo / 'grok-browser' / 'mac-fonts' / 'link.ttf').unlink()
        (self.local_repo / 'grok-browser' / 'mac-fonts' / 'Arial.ttf').write_bytes(b'ok')
        module.check_mac_fonts(self.local_repo, parser)


if __name__ == '__main__':
    unittest.main()
