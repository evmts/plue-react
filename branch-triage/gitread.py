"""Read a public repository's history over HTTPS without a version control tool.

Speaks the read half of protocol v2 (ls-refs, fetch) and decodes the returned
packs. Nothing here can write to a remote: there is no push code.
"""
import hashlib
import mmap
import os
import re
import struct
import urllib.request
import zlib

KINDS = {1: b"commit", 2: b"tree", 3: b"blob", 4: b"tag"}


def _pkt(text):
    raw = text.encode()
    return b"%04x" % (len(raw) + 4) + raw


def _post(url, body):
    return urllib.request.urlopen(urllib.request.Request(url + "/git-upload-pack", body, {
        "Content-Type": "application/x-git-upload-pack-request",
        "Accept": "application/x-git-upload-pack-result",
        "Git-Protocol": "version=2",
        "User-Agent": "git/2.0 branch-triage",
    }), timeout=300)


def _packets(stream):
    while True:
        head = stream.read(4)
        if len(head) < 4:
            return
        size = int(head, 16)
        if size >= 4:
            yield stream.read(size - 4)


def branches(url):
    """Every branch name and its tip."""
    body = _pkt("command=ls-refs\n") + b"0001" + _pkt("ref-prefix refs/heads/\n") + b"0000"
    with _post(url, body) as stream:
        lines = [p.decode().rstrip("\n").split(" ", 1) for p in _packets(stream)]
    return {name[len("refs/heads/"):]: sha for sha, name in lines}


def fetch(url, wants, out, only=None):
    """Save one self-contained pack holding `wants`; `only` is an object filter."""
    body = _pkt("command=fetch\n") + b"0001" + _pkt("ofs-delta\n") + _pkt("no-progress\n")
    if only:
        body += _pkt(f"filter {only}\n")
    body += b"".join(_pkt(f"want {sha}\n") for sha in sorted(set(wants)))
    with _post(url, body + _pkt("done\n") + b"0000") as stream, open(out + ".part", "wb") as f:
        for packet in _packets(stream):
            if packet[:1] == b"\1":
                f.write(packet[1:])
            elif packet[:1] == b"\3" or packet.startswith(b"ERR"):
                raise RuntimeError(packet.decode(errors="replace"))
    os.replace(out + ".part", out)


def apply_delta(base, delta):
    pos = 0

    def number():
        nonlocal pos
        value = shift = 0
        while True:
            byte = delta[pos]
            pos += 1
            value |= (byte & 127) << shift
            shift += 7
            if byte < 128:
                return value

    if number() != len(base):
        raise ValueError("delta base size mismatch")
    size, parts = number(), []
    while pos < len(delta):
        op = delta[pos]
        pos += 1
        if op & 128:
            start = length = 0
            for bit in range(4):
                if op >> bit & 1:
                    start |= delta[pos] << 8 * bit
                    pos += 1
            for bit in range(3):
                if op >> (4 + bit) & 1:
                    length |= delta[pos] << 8 * bit
                    pos += 1
            parts.append(base[start:start + (length or 65536)])
        else:
            parts.append(delta[pos:pos + op])
            pos += op
    result = b"".join(parts)
    if len(result) != size:
        raise ValueError("delta result size mismatch")
    return result


class Store:
    """Objects from one or more packs, inflated to a scratch file and mapped."""

    def __init__(self, scratch):
        self.path, self.index, self.size, self.map = scratch, {}, 0, None
        open(scratch, "wb").close()

    def add(self, pack_path):
        with open(pack_path, "rb") as f:
            pack = f.read()
        if pack[:4] != b"PACK" or hashlib.sha1(pack[:-20]).digest() != pack[-20:]:
            raise ValueError(f"corrupt pack {pack_path}")
        self.map = None
        placed, pos, recent = {}, 12, {}
        with open(self.path, "r+b") as out:
            out.seek(self.size)
            for _ in range(struct.unpack(">I", pack[8:12])[0]):
                begin, byte = pos, pack[pos]
                pos += 1
                kind = byte >> 4 & 7
                while byte & 128:
                    byte = pack[pos]
                    pos += 1
                parent = None
                if kind == 6:
                    byte = pack[pos]
                    pos += 1
                    back = byte & 127
                    while byte & 128:
                        byte = pack[pos]
                        pos += 1
                        back = (back + 1) << 7 | byte & 127
                    parent = placed[begin - back]
                elif kind == 7:
                    parent = self.index[pack[pos:pos + 20].hex()]
                    pos += 20
                stream, data, at = zlib.decompressobj(), b"", pos
                while not stream.eof:
                    chunk = pack[at:at + 65536]
                    if not chunk:
                        raise ValueError("truncated pack")
                    data += stream.decompress(chunk)
                    at += len(chunk)
                pos = at - len(stream.unused_data)
                if parent:
                    kind, start, length = parent
                    base = recent.get(start)
                    if base is None:
                        out.flush()
                        base = os.pread(out.fileno(), length, start)
                    data = apply_delta(base, data)
                name = hashlib.sha1(KINDS[kind] + b" %d\0" % len(data) + data).hexdigest()
                entry = placed[begin] = self.index[name] = (kind, self.size, len(data))
                recent[self.size] = data
                if len(recent) > 4096:
                    recent.pop(next(iter(recent)))
                out.write(data)
                self.size += len(data)

    def get(self, sha):
        if self.map is None:
            with open(self.path, "rb") as f:
                self.map = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        _, start, length = self.index[sha]
        return self.map[start:start + length]


def parse_tree(data):
    entries, pos = {}, 0
    while pos < len(data):
        space, nul = data.index(b" ", pos), data.index(b"\0", pos)
        entries[data[space + 1:nul].decode(errors="surrogateescape")] = (
            data[pos:space].decode(), data[nul + 1:nul + 21].hex())
        pos = nul + 21
    return entries


def parse_commit(data):
    head, _, message = data.partition(b"\n\n")
    return {
        "tree": re.search(rb"^tree (\w+)", head, re.M)[1].decode(),
        "parents": [p.decode() for p in re.findall(rb"^parent (\w+)", head, re.M)],
        "time": int(re.search(rb"^committer .* (\d+) \S+$", head, re.M)[1]),
        "subject": message.lstrip(b"\n").split(b"\n")[0].decode(errors="replace").strip(),
    }
