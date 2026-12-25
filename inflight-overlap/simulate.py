"""Replay observed jobs under no reuse, a finished-result cache, and in-flight joining.

usage: simulate.py DIR RESULTS.json PAIRS.json
"""
import collections, datetime, hashlib, heapq, json, pathlib, re, sys

EXCLUDE = re.compile(r"deploy|release|publish|pages|review[-_ ]?app|smoke|upload|notify|rollback", re.I)
UNSHAREABLE = re.compile(r"danger|rabbit|commit|squash|changelog", re.I)
DOCS = re.compile(r"^(docs?|licen[cs]e.*|.*\.mdx?)$", re.I)
INF = float("inf")

# start and duration in seconds; status is success, failed or canceled.
Job = collections.namedtuple("Job", "id key start duration status ref pipeline name")


def replay(jobs, cache=True, join=True, share_failures=False):
    """Return (executed seconds, joined pairs as (runner, waiter), cache hits)."""
    by_key = collections.defaultdict(list)
    for job in jobs:
        by_key[job.key].append(job)
    seconds, pairs, hits = 0.0, [], 0
    for key, group in by_key.items():
        if key is None or not cache:
            seconds += sum(job.duration for job in group)
            continue
        used, joined, hit = replay_key(group, join, share_failures)
        seconds, hits = seconds + used, hits + hit
        pairs += joined
    return seconds, pairs, hits


def replay_key(group, join, share_failures):
    leaves = {job.id: job.start + job.duration if job.status == "canceled" else INF for job in group}
    queue = [(job.start, job.id, job) for job in group]
    heapq.heapify(queue)
    ready, seconds, pairs, hits = INF, 0.0, [], 0
    while queue:
        now, _, owner = heapq.heappop(queue)
        if now >= ready:
            hits += 1
            continue
        if now >= leaves[owner.id]:
            continue
        # A cancelled job that had to restart runs only until its demand ends.
        spent = min(owner.duration, leaves[owner.id] - now)
        end, status, waiters, adopted = now + spent, owner.status, [], None
        while join and queue and queue[0][0] < end:
            arrived, _, waiter = heapq.heappop(queue)
            if arrived >= leaves[waiter.id]:
                continue
            waiters.append(waiter)
            pairs.append((owner, waiter))
            if status == "canceled":
                if waiter.status == "canceled":
                    end = max(end, leaves[waiter.id])
                else:
                    end, status = now + max(spent, waiter.duration), waiter.status
                    adopted = waiter  # The run now yields this waiter's own observed result.
                    # The run cannot finish before the demand that is keeping it alive arrived.
                    end = max(end, arrived)
        seconds += end - now
        if status == "success" or (status == "failed" and share_failures):
            ready = min(ready, end)
        else:
            for waiter in waiters:
                if waiter is not adopted and leaves[waiter.id] > end:
                    heapq.heappush(queue, (end, waiter.id, waiter))
    return seconds, pairs, hits


def overlap_ceiling(jobs):
    """Seconds of jobs, left after the cache, that began while a same-named job ran.

    A waiter saves its whole duration, so this approximates the most that any
    key could save by joining while the cache stays as it is.
    """
    ready = collections.defaultdict(lambda: INF)
    for job in jobs:
        if job.key is not None and job.status == "success":
            ready[job.key] = min(ready[job.key], job.start + job.duration)
    left = collections.defaultdict(list)
    for job in jobs:
        if job.key is not None and job.start < ready[job.key]:
            left[job.key[:2]].append((job.start, job.start + job.duration))
    saved = 0.0
    for spans in left.values():
        reached = -INF
        for start, end in sorted(spans):
            saved += end - start if start < reached else 0.0
            reached = max(reached, end)
    return saved


