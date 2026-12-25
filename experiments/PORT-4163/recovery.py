"""Offline issue-summary refresh experiment. Run: python3 recovery.py test|demo|bench."""

import argparse
from contextlib import contextmanager
import gzip
import json
from pathlib import Path
import sqlite3
from statistics import median
import sys
import tempfile
from time import perf_counter

SCOPE = "repo-issues-summary/v1"
WIDTH = 64
BASE_REQUEST = b'{"offset":"-1"}'


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode()


def pack(value):
    return gzip.compress(encode(value), compresslevel=6, mtime=0)


def unpack(data):
    return json.loads(gzip.decompress(data))


@contextmanager
def snapshot(db):
    db.execute("BEGIN")
    try:
        yield
    finally:
        db.rollback()


def bucket(number):
    return (number - 1) // WIDTH


def stored(row):
    n, title, kind, state, updated = (row[k] for k in ("number", "title", "kind", "state", "updated"))
    if (type(n) is not int or n < 1 or type(updated) is not int
            or not isinstance(title, str) or kind not in ("issue", "pull")
            or state not in ("open", "closed")):
        raise ValueError("bad summary")
    return (n, bucket(n), kind, state, title, updated, encode(row))


class Source:
    """Authoritative rows and bucket revisions advance in one SQLite commit."""

    def __init__(self, path=":memory:"):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS clock(epoch INTEGER, rev INTEGER);
            INSERT INTO clock SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM clock);
            CREATE TABLE IF NOT EXISTS versions(b INTEGER PRIMARY KEY, v INTEGER NOT NULL, n INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS items(n INTEGER PRIMARY KEY, b INTEGER NOT NULL, data BLOB NOT NULL);
            CREATE INDEX IF NOT EXISTS by_bucket ON items(b,n);
        """)

    def commit(self, changes):
        with self.db as db:
            db.execute("UPDATE clock SET rev=rev+1")
            _, rev = self.at()
            dirty = set()
            for n, row in changes.items():
                if type(n) is not int or n < 1:
                    raise ValueError("bad key")
                if row is None:
                    db.execute("DELETE FROM items WHERE n=?", (n,))
                else:
                    item = stored(row)
                    if item[0] != n:
                        raise ValueError("key disagrees with row")
                    db.execute("INSERT OR REPLACE INTO items VALUES (?,?,?)", (n, item[1], item[-1]))
                dirty.add(bucket(n))
            db.executemany("INSERT OR REPLACE INTO versions SELECT ?,?,count(*) FROM items WHERE b=?",
                           ((b, rev, b) for b in dirty))

    def reset_epoch(self):
        """Only authoritative metadata resets require a new durable epoch."""
        with self.db as db:
            db.execute("UPDATE clock SET epoch=epoch+1, rev=0")
            db.execute("UPDATE versions SET v=0")

    def at(self):
        return list(self.db.execute("SELECT epoch,rev FROM clock").fetchone())

    def rows(self, b=None):
        where, params = ("", ()) if b is None else (" WHERE b=?", (b,))
        return [json.loads(raw) for (raw,) in self.db.execute(
            "SELECT data FROM items" + where + " ORDER BY n", params
        )]

    def full(self, compressed):
        with snapshot(self.db):
            payload = {"scope": SCOPE, "at": self.at(),
                       "messages": [change(n["number"], n) for n in self.rows()] + [READY]}
        return (pack if compressed else encode)(payload)

    def refresh(self, request, *, after_manifest=None):
        base = unpack(request)
        if base["scope"] != SCOPE:
            raise ValueError("wrong collection")
        with snapshot(self.db):
            at = self.at()
            if base["at"] > at:
                raise ValueError("source went backwards")
            versions = {str(b): [v, n] for b, v, n in self.db.execute("SELECT b,v,n FROM versions ORDER BY b")}
            old = base["v"] if at[0] == base["at"][0] and base["v"] is not None else {}
            if after_manifest:
                after_manifest()
            pages = [[b, self.rows(int(b))] for b, v in versions.items() if old.get(b) != v]
        return pack({"base": base, "at": at, "v": versions, "pages": pages})


READY = {"headers": {"control": "up-to-date"}}


def change(number, row):
    return {"key": str(number), "value": row if row is not None else {"number": number},
            "headers": {"operation": "insert" if row is not None else "delete"}}


class Interrupted(Exception):
    pass


class Device:
    def __init__(self, path=":memory:"):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS receipt(scope TEXT PRIMARY KEY, at TEXT NOT NULL, v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS items(n INTEGER PRIMARY KEY, b INTEGER, kind TEXT, state TEXT,
                                            title TEXT, updated INTEGER, data BLOB);
            CREATE INDEX IF NOT EXISTS client_bucket ON items(b);
        """)

    def receipt(self):
        row = self.db.execute("SELECT at,v FROM receipt WHERE scope=?", (SCOPE,)).fetchone()
        return {"scope": SCOPE, "at": json.loads(row[0]) if row else [0, 0],
                "v": json.loads(row[1]) if row else None}

    def request(self):
        return pack(self.receipt())

    def seal(self, at, versions):
        self.db.execute("INSERT OR REPLACE INTO receipt VALUES (?,?,?)", (SCOPE, encode(at), encode(versions)))

    def install(self, rows, b=None):
        for row in rows:
            item = stored(row)
            if b is not None and item[1] != b:
                raise ValueError("row in wrong bucket")
            self.db.execute("INSERT INTO items VALUES (?,?,?,?,?,?,?)", item)

    def apply_full(self, response, compressed, *, interrupt=False):
        p = (unpack if compressed else json.loads)(response)
        if p["scope"] != SCOPE or not p["messages"] or p["messages"][-1] != READY:
            raise ValueError("incomplete full snapshot")
        with self.db as db:
            db.execute("BEGIN IMMEDIATE")
            if p["at"] < self.receipt()["at"]:
                raise ValueError("regressing full snapshot")
            db.execute("DELETE FROM items")
            self.install(m["value"] for m in p["messages"][:-1])
            if interrupt:
                raise Interrupted
            self.seal(p["at"], None)

    def apply(self, response, *, interrupt=False):
        p = unpack(response)
        with self.db as db:
            db.execute("BEGIN IMMEDIATE")
            have = self.receipt()
            if p["base"] != have or p["at"] < have["at"]:
                raise ValueError("stale or unrelated refresh")
            reset = have["v"] is None or have["at"][0] != p["at"][0]
            old = {} if reset else have["v"]
            versions = p["v"]
            keys = [b for b, _ in p["pages"]]
            if (not set(old) <= set(versions)
                or any(type(v) is not int or type(n) is not int or n < 0
                       or not old.get(b, [0, 0])[0] <= v <= p["at"][1]
                       for b, (v, n) in versions.items())
                or len(set(keys)) != len(keys)
                or set(keys) != {b for b, v in versions.items() if old.get(b) != v}):
                raise ValueError("incomplete or inconsistent manifest")
            if reset:
                db.execute("DELETE FROM items")
            for b, rows in p["pages"]:
                if len(rows) != versions[b][1]:
                    raise ValueError("incomplete bucket")
                db.execute("DELETE FROM items WHERE b=?", (int(b),))
                self.install(rows, int(b))
                if interrupt:
                    raise Interrupted
            self.seal(p["at"], versions)

    def dump(self):
        return [json.loads(v) for (v,) in self.db.execute("SELECT data FROM items ORDER BY n")]

    def view(self):
        counts = self.db.execute("SELECT kind,state,count(*) FROM items GROUP BY 1,2 ORDER BY 1,2")
        matches = self.db.execute(
            "SELECT n FROM items WHERE kind='issue' AND title LIKE '%rollback%' ORDER BY updated DESC,n DESC LIMIT 20"
        )
        return list(counts), [n for (n,) in matches]


