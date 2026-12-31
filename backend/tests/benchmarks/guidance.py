"""Summarize exported Task activities locally, with optional independent human labels."""
import json
import sys
from typing import Any


def summarize(activity: list[dict[str, Any]], labels: dict[str, str]) -> dict[str, Any]:
    # Task exports may overlap. Count a review once, including inconclusive attempts.
    reviews = {item["reviewId"]: item for item in activity if item.get("guidanceId") and item.get("reviewId")}
    decisions = {key: item["reviewVerdict"] for key, item in reviews.items()
                 if item["reviewVerdict"] in ("corrected", "persisting")}
    tokens = [item["reviewTokens"] for item in reviews.values() if "reviewTokens" in item]
    corrected = sum(value == "corrected" for value in decisions.values())
    labeled = [key for key in decisions if labels.get(key) in ("corrected", "persisting")]
    negatives = [key for key in labeled if labels[key] == "corrected"]
    false_alarms = sum(decisions[key] == "persisting" for key in negatives)
    return {
        "followups": len(reviews),
        "uncertain": len(reviews) - len(decisions),
        "corrected": corrected,
        "correctionRate": corrected / len(decisions) if decisions else None,
        "humanLabeled": len(labeled),
        "disagreementRate": sum(decisions[k] != labels[k] for k in labeled) / len(labeled) if labeled else None,
        "humanCorrected": len(negatives),
        "falsePositiveRate": false_alarms / len(negatives) if negatives else None,
        "reportedTokens": sum(tokens) if tokens else None,
        "missingUsage": len(reviews) - len(tokens),
    }


if __name__ == "__main__":
    data = json.load(sys.stdin)
    print(json.dumps(summarize(data["activity"], data.get("labels", {})), indent=2))
