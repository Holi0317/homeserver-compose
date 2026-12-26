import errno
import hashlib
import json
import os
import secrets
import stat
import sys
from contextlib import contextmanager


class Blocked(Exception):
    pass


class ParentMissing(Exception):
    pass


@contextmanager
def parent(path):
    parts = path.split('/')[1:]
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            try:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                raise ParentMissing from None
            except OSError as error:
                if error.errno in (errno.ENOTDIR, errno.ELOOP):
                    raise Blocked('parent is a symlink or not a directory') from None
                raise
            os.close(fd)
            fd = child
        yield fd, parts[-1]
    finally:
        os.close(fd)


def identity(info):
    return f'{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}'


def inspect(fd, name, *, digest=False):
    try:
        before = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise Blocked('path is not a regular file with a single link')
    result = {'identity': identity(before)}
    if digest:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(handle, 'rb') as file:
            if identity(os.fstat(file.fileno())) != result['identity']:
                raise Blocked('file changed during inspection')
            result['digest'] = hashlib.file_digest(file, 'sha256').hexdigest()
            if identity(os.fstat(file.fileno())) != result['identity']:
                raise Blocked('file changed during inspection')
        result['metadata'] = {
            'mode': f'{stat.S_IMODE(before.st_mode):o}',
            'owner': str(before.st_uid),
            'group': str(before.st_gid),
        }
    return result


def replace(fd, name, expected):
    temporary = '.lab-file-' + secrets.token_hex(12)
    handle = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        with os.fdopen(handle, 'wb') as file:
            for chunk in iter(lambda: sys.stdin.buffer.read(65536), b''):
                file.write(chunk)
            file.flush()
            os.fchown(file.fileno(), int(os.environ['OWNER']), int(os.environ['GROUP']))
            os.fchmod(file.fileno(), int(os.environ['MODE'], 8))
            staged = os.fstat(file.fileno())
        current = inspect(fd, name)
        if (current and current['identity']) != expected:
            raise Blocked('file changed before write')
        if expected is None:
            try:
                os.link(temporary, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError:
                raise Blocked('file appeared before creation') from None
        else:
            os.replace(temporary, name, src_dir_fd=fd, dst_dir_fd=fd)
    finally:
        try:
            os.unlink(temporary, dir_fd=fd)
        except FileNotFoundError:
            pass
    installed = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if (installed.st_dev, installed.st_ino) != (staged.st_dev, staged.st_ino) or installed.st_nlink != 1:
        raise Blocked('file changed after write')
    return {'identity': identity(installed)}


def operate():
    path = os.environ['FILE_PATH']
    action = os.environ['ACTION']
    expected = os.environ.get('IDENTITY') or None
    if not path.startswith('/') or any(part in ('', '.', '..') for part in path.split('/')[1:]):
        raise Blocked('path must be canonical and absolute')
    try:
        with parent(path) as (fd, name):
            if action in ('probe', 'identify'):
                return {'file': inspect(fd, name, digest=action == 'probe')}
            if action == 'write':
                return {'file': replace(fd, name, expected)}
            if action != 'remove':
                raise ValueError('unknown file operation')
            current = inspect(fd, name)
            if current is None:
                return {'outcome': 'alreadyAbsent'}
            if expected != current['identity']:
                raise Blocked('file incarnation changed')
            os.unlink(name, dir_fd=fd)
    except ParentMissing:
        if action in ('probe', 'identify'):
            return {'file': None}
        if action == 'remove':
            return {'outcome': 'alreadyAbsent'}
        raise RuntimeError('file parent directory is missing') from None
    try:
        with parent(path) as (fd, name):
            if inspect(fd, name) is not None:
                raise RuntimeError('file is still present after unlink')
    except ParentMissing:
        pass
    except Blocked as error:
        raise RuntimeError('could not verify absence after unlink') from error
    return {'outcome': 'removed'}


try:
    print(json.dumps(operate()))
except Blocked as error:
    print(json.dumps({'outcome': 'blocked', 'reason': str(error)}))
