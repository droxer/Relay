import unittest

from check_performance import QUERY_LIMITS, failures


def report():
    return {
        "datasets": [
            {
                "scale": 1,
                "phases": [
                    {
                        "requests": 160,
                        "statusCounts": {"200": 160},
                        "concurrency": concurrency,
                        "operations": {
                            name: {
                                "latencyMs": {"samples": 20, "p95": 100},
                                "queries": 20 * limit,
                            }
                            for name, limit in QUERY_LIMITS.items()
                        },
                    }
                    for concurrency in (1, 8, 16, 16)
                ],
            }
        ]
    }


class PerformanceTests(unittest.TestCase):
    def test_baseline(self):
        self.assertEqual(failures(report()), [])

    def test_rejects_slow_expensive_or_missing_work(self):
        for fault in ("latency", "queries", "missing", "status", "samples"):
            with self.subTest(fault=fault):
                data = report()
                phase = data["datasets"][0]["phases"][0]
                route = phase["operations"]["tasks"]
                if fault == "latency":
                    route["latencyMs"]["p95"] = 201
                elif fault == "queries":
                    route["queries"] += 1
                elif fault == "missing":
                    del phase["operations"]["tasks"]
                elif fault == "samples":
                    route["latencyMs"]["samples"] = 0
                else:
                    phase["statusCounts"] = {"500": 160}
                self.assertTrue(failures(data))
