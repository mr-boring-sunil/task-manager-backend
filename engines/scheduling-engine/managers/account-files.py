import datetime
from itertools import chain
import json
import os
from pathlib import Path
import pwd
import shutil
import stat
import sys
import tempfile
import zipfile


def run(request):
    account = pwd.getpwuid(os.getuid())
    home = Path(account.pw_dir).resolve(strict=True)
    other_homes = {Path(p.pw_dir).resolve() for p in pwd.getpwall()
                   if p.pw_uid != account.pw_uid and p.pw_dir not in ('', '/')}
    protected = set(map(Path, request['protected'])) | other_homes
    sensitive = {'.git', '.ssh', '.gnupg', '.aws', '.bash_history', 'node_modules', '.task-manager-runtime'}
    shares = [Path(p).resolve() for p in request['shares']]
    roots = [home, *shares]

    def blocked(target):
        return target == Path('/') or any(target.is_relative_to(p) for p in protected) or any(
            part.lower() in sensitive or part.lower().startswith('.env')
            for part in target.parts
        )

    def checked(value, write=False):
        lexical = Path(os.path.abspath(value))
        real = lexical.resolve()
        allowed = [home] if write else roots
        if (blocked(lexical) or blocked(real)
                or not all(any(p.is_relative_to(root) for root in allowed) for p in (lexical, real))
                or (write and any(p.is_relative_to(root) for p in (lexical, real) for root in shares))):
            raise PermissionError('Path is outside your permitted storage locations')
        if write and (real != lexical or real == home or any(p.is_relative_to(real) for p in protected)):
            raise PermissionError('Directory contains protected files')
        return real

    operation = request['operation']
    if operation == 'publish':
        # The parent supplies a ZIP stream containing only files from this run.
        result_root = home / 'Task Manager' / 'Runs'
        for folder in (result_root.parent, result_root):
            if folder.is_symlink():
                raise PermissionError('Results directory is a symbolic link')
            folder.mkdir(mode=0o700, exist_ok=True)
            if folder.stat().st_uid != account.pw_uid or folder.stat().st_mode & 0o077:
                raise PermissionError('Results directory must be private and owned by you')
        folder_name = request['folderName']
        if Path(folder_name).name != folder_name or folder_name in ('', '.', '..'):
            raise ValueError('Invalid result folder name')
        legacy = result_root / request['runId']
        result = checked(legacy if legacy.exists() else result_root / folder_name, write=True)
        if result.exists():
            if result.is_dir() and result.stat().st_uid == account.pw_uid and not result.stat().st_mode & 0o077:
                with open(os.devnull, 'wb') as sink:
                    shutil.copyfileobj(sys.stdin.buffer, sink)
                return str(result)
            raise PermissionError('Result path already exists')
        with tempfile.TemporaryDirectory(dir=result_root) as staging:
            temporary = Path(staging)
            with (temporary / 'input.zip').open('wb') as archive:
                shutil.copyfileobj(sys.stdin.buffer, archive)
            output = temporary / 'output'
            output.mkdir(mode=0o700)
            with zipfile.ZipFile(temporary / 'input.zip') as archive:
                if not archive.infolist():
                    return None
                for entry in archive.infolist():
                    if Path(entry.filename).name != entry.filename or entry.filename in ('.', '..') or entry.is_dir():
                        raise ValueError('Invalid result filename')
                    with archive.open(entry) as source, (output / entry.filename).open('xb') as destination:
                        shutil.copyfileobj(source, destination)
            output.rename(result)
        return str(result)

    target = checked(request.get('path') or home, write=operation in ('delete', 'zip', 'unzip'))
    if operation == 'download':
        directory = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
        try:
            for part in target.parts[1:-1]:
                nested = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                os.close(directory)
                directory = nested
            fd = os.open(target.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise PermissionError('Only regular files can be downloaded')
            print(json.dumps({'data': {'name': target.name, 'size': info.st_size}}), flush=True)
            shutil.copyfileobj(source, sys.stdout.buffer)
        return None
    if operation == 'delete':
        info = target.lstat()
        if stat.S_ISDIR(info.st_mode):
            if any(blocked(item) for item in target.rglob('*')):
                raise PermissionError('Directory contains protected files')
            shutil.rmtree(target)
        elif stat.S_ISREG(info.st_mode):
            target.unlink()
        else:
            raise PermissionError('Only regular files and directories can be deleted')
        return dict(success=True, path=str(target), name=target.name, isDirectory=stat.S_ISDIR(info.st_mode))

    if operation == 'zip':
        name = request.get('option') or target.name
        if Path(name).name != name or name in ('.', '..'):
            raise ValueError('Invalid archive name')
        stem = name.removesuffix('.zip')
        for number in range(2000):
            suffix = f'_{number}' if number else ''
            destination = checked(target.parent / f'{stem}{suffix}.zip', write=True)
            try:
                archive_file = destination.open('xb')
            except FileExistsError:
                continue
            try:
                with archive_file, zipfile.ZipFile(archive_file, 'w', zipfile.ZIP_DEFLATED) as archive:
                    for item in chain([target], target.rglob('*')):
                        if item.is_symlink() or blocked(item) or (not item.is_file() and not item.is_dir()):
                            continue
                        checked(item, write=True)
                        archive.write(item, str(item.relative_to(target.parent)))
            except Exception:
                destination.unlink()
                raise
            return dict(success=True, archivePath=str(destination), archiveName=destination.name,
                        sourcePath=str(target), sourceName=target.name, size=destination.stat().st_size,
                        isDirectory=target.is_dir())
        raise ValueError('No available archive name')

    if operation == 'unzip':
        if target.suffix.lower() != '.zip' or target.stat().st_size > 100 * 1024 * 1024:
            raise ValueError('Select a ZIP archive no larger than 100 MiB')
        destination = checked(request.get('option') or target.with_suffix(''), write=True)
        with zipfile.ZipFile(target) as archive:
            entries = archive.infolist()
            if len(entries) > 2000 or sum(p.file_size for p in entries) > 256 * 1024 * 1024:
                raise ValueError('Archive exceeds extraction limits')
            for entry in entries:
                name = Path(entry.filename)
                kind = stat.S_IFMT(entry.external_attr >> 16)
                if name.is_absolute() or '..' in name.parts or '\\' in entry.filename or kind not in (0, stat.S_IFDIR, stat.S_IFREG):
                    raise ValueError('Unsafe archive entry')
                checked(destination / name, write=True)
            destination.mkdir(mode=0o700)
            try:
                for entry in entries:
                    output = destination / entry.filename
                    if entry.is_dir():
                        output.mkdir(parents=True, exist_ok=True)
                    else:
                        output.parent.mkdir(parents=True, exist_ok=True)
                        with archive.open(entry) as source, output.open('xb') as file:
                            shutil.copyfileobj(source, file)
            except Exception:
                shutil.rmtree(destination)
                raise
        return dict(success=True, archivePath=str(target), archiveName=target.name,
                    extractedTo=str(destination), folderName=destination.name, entryCount=len(entries))

    if not target.is_dir():
        target = checked(target.parent)
    items = []
    for entry in target.iterdir():
        if entry.name.startswith('.') and entry.name != '.config':
            continue
        try:
            real = checked(entry)
            info = real.stat()
            directory = stat.S_ISDIR(info.st_mode)
            if not (directory or stat.S_ISREG(info.st_mode)) or not os.access(real, os.R_OK | (os.X_OK if directory else 0)):
                continue
        except OSError:
            continue
        items.append(dict(name=entry.name, path=str(entry), type='directory' if directory else 'file',
                          size=0 if directory else info.st_size, extension=None if directory else entry.suffix[1:].lower(),
                          modifiedAt=datetime.datetime.fromtimestamp(info.st_mtime, datetime.timezone.utc).isoformat()))
    items.sort(key=lambda item: (item['type'] != 'directory', item['name'].casefold()))
    parent = target.parent if any(target.parent.is_relative_to(root) for root in roots) and not blocked(target.parent) else None
    return dict(currentPath=str(target), parentPath=str(parent) if parent else None, homePath=str(home),
                sharedPaths=[str(p) for p in shares if p.is_dir() and not blocked(p) and os.access(p, os.R_OK | os.X_OK)],
                items=items, count=len(items))


os.umask(0o077)
try:
    status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines()
                  if ':' in line)
    if os.geteuid() == 0 or int(status['CapEff'], 16) or int(status['CapPrm'], 16):
        raise PermissionError('File helper must run without elevated privileges')
    request = json.loads(sys.argv[1])
    result = run(request)
    if result is not None or request['operation'] == 'publish':
        print(json.dumps({'data': result}))
except (OSError, ValueError, zipfile.BadZipFile) as error:
    print(json.dumps({'error': str(error)}))
