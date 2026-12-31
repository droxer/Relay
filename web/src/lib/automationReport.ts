// Match the Automation reporting brief and the item shapes accepted by
// backend/relay/automations/reporting.py. Keep report values as plain text.
function reportItems(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (typeof item === "string") return item.trim();
    if (!item || typeof item !== "object") return "";
    return [item.title, item.reference, item.impact]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" · ");
  }).filter(Boolean);
}

export function parseAutomationReport(text: string, live: boolean) {
  const trimmed = text.trim();
  const fenced = /^```json\s/i.test(trimmed);
  const body = fenced ? trimmed.slice(7).replace(/```$/, "").trim() : trimmed;
  if (!body.startsWith("{")) return null;
  if (!body.endsWith("}")) {
    return live && /^\{\s*"(notify|summary|severity)"/.test(body) ? "pending" : null;
  }
  try {
    const value = JSON.parse(body);
    if (typeof value.notify !== "boolean" || typeof value.summary !== "string" || !value.summary.trim()) return null;
    return {
      summary: value.summary.trim(),
      findings: reportItems(value.findings),
      recommendations: reportItems(value.recommendations),
    };
  } catch {
    return null;
  }
}