def fixture(n):
    parts = ("cursor", "renderer", "schema", "worker", "offline", "snapshot", "runner")
    return {i: {"number": i, "title": f"{'rollback' if i % 19 == 0 else parts[i % len(parts)]} summary {i:05d}",
                "kind": "pull" if i % 3 == 0 else "issue", "state": "closed" if i % 5 == 0 else "open",
                "updated": i * 3, "labels": [parts[(i * 17) % len(parts)], parts[i % 3]]}
            for i in range(1, n + 1)}


def patch_rows(initial, changes):
    after = initial.copy()
    for n, row in changes.items():
        if row is None:
            after.pop(n)
        else:
            after[n] = row
    return [after[n] for n in sorted(after)]


def assert_exact(device, rows):
    assert device.dump() == rows
    count = {}
    for row in rows:
        key = row["kind"], row["state"]
        count[key] = count.get(key, 0) + 1
    ids = sorted((r for r in rows if "rollback" in r["title"] and r["kind"] == "issue"),
                 key=lambda r: (-r["updated"], -r["number"]))
    assert device.view() == ([(*k, count[k]) for k in sorted(count)], [r["number"] for r in ids[:20]])


def must_raise(error, fn):
    try:
        fn()
    except error:
        return
    raise AssertionError("expected " + str(error))


