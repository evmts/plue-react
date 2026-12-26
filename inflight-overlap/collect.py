"""Fetch public pipeline metadata, anonymously, into DIR. Safe to re-run: it resumes.

usage: collect.py DIR PROJECT [PROJECT...]
"""
import json, pathlib, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

HOST = "https://gitlab.com/api"
START, END = "2026-12-07T00:00:00Z", "2026-12-21T00:00:00Z"
SOURCES = ("push", "merge_request_event")
WORKERS = 3


def fetch(path, body=None):
    headers = {"User-Agent": "overlap-pilot", "Content-Type": "application/json"}
    for attempt in range(8):
        try:
            request = urllib.request.Request(HOST + path, body, headers)
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response), response.headers
        except urllib.error.HTTPError as error:
            if error.code != 429 and error.code < 500:
                raise
            time.sleep(min(30, int(error.headers.get("retry-after") or 2 ** attempt)))
        except (urllib.error.URLError, TimeoutError):
            time.sleep(2 ** attempt)
    raise RuntimeError(f"gave up on {path}")


def graphql(query):
    data, _ = fetch("/graphql", json.dumps({"query": query}).encode())
    if data.get("errors"):
        raise RuntimeError(data["errors"])
    return data["data"]["project"]


def pipelines(project):
    found = {}
    for source in SOURCES:
        page = "1"
        while page:
            query = urllib.parse.urlencode(dict(per_page=100, page=page, source=source,
                                                created_after=START, created_before=END))
            rows, headers = fetch(f"/v4/projects/{urllib.parse.quote(project, safe='')}/pipelines?{query}")
            found.update({row["iid"]: row for row in rows})
            page = headers.get("x-next-page")
    return [found[iid] for iid in sorted(found)]


JOBS = """pipeline(iid:"%s"){downstream{nodes{id source}} jobs(first:100%s){
pageInfo{hasNextPage endCursor} nodes{id name stage{name} status startedAt finishedAt duration retried manualJob kind}}}"""
TREE = """tree(ref:"%s"){trees(first:100){pageInfo{hasNextPage} nodes{path sha}}
blobs(first:100){pageInfo{hasNextPage} nodes{path sha mode}} submodules{nodes{path sha}}}"""


def jobs_of(project, iids):
    fields = " ".join(f"p{i}:" + JOBS % (i, "") for i in iids)
    data, out = graphql(f"{{project(fullPath:{json.dumps(project)}){{{fields}}}}}"), {}
    for iid in iids:
        pipe = data[f"p{iid}"]
        nodes, info = pipe["jobs"]["nodes"], pipe["jobs"]["pageInfo"]
        while info["hasNextPage"]:
            more = JOBS % (iid, f',after:"{info["endCursor"]}"')
            page = graphql(f"{{project(fullPath:{json.dumps(project)}){{p:{more}}}}}")["p"]["jobs"]
            nodes, info = nodes + page["nodes"], page["pageInfo"]
        out[str(iid)] = {"jobs": nodes, "downstream": pipe["downstream"]["nodes"]}
    return out


def trees_of(project, shas):
    fields = " ".join(f"t{i}:" + TREE % sha for i, sha in enumerate(shas))
    data = graphql(f"{{project(fullPath:{json.dumps(project)}){{repository{{{fields}}}}}}}")["repository"]
    out = {}
    for i, sha in enumerate(shas):
        tree = data[f"t{i}"]
        if not tree or not tree["blobs"]["nodes"]:
            out[sha] = None  # commit no longer available: never matched
            continue
        if tree["trees"]["pageInfo"]["hasNextPage"] or tree["blobs"]["pageInfo"]["hasNextPage"]:
            raise RuntimeError(f"root of {sha} has more than 100 entries")
        out[sha] = sorted([["tree", "", n["path"], n["sha"]] for n in tree["trees"]["nodes"]]
                          + [["blob", n["mode"], n["path"], n["sha"]] for n in tree["blobs"]["nodes"]]
                          + [["commit", "", n["path"], n["sha"]] for n in tree["submodules"]["nodes"]])
    return out


def fill(path, wanted, size, load):
    have = json.loads(path.read_text()) if path.exists() else {}
    todo = [w for w in wanted if str(w) not in have]
    batches = [todo[i:i + size] for i in range(0, len(todo), size)]
    with ThreadPoolExecutor(WORKERS) as pool:
        for n, result in enumerate(pool.map(load, batches), 1):
            have.update(result)
            if n % 20 == 0:
                path.write_text(json.dumps(have))
    path.write_text(json.dumps(have, sort_keys=True))
    return have


def main(directory, projects):
    for project in projects:
        base = pathlib.Path(directory) / project.replace("/", "__")
        listing = pathlib.Path(f"{base}.pipelines.json")
        if not listing.exists():
            listing.write_text(json.dumps(pipelines(project)))
        pipes = json.loads(listing.read_text())
        jobs = fill(pathlib.Path(f"{base}.jobs.json"), [p["iid"] for p in pipes], 6,
                    lambda batch: jobs_of(project, batch))
        ran = sorted({p["sha"] for p in pipes if any(j["startedAt"] for j in jobs[str(p["iid"])]["jobs"])})
        trees = fill(pathlib.Path(f"{base}.trees.json"), ran, 8, lambda batch: trees_of(project, batch))
        print(project, len(pipes), "pipelines,", sum(len(j["jobs"]) for j in jobs.values()), "jobs,",
              len(ran), "commits,", sum(t is None for t in trees.values()), "without a tree")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
