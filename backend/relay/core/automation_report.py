"""Optional automation result contract for the executing Agent."""
from typing import Any


def reporting_brief(routine: dict[str, Any]) -> str:
    description = ""
    reporting = routine.get("routineReporting") or {}
    if reporting.get("enabled") and reporting.get("mode") != "exceptions":
        description += (
            "\n\nAutomation reporting: use the final work result note for a compact JSON object "
            'with boolean "notify", "summary", "severity" (info/high/critical), optional "findings", '
            '"recommendations", and for persistent conditions a stable "incidentKey" and '
            '"incidentState" (open/recovered). Never include secrets, raw logs or private files. '
            "Reporting preferences: " + reporting.get("instructions", "")
        )
    return description
