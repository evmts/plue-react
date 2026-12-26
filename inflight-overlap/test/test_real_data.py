import pathlib, sys, unittest

ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT))
from simulate import Job, load, overlap_ceiling, report
from verify_matches import strict, verdict

HELPER = "Using docker image sha256:" + "a" * 64 + " for x/gitlab-runner-helper:1 with digest"
IMAGE = "Using docker image sha256:" + "b" * 64 + " for node:24 with digest"
NAME = "Using Docker executor with image node:24 ..."
DONE = ["success", "success"]


def log(*lines, truncated=False):
    return {"lines": list(lines), "truncated": truncated}


class RealFixture(unittest.TestCase):
    """One commit that ran both a branch and a merge request pipeline."""

    def test_same_commit_pipelines_are_joined_across_refs(self):
        jobs, counts = load(ROOT / "fixtures" / "comentario__comentario")
        self.assertEqual((counts["pipelines"], counts["jobs"]), (2, len(jobs)))
        result, pairs = report(jobs, counts)
        self.assertGreater(len(pairs), 0)
        self.assertTrue(all(a.key == b.key and a.ref != b.ref for a, b in pairs))
        tree = result["tree"]
        self.assertLess(tree["join_hours"], tree["cache_hours"])
        self.assertLessEqual(tree["cache_hours"], tree["none_hours"])
        self.assertGreaterEqual(result["same_name_overlap_ceiling"], tree["saving_beyond_cache"])


class Ceiling(unittest.TestCase):
    def test_counts_whole_waiters_left_after_the_cache(self):
        def job(id, key, start, status="success"):
            return Job(id, key, start, 10, status, "r", 1, "t")
        jobs = [job(1, ("s", "t", "a"), 0), job(2, ("s", "t", "b"), 4), job(3, ("s", "t", "a"), 12), job(4, None, 5)]
        self.assertEqual(overlap_ceiling(jobs), 10)  # Job 2 waits; job 3 is a cache hit.


class Matches(unittest.TestCase):
    def test_equal_logs_are_correct(self):
        both = log(NAME, IMAGE, "$ npm test"), log(NAME, IMAGE, "$ npm test")
        self.assertEqual((strict(DONE, *both), verdict(DONE, *both)), ([], "correct"))

    def test_runner_setup_fails_the_strict_test_but_is_not_a_contradiction(self):
        both = (log(NAME, HELPER, IMAGE, '$ git remote set-url origin "${CI_REPOSITORY_URL}" || echo', "$ npm test"),
                log(NAME, IMAGE, "$ npm test"))
        self.assertEqual(strict(DONE, *both), ["image", "commands"])
        self.assertEqual(verdict(DONE, *both), "correct")

    def test_missing_evidence_is_never_correct(self):
        whole = log(NAME, IMAGE, "$ npm test")
        for other in (None, log("$ npm test", truncated=True), log(NAME, "$ npm test")):
            self.assertTrue(strict(DONE, whole, other))
            self.assertTrue(verdict(DONE, whole, other).startswith("unknown"))

    def test_contradictions_are_wrong(self):
        whole = log(NAME, IMAGE, "$ npm test")
        self.assertEqual(verdict(["success", "failed"], whole, whole), "wrong: result")
        self.assertEqual(verdict(DONE, whole, log(NAME, IMAGE, "$ npm run lint")), "wrong: commands")
        self.assertEqual(verdict(DONE, whole, log(NAME, IMAGE.replace("b" * 64, "c" * 64), "$ npm test")), "wrong: image digest")
        self.assertEqual(verdict(DONE, whole, log(NAME.replace("24", "26"), IMAGE, "$ npm test")), "wrong: image name")

    def test_cancelled_job_needs_only_a_matching_prefix(self):
        long, short = log(NAME, IMAGE, "$ npm ci", "$ npm test"), log(NAME, IMAGE, "$ npm ci")
        self.assertEqual(verdict(["canceled", "success"], short, long), "correct")
        self.assertEqual(verdict(DONE, short, long), "wrong: commands")


if __name__ == "__main__":
    unittest.main()
