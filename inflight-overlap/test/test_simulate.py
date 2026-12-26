import pathlib, random, sys, unittest

sys.path.insert(0, str(pathlib.Path(__file__).parents[1]))
from simulate import Job, UNSHAREABLE, EXCLUDE, replay


def job(id, start, duration, status="success", key="k"):
    return Job(id, key, start, duration, status, "ref", 1, "test")


def costs(*jobs, **options):
    return (replay(jobs, cache=False)[0], replay(jobs, join=False, **options)[0], replay(jobs, **options)[0])


class Replay(unittest.TestCase):
    def test_finished_result_is_reused_from_the_instant_it_finishes(self):
        self.assertEqual(costs(job(1, 0, 10), job(2, 10, 10)), (20, 10, 10))

    def test_overlap_is_saved_only_by_joining(self):
        self.assertEqual(costs(job(1, 0, 10), job(2, 9, 10)), (20, 20, 10))

    def test_different_and_unknown_keys_never_match(self):
        self.assertEqual(costs(job(1, 0, 10), job(2, 1, 10, key="other")), (20, 20, 20))
        self.assertEqual(costs(job(1, 0, 10, key=None), job(2, 1, 10, key=None)), (20, 20, 20))

    def test_failed_run_is_rerun_by_its_waiter(self):
        self.assertEqual(costs(job(1, 0, 10, "failed"), job(2, 5, 10)), (20, 20, 20))
        self.assertEqual(costs(job(1, 0, 10, "failed"), job(2, 5, 10), share_failures=True), (20, 20, 10))

    def test_waiters_of_a_failed_run_join_each_other(self):
        self.assertEqual(costs(job(1, 0, 10, "failed"), job(2, 5, 10), job(3, 6, 10)), (30, 30, 20))

    def test_run_survives_owner_cancellation_while_someone_waits(self):
        self.assertEqual(costs(job(1, 0, 4, "canceled"), job(2, 2, 10)), (14, 14, 10))

    def test_waiter_whose_failure_the_run_adopts_does_not_rerun(self):
        self.assertEqual(costs(job(1, 0, 4, "canceled"), job(2, 2, 10, "failed")), (14, 14, 10))

    def test_run_does_not_survive_cancellation_without_a_waiter(self):
        self.assertEqual(costs(job(1, 0, 4, "canceled"), job(2, 4, 10)), (14, 14, 14))

    def test_run_stops_when_every_demand_is_cancelled(self):
        self.assertEqual(costs(job(1, 0, 4, "canceled"), job(2, 2, 5, "canceled")), (9, 9, 7))

    def test_cancelled_waiter_costs_nothing_and_does_not_stop_the_run(self):
        self.assertEqual(costs(job(1, 0, 10), job(2, 2, 3, "canceled")), (13, 13, 10))

    def test_cancelled_run_is_not_cached(self):
        self.assertEqual(costs(job(1, 0, 4, "canceled"), job(2, 20, 10)), (14, 14, 14))

    def test_joining_never_costs_more_than_the_work_observed(self):
        rng = random.Random(43)
        for _ in range(3000):
            jobs = [job(i, rng.randrange(40), rng.randrange(1, 20),
                        rng.choice(("success", "failed", "canceled")), rng.choice("ab")) for i in range(8)]
            none, cache, join = costs(*jobs)
            self.assertLessEqual(cache, none)
            self.assertLessEqual(join, none)

    def test_side_effects_and_history_checks_are_recognised(self):
        for name in ("deploy-staging", "publish_npm_dry_run", "pages"):
            self.assertTrue(EXCLUDE.search(name))
        for name in ("danger-review", "CodeRabbit", "lint_commit", "no-squash-with-tags", "Changelog"):
            self.assertTrue(UNSHAREABLE.search(name))
        for name in ("lint", "unit-tests", "Node: [22]", "test-e2e"):
            self.assertFalse(EXCLUDE.search(name) or UNSHAREABLE.search(name))


if __name__ == "__main__":
    unittest.main()