def instant(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def digest(entries):
    return hashlib.sha256(json.dumps(entries).encode()).hexdigest()


def load(base):
    """Return the jobs of one project, with the key left as (stage, name, tree, sha)."""
    read = lambda kind: json.loads(pathlib.Path(f"{base}.{kind}.json").read_text())
    pipes, jobs, trees = read("pipelines"), read("jobs"), read("trees")
    keys = {sha: (digest(t), digest([e for e in t if not DOCS.match(e[2])])) for sha, t in trees.items() if t}
    out, counts = [], collections.Counter(pipelines=len(pipes))
    counts["cancelled_pipelines"] = sum(p["status"] == "canceled" for p in pipes)
    for pipe in pipes:
        for raw in jobs[str(pipe["iid"])]["jobs"]:
            stage, name = (raw["stage"] or {}).get("name", ""), raw["name"]
            if raw["kind"] != "BUILD" or not raw["startedAt"]:
                continue
            if EXCLUDE.search(name) or EXCLUDE.search(stage):
                counts["excluded_jobs"] += 1
                continue
            status = raw["status"].lower()
            if status not in ("success", "failed", "canceled") or not raw["finishedAt"]:
                counts["unfinished_jobs"] += 1
                continue
            start = instant(raw["startedAt"])
            duration = max(0.0, instant(raw["finishedAt"]) - start)
            tree = keys.get(pipe["sha"])
            key = None if tree is None or UNSHAREABLE.search(name) else (stage, name, *tree, pipe["sha"])
            counts["jobs"] += 1
            counts["cancelled_jobs"] += status == "canceled"
            counts["failed_jobs"] += status == "failed"
            counts["unshareable_jobs"] += key is None
            out.append(Job(int(raw["id"].rsplit("/", 1)[1]), key, start, duration, status,
                           pipe["ref"], pipe["id"], name))
    return out, dict(counts)


VARIANTS = {
    "tree": (lambda k: k[:3], False),
    "sha": (lambda k: (*k[:2], k[4]), False),
    "nodocs": (lambda k: (*k[:2], k[3]), False),
    "share_failures": (lambda k: k[:3], True),
    "name_only": (lambda k: k[:2], False),
}


def report(jobs, counts):
    result, joined = {"counts": counts}, []
    total = replay(jobs, cache=False)[0]
    for variant, (project_key, share) in VARIANTS.items():
        keyed = [job._replace(key=job.key and project_key(job.key)) for job in jobs]
        cached, _, hits = replay(keyed, join=False, share_failures=share)
        shared, pairs, _ = replay(keyed, share_failures=share)
        result[variant] = {
            "none_hours": round(total / 3600, 3), "cache_hours": round(cached / 3600, 3),
            "join_hours": round(shared / 3600, 3), "cache_hits": hits, "joined_pairs": len(pairs),
            "joined_pairs_other_ref": sum(a.ref != b.ref for a, b in pairs),
            "saving_beyond_cache": round((cached - shared) / cached, 5) if cached else 0.0,
        }
        if variant == "tree":
            joined = pairs
            result["same_name_overlap_ceiling"] = round(overlap_ceiling(keyed) / cached, 5) if cached else 0.0
    return result, joined


def main(directory, out, pairs_out):
    projects, pairs = {}, []
    for path in sorted(pathlib.Path(directory).glob("*.pipelines.json")):
        base = str(path).removesuffix(".pipelines.json")
        name = pathlib.Path(base).name.replace("__", "/")
        projects[name], joined = report(*load(base))
        pairs += [{"project": name, "job": a.name, "runner": a.id, "waiter": b.id,
                   "status": [a.status, b.status], "refs": [a.ref, b.ref]} for a, b in joined]
    passing = [n for n, r in projects.items() if r["tree"]["saving_beyond_cache"] >= 0.10]
    pathlib.Path(out).write_text(json.dumps(
        {"projects": projects, "passing_projects": passing,
         "joined_pairs": len(pairs)}, indent=1) + "\n")
    pathlib.Path(pairs_out).write_text(json.dumps(pairs))
    for name, r in projects.items():
        print(name, json.dumps(r["counts"]))
        for variant in VARIANTS:
            print(f"  {variant:15}", json.dumps(r[variant]))
        print("  same-name overlap ceiling", r["same_name_overlap_ceiling"])
    print("projects at or above 10%:", len(passing), "of", len(projects), "| joined pairs:", len(pairs))


if __name__ == "__main__":
    main(*sys.argv[1:])
