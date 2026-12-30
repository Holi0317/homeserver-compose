import json
import os
import stat


ROOTS = ('/etc/systemd/system', '/run/systemd/system')
DEPENDENCIES = ('.wants', '.requires', '.upholds')


def inspect(path, unit, fragment, dependency):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    target = None
    if stat.S_ISLNK(info.st_mode):
        target = os.path.normpath(os.path.join(os.path.dirname(path), os.readlink(path)))
    if target != fragment and not (dependency and os.path.basename(path) == unit):
        return None
    return {
        'path': path,
        'target': target,
        'identity': f'{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}',
    }


def scan(roots, unit, fragment):
    links = []
    for root in roots:
        try:
            entries = os.listdir(root)
        except FileNotFoundError:
            continue
        for name in entries:
            path = os.path.join(root, name)
            link = inspect(path, unit, fragment, False)
            if link is not None:
                links.append(link)
            if not name.endswith(DEPENDENCIES):
                continue
            try:
                dependencies = os.listdir(path)
            except (FileNotFoundError, NotADirectoryError):
                continue
            for dependency in dependencies:
                link = inspect(os.path.join(path, dependency), unit, fragment, True)
                if link is not None:
                    links.append(link)
    return sorted(links, key=lambda link: link['path'])


def operate(roots=ROOTS):
    unit, fragment = os.environ['UNIT'], os.environ['FRAGMENT']
    current = scan(roots, unit, fragment)
    if 'LINKS' not in os.environ:
        return {'links': current}
    expected = {link['path']: link for link in json.loads(os.environ['LINKS'])}
    if any(link['target'] != fragment or expected.get(link['path']) != link for link in current):
        return {'blocked': 'unit has an unowned or changed enablement link'}
    for link in current:
        path = link['path']
        # Never unlink through a different configuration directory or a replaced link.
        if os.path.realpath(os.path.dirname(path)) != os.path.dirname(path):
            raise RuntimeError('unit enablement directory is not canonical')
        if inspect(path, unit, fragment, True) != link:
            raise RuntimeError('unit enablement changed during disable')
        os.unlink(path)
    if scan(roots, unit, fragment):
        raise RuntimeError('unit enablement still present after disable')
    return {'links': []}


if __name__ == '__main__':
    print(json.dumps(operate()))