def test():
    scratch = Path(tempfile.mkdtemp(prefix="port4163-", dir="."))
    h = Source(scratch / "source.sqlite")
    rows = fixture(129)
    h.commit(rows)
    c = Device(scratch / "device.sqlite")
    c.apply(h.refresh(c.request()))
    assert_exact(c, list(rows.values()))
    receipt = c.receipt()
    h.db.close()
    h = Source(scratch / "source.sqlite")
    h.commit({2: {**rows[2], "state": "closed", "title": "rollback fixed"}, 129: None})
    w = Source(scratch / "source.sqlite")
    changes = {2: {**rows[2], "state": "closed", "title": "rollback fixed"}, 129: None}
    later = {130: {**rows[2], "number": 130, "updated": 9000}}
    frame = h.refresh(c.request(), after_manifest=lambda: w.commit(later))
    assert ["2", []] in unpack(frame)["pages"]  # Empty bucket still replaces old rows.
    must_raise((EOFError, OSError), lambda: c.apply(frame[:-5]))
    p = unpack(frame)
    p["pages"].pop()
    must_raise(ValueError, lambda: c.apply(pack(p)))
    p = unpack(frame)
    p["pages"].append(p["pages"][0])
    must_raise(ValueError, lambda: c.apply(pack(p)))
    p = unpack(frame)
    p["pages"][0][1].pop()
    must_raise(ValueError, lambda: c.apply(pack(p)))
    p = unpack(frame)
    p["pages"][0][1][0] = rows[65]
    must_raise(ValueError, lambda: c.apply(pack(p)))
    must_raise(Interrupted, lambda: c.apply(frame, interrupt=True))
    full = h.full(True)
    must_raise(Interrupted, lambda: c.apply_full(full, True, interrupt=True))
    c.db.close()
    c = Device(scratch / "device.sqlite")
    assert c.receipt() == receipt
    assert_exact(c, list(rows.values()))
    c.apply(frame)
    assert_exact(c, patch_rows(rows, changes))  # The concurrent source commit was not mixed in.
    must_raise(ValueError, lambda: c.apply(frame))
    c.apply(h.refresh(c.request()))
    exact = patch_rows(rows, changes | later)
    assert_exact(c, exact)
    same = h.refresh(c.request())
    assert not unpack(same)["pages"]
    c.apply(same)
    h.reset_epoch()
    c.apply(h.refresh(c.request()))
    assert_exact(c, exact)
    must_raise(ValueError, lambda: c.apply(same))
    for compress in (False, True):
        c.apply_full(h.full(compress), compress)
        assert_exact(c, exact)
        c.apply(h.refresh(c.request()))  # No bucket receipts after full fallback: repopulate.
        assert_exact(c, exact)
    print("PASS cold, source/device reopen, truncated frame, missing/duplicate/short/wrong bucket,"
          " rollback both lanes, empty-bucket delete, concurrent snapshot, stale reply,"
          " zero-change, epoch reset, and full fallback; exact rows/counts/search")


def changed(row):
    return {**row, "state": "closed" if row["state"] == "open" else "open",
            "updated": row["updated"] + 262144, "title": "rollback " + row["title"]}


def compare(n, scenario, reps):
    h = Source()
    initial = fixture(n)
    h.commit(initial)
    original = Device()
    if scenario != "cold":
        original.apply(h.refresh(original.request()))
    if scenario == "cluster":
        # Versions of the tail buckets only; includes updates and hard deletes.
        edits = {i: changed(initial[i]) if i % 7 else None for i in range(n - 31, n + 1)}
    elif scenario == "scatter":
        edits = {i: changed(initial[i]) for i in range(1, n + 1, WIDTH)}
    else:
        edits = {}
    if edits:
        h.commit(edits)
    req = original.request()
    expected = patch_rows(initial, edits)
    results = []
    for lane in ("full-json", "full-gzip", "bucket-gzip"):
        enc, apply, totals, sizes = [], [], [], []
        for _ in range(reps):
            c = Device()
            original.db.backup(c.db)
            start = perf_counter()
            reply = h.refresh(req) if lane == "bucket-gzip" else h.full(lane == "full-gzip")
            mid = perf_counter()
            if lane == "bucket-gzip":
                c.apply(reply)
            else:
                c.apply_full(reply, lane == "full-gzip")
            end = perf_counter()
            assert_exact(c, expected)
            sizes.append(len(reply) + len(req if lane == "bucket-gzip" else BASE_REQUEST))
            enc.append((mid - start) * 1000)
            apply.append((end - mid) * 1000)
            totals.append((end - start) * 1000)
            c.db.close()
        assert len(set(sizes)) == 1
        results.append((lane, sizes[0], median(enc), median(apply), median(totals)))
    pages = unpack(h.refresh(req))["pages"]
    log_bytes = len(pack([change(i, row) for i, row in edits.items()] + [READY])) if scenario != "cold" else None
    print(f"{n:>5} {scenario:<7} edits={len(edits):>3} pages={len(pages):>3}"
          f" row_tx={sum(len(r) for _,r in pages):>5} healthy_log_body_only={log_bytes}")
    for name, size, server, client, total in results:
        print(f"  {name:11} {size:8} bytes   {server:7.2f} / {client:7.2f} / {total:7.2f} ms")
    if reps == 1:
        c = Device()
        original.db.backup(c.db)
        c.apply(h.refresh(req))
        print("  offline counts", c.view()[0], "first matching issue numbers", c.view()[1][:5])
    original.db.close()
    h.db.close()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("test", "demo", "bench"))
    mode = p.parse_args().mode
    if mode == "test":
        test()
    else:
        print("Python", sys.version.split()[0], "SQLite", sqlite3.sqlite_version,
              "| bytes=request+reply body, ms=source encode / client install / total")
        cases = [(3845, "cluster")] if mode == "demo" else [
            (3845, "cold"), (3845, "unchanged"), (3845, "cluster"),
            (3845, "scatter"), (32000, "cluster"), (32000, "scatter"),
        ]
        for n, case in cases:
            compare(n, case, 1 if mode == "demo" else 5)


if __name__ == "__main__":
    main()
