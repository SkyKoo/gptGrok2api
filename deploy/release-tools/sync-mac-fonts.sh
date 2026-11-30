#!/usr/bin/env bash
# 从本机 CFM 仓库同步 macOS 伪装字体到部署主机的候选源码目录；远端已一致时跳过传输。
set -euo pipefail

usage() {
  cat <<'HELP'
用法：./deploy/release-tools/sync-mac-fonts.sh SSH别名 远端源码目录

检查远端 CFM 源码检出下的 grok-browser/mac-fonts/ 是否已存在与本机一致的字体文件；
若一致则跳过传输，若缺失或不一致则从本机 CFM 仓库的 grok-browser/mac-fonts/ 流式同步过去
（不读取宿主机系统字体目录，不修改镜像或重启服务）。

参数：
  SSH别名        目标部署主机 SSH 别名（如部署环境提供的 $CFM_DEPLOY_HOST）
  远端源码目录   部署主机上用于构建的 CFM 源码检出绝对路径（须含 grok-browser/Dockerfile）

副作用与路径：
  远端写入路径：<远端源码目录>/grok-browser/mac-fonts/（保留 .gitkeep，仅普通字体文件）
退出码：
  0  远端已一致跳过，或同步并校验通过
  1  本地缺少字体、SSH/传输失败或远端校验失败
  2  参数格式错误

示例：
  ./deploy/release-tools/sync-mac-fonts.sh "$CFM_DEPLOY_HOST" "$CFM_SOURCE_DIR"
HELP
}

