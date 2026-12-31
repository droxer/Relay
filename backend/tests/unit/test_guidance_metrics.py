from benchmarks.guidance import summarize


def test_followup_metrics_distinguish_human_labels_from_agent_claims():
    activity = [
        {"guidanceId": "one", "guidanceState": "resolved"},
        {"reviewId": "initial", "reviewVerdict": "scope_drift", "reviewTokens": 100},
        {"reviewId": "a", "guidanceId": "one", "reviewVerdict": "persisting", "reviewTokens": 20},
        {"reviewId": "b", "guidanceId": "two", "reviewVerdict": "corrected", "reviewTokens": 9},
        {"reviewId": "c", "guidanceId": "three", "reviewVerdict": "uncertain"},
        {"reviewId": "d", "guidanceId": "three", "reviewVerdict": "persisting", "reviewTokens": 4},
    ]
    assert summarize(activity, {})["falsePositiveRate"] is None
    assert summarize([], {})["correctionRate"] is None
    assert summarize(activity * 2, {"a": "corrected", "b": "corrected", "d": "persisting"}) == {
        "followups": 4, "uncertain": 1, "corrected": 1, "correctionRate": 1 / 3,
        "humanLabeled": 3, "disagreementRate": 1 / 3, "humanCorrected": 2, "falsePositiveRate": 0.5,
        "reportedTokens": 33, "missingUsage": 1,
    }
