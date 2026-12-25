"""Offline tests: python3 -m unittest -v (from this folder). Needs GNU diff3."""
import hashlib
import http.server
import os
import struct
import tempfile
import threading
import unittest
import zlib

import gitread
import triage


class Repo:
    """A small history built in memory and written out as one real pack."""

    def __init__(self):
        self.objects, self.tips, self.clock = {}, {}, 0

    def put(self, kind, data):
        sha = hashlib.sha1(gitread.KINDS[kind] + b" %d\0" % len(data) + data).hexdigest()
        self.objects[sha] = (kind, data)
        return sha

    def tree(self, files):
        entries, folders = {}, {}
        for path, text in files.items():
            head, _, rest = path.partition("/")
            if rest:
                folders.setdefault(head, {})[rest] = text
            else:
                data = text if isinstance(text, bytes) else text.encode()
                entries[head] = ("100644", self.put(3, data))
        for name, inner in folders.items():
            entries[name] = ("40000", self.tree(inner))
        return self.put(2, b"".join(f"{mode} {name}\0".encode() + bytes.fromhex(sha)
                                    for name, (mode, sha) in sorted(entries.items())))

    def commit(self, files, *parents, subject="change"):
        self.clock += 1
        head = f"tree {self.tree(files)}\n" + "".join(f"parent {p}\n" for p in parents)
        who = f"A <a@example.invalid> {self.clock} +0000"
        return self.put(1, f"{head}author {who}\ncommitter {who}\n\n{subject}\n".encode())

    def pack(self, only=None):
        chosen = [o for s, o in self.objects.items() if only is None or s in only]
        body = b"PACK" + struct.pack(">II", 2, len(chosen))
        for kind, data in chosen:
            body += header(kind, len(data)) + zlib.compress(data)
        return body + hashlib.sha1(body).digest()


def header(kind, size):
    byte, size, out = kind << 4 | size & 15, size >> 4, b""
    while size:
        out += bytes([byte | 128])
        byte, size = size & 127, size >> 7
    return out + bytes([byte])


BASE = {"a.txt": "one\ntwo\nthree\nfour\nfive\nsix\n", "old/x.txt": "x\n", "keep.txt": "k\n"}


def text(**changes):
    words = "one two three four five six".split()
    return "".join(changes.get(w, w) + "\n" for w in words)