if [[ $# == 0 || $1 == help || $1 == --help || $1 == -h ]]; then
  usage
  exit 0
fi
if [[ $# != 2 ]]; then
  usage >&2
  exit 2
fi

cfm_target=$1
cfm_remote_source=$2
if [[ ! $cfm_target =~ ^[A-Za-z0-9][A-Za-z0-9_.@-]*$ ]]; then
  echo 'SSH 别名格式无效。' >&2
  exit 2
fi
if [[ $cfm_remote_source != /* || $cfm_remote_source == / || $cfm_remote_source == *..* || $cfm_remote_source == *$'\n'* || $cfm_remote_source == *$'\r'* ]]; then
  echo '远端源码目录必须是合法绝对路径且不能包含 ..。' >&2
  exit 2
fi

cfm_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cfm_runner='import sys; program=sys.argv.pop(1); exec(compile(program,"<sync-mac-fonts>","exec"))'
cfm_program=$(cat <<'PY_SYNC_MAC_FONTS'
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile
import uuid

sys.dont_write_bytecode = True

MAX_FONT_BYTES = 512 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024


def require(value, message):
    if not value:
        raise RuntimeError(message)


def valid_font_name(name):
    return (isinstance(name, str) and bool(name) and not name.startswith('.')
            and '/' not in name and '\\' not in name and name not in ('.', '..')
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in name))


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def scan_fonts(directory, *, require_nonempty=False):
    directory = Path(directory)
    if not directory.exists() and not directory.is_symlink():
        require(not require_nonempty, f'Fonts directory missing: {directory}')
        return {'present': False, 'files': 0, 'total_bytes': 0, 'manifest_sha256': None, 'entries': {}}
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode), f'Fonts path is not a real directory: {directory}')
    entries = {}
    total_bytes = 0
    for entry in sorted(directory.iterdir(), key=lambda p: p.name):
        if entry.name.startswith('.'):
            continue
        require(valid_font_name(entry.name), f'Unsupported font entry name: {entry.name}')
        st = entry.lstat()
        require(stat.S_ISREG(st.st_mode), f'Font entry must be a regular file: {entry.name}')
        require(0 < st.st_size <= MAX_FONT_BYTES, f'Font file size out of range: {entry.name}')
        entries[entry.name] = {'size': st.st_size, 'sha256': file_sha256(entry)}
        total_bytes += st.st_size
    if not entries:
        require(not require_nonempty, f'No font files found in {directory}')
        return {'present': False, 'files': 0, 'total_bytes': 0, 'manifest_sha256': None, 'entries': {}}
    payload = json.dumps(entries, sort_keys=True, separators=(',', ':')).encode()
    manifest_sha = hashlib.sha256(payload).hexdigest()
    return {'present': True, 'files': len(entries), 'total_bytes': total_bytes,
            'manifest_sha256': manifest_sha, 'entries': entries}


def validated_remote_grok_dir(remote_source):
    root = Path(remote_source)
    require(root.is_absolute() and root != Path('/') and '..' not in root.parts,
            'Remote source path must be an absolute path without ..')
    require(root.exists() and not root.is_symlink() and root.is_dir(),
            'Remote source directory is missing or linked')
    grok = root / 'grok-browser'
    dockerfile = grok / 'Dockerfile'
    require(grok.exists() and not grok.is_symlink() and grok.is_dir()
            and dockerfile.exists() and not dockerfile.is_symlink() and dockerfile.is_file(),
            'Remote source does not look like a CFM checkout (missing grok-browser/Dockerfile)')
    return grok


def stream_fonts(local_dir, expected_sha):
    local_dir = Path(local_dir)
    manifest = scan_fonts(local_dir, require_nonempty=True)
    require(manifest['manifest_sha256'] == expected_sha, 'Local fonts changed before streaming')
    with tarfile.open(fileobj=sys.stdout.buffer, mode='w|', format=tarfile.PAX_FORMAT) as archive:
        for name, meta in sorted(manifest['entries'].items()):
            source = local_dir / name
            st = source.lstat()
            require(stat.S_ISREG(st.st_mode) and st.st_size == meta['size'],
                    f'Local font changed while streaming: {name}')
            member = tarfile.TarInfo(name=name)
            member.size = st.st_size
            member.mode = 0o644
            member.mtime = 0
            with source.open('rb') as stream:
                archive.addfile(member, stream)


def receive_fonts(remote_source, expected_sha, incoming):
    require(re.fullmatch(r'[0-9a-f]{64}', expected_sha), 'Invalid expected manifest digest')
    grok = validated_remote_grok_dir(remote_source)
    target = grok / 'mac-fonts'
    if target.exists() or target.is_symlink():
        require(not target.is_symlink() and target.is_dir(), 'Remote mac-fonts path is not a real directory')
    staging = grok / ('.mac-fonts-sync-' + uuid.uuid4().hex)
    previous = grok / ('.mac-fonts-prev-' + uuid.uuid4().hex)
    staging.mkdir(mode=0o755)
    try:
        keep_fd = os.open(staging / '.gitkeep', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        os.close(keep_fd)
        entries = {}
        total_bytes = 0
        with tarfile.open(fileobj=incoming, mode='r|*') as archive:
            for member in archive:
                require(member.isreg() and valid_font_name(member.name) and member.name not in entries
                        and 0 < member.size <= MAX_FONT_BYTES,
                        f'Invalid tar member: {member.name}')
                reader = archive.extractfile(member)
                require(reader is not None, f'Unreadable tar member: {member.name}')
                dest = staging / member.name
                fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
                digest = hashlib.sha256()
                written = 0
                with os.fdopen(fd, 'wb') as out:
                    while True:
                        chunk = reader.read(CHUNK_BYTES)
                        if not chunk:
                            break
                        out.write(chunk)
                        digest.update(chunk)
                        written += len(chunk)
                    out.flush()
                require(written == member.size, f'Truncated font member: {member.name}')
                entries[member.name] = {'size': written, 'sha256': digest.hexdigest()}
                total_bytes += written
        require(entries, 'Incoming archive contained no font files')
        actual_sha = hashlib.sha256(json.dumps(entries, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        require(actual_sha == expected_sha, 'Transferred font manifest digest mismatch')
        had_target = target.exists()
        if had_target:
            os.rename(target, previous)
        try:
            os.rename(staging, target)
        except BaseException:
            if had_target and previous.exists() and not target.exists():
                os.rename(previous, target)
            raise
        if had_target and previous.exists():
            shutil.rmtree(previous)
        verified = scan_fonts(target, require_nonempty=True)
        require(verified['manifest_sha256'] == expected_sha, 'Post-swap font manifest digest mismatch')
        return {'status': 'synced', 'files': verified['files'], 'total_bytes': verified['total_bytes'],
                'manifest_sha256': verified['manifest_sha256']}
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)


def main():
    action = sys.argv[1]
    if action == 'local-manifest':
        result = scan_fonts(Path(sys.argv[2]) / 'grok-browser' / 'mac-fonts', require_nonempty=True)
        print(json.dumps({k: result[k] for k in ('files', 'total_bytes', 'manifest_sha256')}))
    elif action == 'remote-check':
        grok = validated_remote_grok_dir(sys.argv[2])
        result = scan_fonts(grok / 'mac-fonts', require_nonempty=False)
        print(json.dumps({k: result[k] for k in ('present', 'files', 'total_bytes', 'manifest_sha256')}))
    elif action == 'stream':
        stream_fonts(Path(sys.argv[2]) / 'grok-browser' / 'mac-fonts', sys.argv[3])
    elif action == 'receive':
        print(json.dumps(receive_fonts(sys.argv[2], sys.argv[3], sys.stdin.buffer)))
    else:
        raise RuntimeError('Unknown action')


if __name__ == '__main__':
    main()
PY_SYNC_MAC_FONTS
)

cfm_local_json=$(python3 -c "$cfm_runner" "$cfm_program" local-manifest "$cfm_repo_root")
cfm_local_sha=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["manifest_sha256"])' "$cfm_local_json")

cfm_check_cmd=$(python3 -c 'import shlex,sys; print(shlex.join(["python3","-c",sys.argv[1],sys.argv[2],"remote-check",sys.argv[3]]))' "$cfm_runner" "$cfm_program" "$cfm_remote_source")
cfm_remote_json=$(ssh -o BatchMode=yes -- "$cfm_target" "$cfm_check_cmd")
cfm_remote_sha=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("manifest_sha256") or "")' "$cfm_remote_json")

if [[ -n "$cfm_remote_sha" && "$cfm_remote_sha" == "$cfm_local_sha" ]]; then
  python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(json.dumps({"status":"skipped","reason":"already_synced","files":d["files"],"total_bytes":d["total_bytes"],"manifest_sha256":d["manifest_sha256"]}))' "$cfm_local_json"
  exit 0
fi

cfm_receive_cmd=$(python3 -c 'import shlex,sys; print(shlex.join(["python3","-c",sys.argv[1],sys.argv[2],"receive",sys.argv[3],sys.argv[4]]))' "$cfm_runner" "$cfm_program" "$cfm_remote_source" "$cfm_local_sha")
python3 -c "$cfm_runner" "$cfm_program" stream "$cfm_repo_root" "$cfm_local_sha" \
  | ssh -o BatchMode=yes -- "$cfm_target" "$cfm_receive_cmd"
