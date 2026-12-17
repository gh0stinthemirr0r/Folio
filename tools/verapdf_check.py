"""Checks PDFs against PDF/A and PDF/UA with veraPDF, the reference validator, and summarizes by rule.

Usage: verapdf_check.py <java> <greenfield-apps.jar> <flavour> <dir-or-file>... [--json out.json]

The flavour is one of veraPDF's: 1a 1b 2a 2b 2u 3a 3b 3u 4 ua1 ua2, or "auto" to take it from each file.
Exits 1 if any file fails.
"""
import json
import os
import subprocess
import sys
import xml.etree.ElementTree as ET


def main() -> int:
    args = sys.argv[1:]
    out = None
    if "--json" in args:
        i = args.index("--json")
        out = args[i + 1]
        del args[i : i + 2]
    java, jar, flavour, *targets = args
    files = []
    for t in targets:
        if os.path.isdir(t):
            for dp, _, fs in os.walk(t):
                files += [os.path.join(dp, f) for f in fs if f.lower().endswith(".pdf")]
        else:
            files.append(t)
    files.sort()
    rules = {}
    results = {}
    # Batches keep the command line within what Windows allows.
    queue = [files[start : start + 40] for start in range(0, len(files), 40)]
    while queue:
        batch = queue.pop(0)
        cmd = [java, "-Xmx2g", "-cp", jar, "org.verapdf.apps.GreenfieldCliWrapper", "--format", "mrr", "--maxfailuresdisplayed", "1"]
        cmd += ["--flavour", "0"] if flavour == "auto" else ["--flavour", flavour]
        proc = subprocess.run(cmd + batch, capture_output=True, timeout=1800)
        text = proc.stdout.decode("utf8", "replace")
        at = text.find("<?xml")
        if at < 0:
            print("veraPDF gave no report:", proc.stderr.decode("utf8", "replace")[:800])
            return 2
        try:
            root = ET.fromstring(text[at:])
        except ET.ParseError:
            # veraPDF can itself die on a file, which takes the batch with it.
            if len(batch) == 1:
                results[batch[0]] = {"compliant": False, "error": "veraPDF stopped while reading this file"}
                continue
            middle = len(batch) // 2
            queue[:0] = [batch[:middle], batch[middle:]]
            continue
        for job in root.iter("job"):
            name = job.find("item/name").text
            report = job.find("validationReport")
            if report is None:
                results[name] = {"compliant": False, "error": (job.findtext("taskException/exceptionMessage") or "could not be read")[:300]}
                continue
            bad = []
            for rule in report.iter("rule"):
                if rule.get("status") != "failed":
                    continue
                key = f'{rule.get("specification", "")} {rule.get("clause")}-{rule.get("testNumber")}'
                description = (rule.findtext("description") or "").strip()
                bad.append({"rule": key, "checks": int(rule.get("failedChecks", 1)), "description": description})
                entry = rules.setdefault(key, {"files": 0, "description": description, "example": os.path.basename(name)})
                entry["files"] += 1
            results[name] = {"compliant": report.get("isCompliant") == "true", "profile": report.get("profileName", ""), "failed": bad}
    passed = sum(1 for r in results.values() if r["compliant"])
    for name, r in sorted(results.items()):
        if r.get("error"):
            print(f"UNREADABLE {os.path.basename(name)}: {r['error']}")
    print(f"{passed} of {len(results)} compliant, flavour {flavour}")
    for key, r in sorted(rules.items(), key=lambda kv: -kv[1]["files"]):
        print(f'  {r["files"]:4d}  {key}  (for example {r["example"]})\n        {r["description"][:220]}')
    if out:
        with open(out, "w", encoding="utf8") as f:
            json.dump(results, f, indent=1)
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