class Folder(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def store(self, *packs):
        store = gitread.Store(os.path.join(self.folder, "objects"))
        for i, data in enumerate(packs):
            path = os.path.join(self.folder, f"{i}.pack")
            with open(path, "wb") as f:
                f.write(data)
            store.add(path)
        return store


class Classify(Folder):
    def setUp(self):
        super().setUp()
        self.repo = Repo()
        self.base = self.repo.commit(BASE, subject="base")

    def run_on(self, main, **tips):
        self.repo.tips = {"main": main, **tips}
        history = triage.History(self.store(self.repo.pack()), main)
        self.wanted = None

        def load(shas):
            self.wanted = shas
        rows = triage.triage(history, self.repo.tips, load)
        self.table = {r["branch"]: r for r in triage.report(history, self.repo.tips, rows)}
        return {n: (r["group"], r["reason"]) for n, r in self.table.items()}

    def one(self, main_files, branch_files, *between):
        """Classify one branch off base; `between` are main's intermediate states."""
        main = self.base
        for files in (*between, main_files):
            main = self.repo.commit(files, main, subject="main moves")
        return self.run_on(main, b=self.repo.commit(branch_files, self.base, subject="branch work"))["b"]

    def test_ancestor(self):
        main = self.repo.commit({**BASE, "n": "1\n"}, self.base)
        self.assertEqual(self.run_on(main, b=self.base)["b"], ("contained", "ancestor"))

    def test_same_change_under_another_subject(self):
        new = {**BASE, "a.txt": text(two="TWO")}
        self.assertEqual(self.one(new, new), ("contained", "content"))
        self.assertEqual(self.table["b"]["unmatched"], 1)

    def test_landed_then_built_on(self):
        landed = {**BASE, "a.txt": text(two="TWO")}
        self.assertEqual(self.one({**BASE, "a.txt": text(two="2")}, landed, landed), ("contained", "content"))
        self.assertEqual(self.table["b"]["states"], {"superseded": 1})

    def test_landed_beside_other_edits_needs_contents(self):
        self.assertEqual(self.one({**BASE, "a.txt": text(two="TWO", six="SIX")},
                                  {**BASE, "a.txt": text(two="TWO")}), ("contained", "content"))
        self.assertEqual(len(self.wanted), 3)

    def test_landed_then_undone(self):
        self.assertEqual(self.one(BASE, {**BASE, "a.txt": text(two="TWO")},
                                  {**BASE, "a.txt": text(two="TWO")}), ("decide", "reverted"))

    def test_added_file_landed_then_deleted(self):
        new = {**BASE, "new.txt": "n\n"}
        self.assertEqual(self.one({**BASE, "z": "z\n"}, new, new), ("contained", "content"))
        self.assertEqual(self.table["b"]["states"], {"retired": 1})

    def test_moved_on_main(self):
        self.assertEqual(self.one({**BASE, "lib/new.txt": "n\n"}, {**BASE, "new.txt": "n\n"}),
                         ("contained", "content"))

    def test_content_from_before_the_branch_is_not_a_landing(self):
        start = self.repo.commit({**BASE, "a.txt": text(two="TWO")}, self.base)
        branch = self.repo.commit(BASE, start)
        main = self.repo.commit({**BASE, "a.txt": text(two="TWO"), "z": "z\n"}, start)
        self.assertEqual(self.run_on(main, b=branch)["b"], ("retest", "clean"))

    def test_clean_edit_beside_main_edit(self):
        self.assertEqual(self.one({**BASE, "a.txt": text(six="SIX")}, {**BASE, "a.txt": text(one="ONE")}),
                         ("retest", "clean"))

    def test_conflict_counts_lines_already_on_main(self):
        self.assertEqual(self.one({**BASE, "a.txt": text(two="2", six="SIX")},
                                  {**BASE, "a.txt": text(two="TWO", six="SIX")}), ("decide", "conflict"))
        self.assertEqual(self.table["b"]["lines"], (1, 2))
        path = os.path.join(self.folder, "t.tsv")
        triage.write_table(self.table.values(), path)
        with open(path) as f:
            row = f.read().split("\n")[1].split("\t")
        self.assertEqual(row, ["decide", "conflict", "b", self.repo.tips["b"][:8], "1", "50%", "", ""])

    def test_binary_conflict(self):
        self.repo = Repo()
        self.base = self.repo.commit({"i": b"\0a"})
        self.assertEqual(self.one({"i": b"\0b"}, {"i": b"\0c"}), ("decide", "conflict"))

    def test_file_deleted_on_main(self):
        gone = {k: v for k, v in BASE.items() if k != "old/x.txt"}
        self.assertEqual(self.one(gone, {**BASE, "old/x.txt": "y\n"}), ("decide", "removed"))

    def test_new_file_in_folder_main_deleted(self):
        gone = {k: v for k, v in BASE.items() if k != "old/x.txt"}
        self.assertEqual(self.one(gone, {**BASE, "old/deep/y.txt": "y\n"}), ("decide", "removed"))
        self.assertEqual(self.one(gone, {**BASE, "old/y.txt": "y\n", "fresh/n.txt": "n\n"}),
                         ("decide", "partly-removed"))

    def test_deletions(self):
        gone = {k: v for k, v in BASE.items() if k != "keep.txt"}
        self.assertEqual(self.one({**gone, "z": "z\n"}, gone), ("contained", "content"))
        self.assertEqual(self.one({**BASE, "z": "z\n"}, gone), ("retest", "clean"))
        self.assertEqual(self.one({**BASE, "keep.txt": "K\n"}, gone), ("decide", "conflict"))
        self.assertEqual(self.one({**BASE, "z": "z\n"}, gone, gone), ("decide", "reverted"))

    def test_only_generated_files_left(self):
        self.assertEqual(self.one({**BASE, "bun.lock": "m\n"}, {**BASE, "bun.lock": "b\n"}),
                         ("contained", "generated-only"))

    def test_run_output_is_not_work_to_test(self):
        main = {**BASE, "z": "z\n"}
        self.assertEqual(self.one(main, {**BASE, "lines.txt": "l\n", "node_modules/x": "x\n"}),
                         ("decide", "scratch-only"))
        self.assertEqual(self.one(main, {**BASE, "lines.txt": "l\n", "b/c": "c\n"}), ("retest", "clean"))

    def test_unresolved_jj_conflict(self):
        tip = {**BASE, ".jjconflict-base-0/a.txt": "1\n", ".jjconflict-side-0/a.txt": "2\n"}
        self.assertEqual(self.one({**BASE, "z": "z\n"}, tip), ("decide", "unresolved"))

    def test_unrelated_history(self):
        main = self.repo.commit({**BASE, "z": "z\n"}, self.base)
        self.assertEqual(self.run_on(main, b=self.repo.commit({"q": "q\n"}))["b"], ("decide", "no-base"))

    def test_base_is_the_last_merge_from_main(self):
        first = self.repo.commit({**BASE, "b": "1\n"}, self.base)
        main = self.repo.commit({**BASE, "z": "z\n"}, self.base)
        merged = self.repo.commit({**BASE, "b": "1\n", "z": "z\n"}, first, main)
        self.run_on(self.repo.commit({**BASE, "z": "y\n"}, main), b=merged)
        self.assertEqual((self.table["b"]["base"], self.table["b"]["files"]), (main, 1))

    def line_of(self, line_text, main_files):
        """LINE branches on one shared commit, each adding its own file."""
        line = self.repo.commit({**BASE, "a.txt": line_text}, self.base)
        tips = {f"b{i}": self.repo.commit({**BASE, "a.txt": line_text, f"f{i}": f"{i}\n"}, line)
                for i in range(triage.LINE)}
        return line, self.run_on(self.repo.commit(main_files, self.base), **tips)

    def test_shared_line_is_judged_once(self):
        line, got = self.line_of(text(two="TWO"), {**BASE, "a.txt": text(two="2"), "f0": "0\n"})
        self.assertEqual(got["b0"], ("decide", "line-only"))
        self.assertEqual(got["b1"], ("retest", "clean"))
        self.assertEqual(self.table["b1"]["line"], line)

    def test_branch_on_a_landed_line(self):
        _, got = self.line_of(text(two="TWO"), {**BASE, "a.txt": text(two="TWO"), "f0": "0\n"})
        self.assertEqual(got["b0"], ("contained", "content"))

    def test_same_tip_and_nested_branches(self):
        low = self.repo.commit({**BASE, "p": "p\n"}, self.base)
        top = self.repo.commit({**BASE, "p": "p\n", "q": "q\n"}, low)
        self.run_on(self.repo.commit({**BASE, "z": "z\n"}, self.base), low=low, twin=low, top=top)
        self.assertEqual(self.table["twin"]["same_tip_as"], "low")
        self.assertEqual((self.table["low"]["inside"], self.table["top"]["inside"]), ("top", None))


class Reading(Folder):
    def test_offset_and_named_deltas(self):
        base = b"hello world\n"
        delta = bytes([len(base), 11, 0x90, 6, 5]) + b"there"
        sha = hashlib.sha1(b"blob 12\0" + base).digest()
        first = header(3, len(base)) + zlib.compress(base)
        by_offset = header(6, len(delta)) + bytes([len(first)]) + zlib.compress(delta)
        by_name = header(7, len(delta)) + sha + zlib.compress(delta)
        for second in (by_offset, by_name):
            body = b"PACK" + struct.pack(">II", 2, 2) + first + second
            store = self.store(body + hashlib.sha1(body).digest())
            self.assertEqual(store.get(hashlib.sha1(b"blob 11\0hello there").hexdigest()), b"hello there")

    def test_delta_with_wrong_sizes(self):
        with self.assertRaises(ValueError):
            gitread.apply_delta(b"abc", bytes([4, 1, 1]) + b"x")
        with self.assertRaises(ValueError):
            gitread.apply_delta(b"abc", bytes([3, 2, 1]) + b"x")

    def test_corrupt_pack(self):
        with self.assertRaises(ValueError):
            self.store(b"PACK" + bytes(40))

    def test_wire_round_trip(self):
        repo = Repo()
        tip = repo.commit(BASE)
        asked = []

        class Host(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                asked.append((self.path, body))
                if b"ls-refs" in body:
                    out = gitread._pkt(f"{tip} refs/heads/feat/x\n")
                elif b"0" * 40 in body:
                    out = gitread._pkt("ERR not our ref")
                else:
                    data, out = repo.pack(), gitread._pkt("packfile\n") + b"0007\x02hi"
                    for i in range(0, len(data), 1000):
                        out += b"%04x\1" % (len(data[i:i + 1000]) + 5) + data[i:i + 1000]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(out + b"0000")

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Host)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url, path = f"http://127.0.0.1:{server.server_port}", os.path.join(self.folder, "p")
        self.assertEqual(gitread.branches(url), {"feat/x": tip})
        gitread.fetch(url, [tip], path, "blob:none")
        store = gitread.Store(path + ".objects")
        store.add(path)
        self.assertEqual(gitread.parse_commit(store.get(tip))["subject"], "change")
        self.assertIn(b"filter blob:none", asked[1][1])
        with self.assertRaises(RuntimeError):
            gitread.fetch(url, ["0" * 40], path)
        self.assertEqual({p for p, _ in asked}, {"/git-upload-pack"})


if __name__ == "__main__":
    unittest.main()
