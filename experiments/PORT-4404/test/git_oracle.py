"""An independent Git implementation (dulwich) as fixture writer and judge. Usage, with DULWICH naming its directory:

  git_oracle.py fixture <directory>        make a repository: two commits, one delta pack, packed refs, a v2 index
  git_oracle.py status <checkout>          print the paths Git would call staged, changed or untracked
  git_oracle.py read <repository> <commit> print {path: [mode, sha1 of content]} and the ancestry, checking every object
"""
import hashlib
import json
import os
import stat
import sys
import zlib

sys.path.insert(0, os.environ["DULWICH"])
from dulwich import porcelain  # noqa: E402
from dulwich.objects import S_ISGITLINK  # noqa: E402
from dulwich.pack import write_pack  # noqa: E402
from dulwich.repo import Repo  # noqa: E402

WHO = b"Fixture <fixture@example.invalid>"


def put(root, path, content, mode=0o644):
    full = os.path.join(root, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with os.fdopen(os.open(full, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode), "wb") as file:
        file.write(content)


def lines(count, salt):
    return b"".join(b"%d %s\n" % (n, hashlib.sha1(b"%d %d" % (n, salt)).hexdigest().encode()) for n in range(count))


def commit(repo, message):
    paths = []
    for base, folders, files in os.walk(repo.path):
        folders[:] = [name for name in folders if name != ".git"]
        paths += [os.path.join(base, name) for name in files]
    porcelain.add(repo, paths)
    return porcelain.commit(repo, message=message, author=WHO, committer=WHO, sign=False)


def fixture(root):
    os.makedirs(root)
    repo = porcelain.init(root)
    put(root, "big.txt", lines(4000, 1))
    put(root, "src/a.ts", b"export const a = 1\n")
    put(root, "src/deep/b.ts", b"export const b = 2\n")
    put(root, "tool.sh", b"#!/bin/sh\necho tool\n", 0o755)
    os.symlink("src/a.ts", os.path.join(root, "current"))
    put(root, "kept.log", b"committed although ignored\n")
    put(root, ".flows/notes", b"committed in the directory Smithers uses\n")
    first = commit(repo, b"first")
    put(root, "big.txt", lines(4000, 1).replace(b"17 ", b"seventeen "))
    put(root, ".gitignore", b"*.log\nnode_modules/\n")
    second = commit(repo, b"second")
    # As a fresh clone has it: everything in one pack, with deltas, and the branch in packed-refs.
    objects = [(repo.object_store[oid], None) for oid in repo.object_store]
    folder = os.path.join(root, ".git", "objects")
    write_pack(os.path.join(folder, "pack", "pack-fixture"), objects, deltify=True, object_format=repo.object_format)
    aside = os.path.join(root, "..", os.path.basename(root) + "-loose")
    os.makedirs(aside)
    for name in os.listdir(folder):
        if len(name) == 2:
            os.rename(os.path.join(folder, name), os.path.join(aside, name))
    head = open(os.path.join(root, ".git", "HEAD")).read().split()[1]
    os.rename(os.path.join(root, ".git", head), os.path.join(aside, "ref"))
    with open(os.path.join(root, ".git", "packed-refs"), "w") as refs:
        refs.write("# pack-refs with: peeled fully-peeled sorted\n%s %s\n" % (second.decode(), head))
    print(json.dumps({"first": first.decode(), "second": second.decode()}))


def read(path, commit_id):
    repo = Repo(path)
    files, ancestry = {}, []

    def walk(tree, prefix):
        tree.check()
        for name, mode, oid in tree.items():
            if S_ISGITLINK(mode):
                files[prefix + name.decode()] = ["160000", oid.decode()]
                continue
            item = repo[oid]
            item.check()
            if stat.S_ISDIR(mode):
                walk(item, prefix + name.decode() + "/")
            else:
                files[prefix + name.decode()] = ["%o" % mode, hashlib.sha1(item.data).hexdigest()]

    top = repo[commit_id.encode()]
    top.check()
    walk(repo[top.tree], "")
    for entry in repo.get_walker(include=[top.id]):
        ancestry.append(entry.commit.id.decode())
    packs = [pack for pack in repo.object_store.packs]
    for pack in packs:
        pack.check()
        # dulwich does not compare the index's checksums with the pack, so do it here.
        raw = open(pack.data.path, "rb").read()
        entries = sorted((offset, crc) for _, offset, crc in pack.index.iterentries())
        for (offset, crc), end in zip(entries, [entry[0] for entry in entries[1:]] + [len(raw) - 20]):
            assert crc is None or zlib.crc32(raw[offset:end]) == crc
    print(json.dumps({"files": files, "ancestry": ancestry, "message": top.message.decode(), "packs": len(packs)}))


def status(root):
    found = porcelain.status(root)
    names = [*(name for names in found.staged.values() for name in names), *found.unstaged, *found.untracked]
    print(json.dumps(sorted(name.decode() if isinstance(name, bytes) else name for name in names)))


{"fixture": fixture, "read": read, "status": status}[sys.argv[1]](*sys.argv[2:])
