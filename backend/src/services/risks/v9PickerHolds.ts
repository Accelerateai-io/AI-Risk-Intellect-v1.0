/** Our v9 picker's hold reasons (AIRI_PICKER=v9). A REVIEW or NONE decision always holds the record. */
export function v9PickerHolds(ext: Record<string, unknown>): string[] {
  const picker = ext.picker_v9 as
    | { decision?: unknown; picked_risk_id?: unknown; review_reasons?: unknown }
    | undefined;
  if (!picker) return [];
  const picked = String(picker.picked_risk_id ?? "");
  if (picked === "NONE") return ["The picker found no AI risk in this article."];
  if (!picked) {
    // no pick: the agents did not agree (domain or risk), or the picker failed; keep the real reason for the reviewer
    const why = Array.isArray(picker.review_reasons) ? picker.review_reasons.map(String) : [];
    return why.length ? why.map((r) => `Picker: ${r}`) : ["Picker: held for review."];
  }
  if (String(picker.decision ?? "") === "AUTO") {
    // Shadow mode (AIRI_SHADOW_MODE=1, staging): nothing publishes by itself; a person approves every record.
    const shadow = ["1", "true", "yes", "on"].includes((process.env.AIRI_SHADOW_MODE ?? "").trim().toLowerCase());
    return shadow ? ["Shadow mode: the picker would auto-publish this; a person approves it before it is published or sent to AI-Q."] : [];
  }
  const reasons = Array.isArray(picker.review_reasons) ? picker.review_reasons.map(String) : [];
  return reasons.length ? reasons.map((r) => `Picker: ${r}`) : ["Picker: held for review."];
}
