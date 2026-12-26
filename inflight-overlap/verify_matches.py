"""Check 50 seeded joined pairs against the public logs of both jobs.

usage: verify_matches.py PAIRS.json OUT.json
"""
import collections, json, pathlib, random, re, sys, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

SEED, SAMPLE, NEEDED = 43, 50, 49
# GitLab's own setup, which varies with the runner pool and not with the job.
RUNNER = re.compile(r'\$ (git remote set-url origin "\$\{CI_REPOSITORY_URL\}"|if \[ -n "\$GLCI_GIT_OBJECT_POOL_DIR" \])')
CONFIGURED = re.compile(r"Using \w+ executor with image (\S+)")
IMAGE = re.compile(r"Using docker image (sha256:[0-9a-f]{64}) for (\S+)")


def log(project, job):
    url = f"https://gitlab.com/{project}/-/jobs/{job}/trace.json"
    for attempt in range(8):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "overlap-pilot"})
            with urllib.request.urlopen(request, timeout=60) as response:
                data = json.load(response)
            if not data.get("complete") or not data.get("lines"):
                return None
            lines = ["".join(part["text"] for part in line["content"]) for line in data["lines"]]
            return {"lines": lines, "truncated": bool(data.get("truncated"))}
        except urllib.error.HTTPError as error:
            if error.code != 429 and error.code < 500:
                return None
            time.sleep(min(30, int(error.headers.get("retry-after") or 2 ** attempt)))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            time.sleep(2 ** attempt)
    return None


def facts(lines):
    images = {(m[2], m[1]) for line in lines if (m := IMAGE.search(line))}
    commands = [line.strip() for line in lines if line.startswith("$ ")]
    return images, commands


def same_commands(status, left, right):
    if "canceled" in status:
        shorter = min(len(left), len(right))
        return left[:shorter] == right[:shorter]
    return bool(left) and left == right


def strict(status, left, right):
    """The protocol's test: reasons the pair does not count as correct."""
    if not left or not right or left["truncated"] or right["truncated"]:
        return ["log incomplete"]
    (images_a, commands_a), (images_b, commands_b) = facts(left["lines"]), facts(right["lines"])
    reasons = [] if images_a == images_b else ["image"]
    if not same_commands(status, commands_a, commands_b):
        reasons.append("commands")
    if "canceled" not in status and status[0] != status[1]:
        reasons.append("result")
    return reasons


def verdict(status, left, right):
    """Tell a contradicted pair from one the public logs cannot settle."""
    if "canceled" not in status and status[0] != status[1]:
        return "wrong: result"
    if not left or not right or left["truncated"] or right["truncated"]:
        return "unknown: log incomplete"
    named, digests, commands = [], [], []
    for side in (left, right):
        images, ran = facts(side["lines"])
        named.append({m[1] for line in side["lines"] if (m := CONFIGURED.search(line))})
        digests.append({name: sha for name, sha in images if "gitlab-runner-helper" not in name})
        commands.append([c for c in ran if not RUNNER.match(c)])
    if named[0] != named[1]:
        return "wrong: image name"
    if any(digests[0][name] != digests[1][name] for name in digests[0].keys() & digests[1].keys()):
        return "wrong: image digest"
    if not same_commands(status, *commands):
        return "wrong: commands"
    if digests[0].keys() != digests[1].keys():
        return "unknown: image digest not logged"
    return "correct"


def check(pair):
    left, right = (log(pair["project"], pair[side]) for side in ("runner", "waiter"))
    return {**pair, "strict": strict(pair["status"], left, right), "verdict": verdict(pair["status"], left, right)}


def main(source, out):
    pairs = json.loads(pathlib.Path(source).read_text())
    sample = random.Random(SEED).sample(pairs, min(SAMPLE, len(pairs)))
    with ThreadPoolExecutor(4) as pool:
        checked = list(pool.map(check, sample))
    correct = sum(not c["strict"] for c in checked)
    finished = [p for p in pairs if "canceled" not in p["status"]]
    summary = {"seed": SEED, "population": len(pairs), "sampled": len(checked), "strict_correct": correct,
               "needed": NEEDED, "pass": len(checked) == SAMPLE and correct >= NEEDED,
               "verdicts": dict(sorted(collections.Counter(c["verdict"] for c in checked).items())),
               "finished_pairs": len(finished),
               "finished_pairs_with_different_results": sum(p["status"][0] != p["status"][1] for p in finished)}
    rows = ",\n".join("  " + json.dumps(c) for c in checked)
    pathlib.Path(out).write_text(json.dumps(summary, indent=1)[:-2] + ',\n "sample": [\n' + rows + "\n ]\n}\n")
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:])
