"""Refresh the picker's copy of the 1,248-risk catalogue after the database is updated (Asad, 7 Dec: same table, same
columns, new data). Free: no AI calls.

  python3 picker_v9/refresh_catalogue.py NEW.json|NEW.csv            # check only: what changed, what would break
  python3 picker_v9/refresh_catalogue.py NEW.json|NEW.csv --apply    # also write catalogue.json + catalogue_titles.txt
                                                                     # (old copies kept as *_before_refresh_<time>)
NEW is an export of the risk_mappings table (deploy/refresh_catalogue.sh pulls one from staging).
"""
import csv, json, re, sys, time, collections
from pathlib import Path

HERE = Path(__file__).resolve().parent
COLS = ["risk_mapping_id", "risk_id", "risk_title", "domains", "description", "technical_description", "executive_summary",
        "attack_vector", "observable_indicators", "data_to_identify_risk", "evidence_sources", "intent", "timing",
        "risk_type_detected", "primary_risk", "secondary_risks"]

def load(path):
    p = Path(path)
    rows = list(csv.DictReader(p.open(encoding="utf-8"))) if p.suffix.lower() == ".csv" else json.loads(p.read_text())
    return [{c: ("" if r.get(c) is None else str(r.get(c))) for c in COLS} for r in rows]

def main():
    if len(sys.argv) < 2: print(__doc__); sys.exit(1)
    new, apply = load(sys.argv[1]), "--apply" in sys.argv
    old = {r["risk_id"]: {c: ("" if r.get(c) is None else str(r.get(c))) for c in COLS} for r in json.loads((HERE / "catalogue.json").read_text())}
    tax = json.loads((HERE.parent / "taxonomy" / "taxonomy_v2.json").read_text())
    names = {d["name"] for d in tax["domains"]}
    problems, notes = [], []

    ids = [r["risk_id"] for r in new]
    dup = [i for i, n in collections.Counter(ids).items() if n > 1]
    if dup: problems.append(f"duplicate risk_id: {dup[:10]}")
    bad_id = [i for i in ids if not re.fullmatch(r"RISK-\d+", i)]
    if bad_id: problems.append(f"risk_id not in RISK-n form: {bad_id[:10]}")
    bad_dom = collections.Counter(r["domains"] for r in new if r["domains"] not in names)
    if bad_dom: problems.append(f"domain not one of the 7 exact names (risk can never be reached): {dict(bad_dom)}")
    no_title = [r["risk_id"] for r in new if not r["risk_title"].strip()]
    if no_title: problems.append(f"no title: {no_title[:10]}")

    N = {r["risk_id"]: r for r in new}
    added, removed = sorted(set(N) - set(old)), sorted(set(old) - set(N))
    retitled = [i for i in N if i in old and N[i]["risk_title"].strip() != old[i]["risk_title"].strip()]
    moved = [i for i in N if i in old and N[i]["domains"] != old[i]["domains"]]
    redefined = [i for i in N if i in old and N[i]["description"].strip() != old[i]["description"].strip()]
    notes.append(f"{len(new)} risks (was {len(old)}): {len(added)} added, {len(removed)} removed, {len(retitled)} retitled, "
                 f"{len(moved)} moved domain, {len(redefined)} definition changed")
    notes.append("per domain: " + ", ".join(f"{d} {n}" for d, n in sorted(collections.Counter(r['domains'] for r in new).items())))

    # Every place outside the catalogue that names a risk id: these must still point at the same risk.
    src = (HERE / "run_picker_v7.py").read_text()
    refs = collections.defaultdict(set)
    for i in re.findall(r"RISK-\d+", src[src.index("BOUNDARY_FAMILIES = ["):src.index("AIQ_VOCAB")]): refs[i].add("grader boundary rules")
    for a, b in json.loads((HERE / "canonical_map.json").read_text()).items(): refs[a].add("duplicate map"); refs[b].add("duplicate map")
    for p in json.loads((HERE / "precedent_bank_v7.json").read_text()):
        for k in ("pick", "also_accepted"):
            for i in re.findall(r"RISK-\d+", str(p.get(k, ""))): refs[i].add("past reviewer decisions")
    for i in json.loads((HERE / "group_notes.json").read_text()).get("risk_group", {}): refs[i].add("close-risk group notes")
    gone = {i: s for i, s in refs.items() if i not in N}
    changed = {i: s for i, s in refs.items() if i in N and i in old and (i in retitled or i in moved)}
    if gone: problems.append(f"{len(gone)} risk ids used by rules/precedents no longer exist: " + "; ".join(f"{i} ({', '.join(sorted(s))})" for i, s in sorted(gone.items())[:15]))
    if changed: notes.append(f"{len(changed)} risk ids used by rules/precedents were retitled or moved; check they still mean the same risk: "
                             + "; ".join(f"{i} ({', '.join(sorted(s))})" for i, s in sorted(changed.items())[:15]))
    if any(r["primary_risk"] or r["secondary_risks"] for r in new):
        notes.append("the export still has Technical/Operational/Business values; the picker ignores them, and "
                     "deploy/remove_catalogue_category.sh clears them in the database")

    print("\n".join(["== CATALOGUE REFRESH CHECK"] + notes + (["== PROBLEMS"] + problems if problems else ["== no problems"])))
    if apply:
        if problems: print("NOT APPLIED: fix the problems first."); sys.exit(2)
        stamp = time.strftime("%Y%m%d_%H%M")
        for f in ("catalogue.json", "catalogue_titles.txt"):
            (HERE / f"{Path(f).stem}_before_refresh_{stamp}{Path(f).suffix}").write_bytes((HERE / f).read_bytes())
        new.sort(key=lambda r: int(r["risk_id"].split("-")[1]))
        (HERE / "catalogue.json").write_text(json.dumps(new, ensure_ascii=False))
        (HERE / "catalogue_titles.txt").write_text("\n".join(f"{r['risk_id']} | {r['risk_title'].strip()}" for r in new) + "\n")
        print(f"APPLIED. Old copies kept with _before_refresh_{stamp}. Deploy to load it on staging.")

if __name__ == "__main__":
    main()
