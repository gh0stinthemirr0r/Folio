"""Reads Content Credentials with the C2PA project's own reference library, c2pa-python.

Usage: c2pa_check.py <folder holding c2pa> <trust-anchors.pem or -> <file.pdf>...

Prints a JSON report for each file: the validation state, its status codes, and the manifest's main
facts. Exits 1 if any file fails. A signer outside the trust anchors does not count as failing here,
since that says nothing about the file: "untrusted" is reported on its own.
"""
import json
import sys


def main() -> int:
    sys.path.insert(0, sys.argv[1])
    import c2pa

    anchors = sys.argv[2]
    settings = {"version": 1, "verify": {"verify_trust": True}, "trust": {}}
    if anchors != "-":
        settings["trust"]["user_anchors"] = open(anchors, encoding="ascii").read()
    bad = 0
    context = c2pa.Context(c2pa.Settings.from_json(json.dumps(settings)))
    for path in sys.argv[3:]:
        with open(path, "rb") as f:
            reader = c2pa.Reader("application/pdf", f, context=context)
            data = json.loads(reader.json())
        active = data.get("manifests", {}).get(data.get("active_manifest", ""), {})
        results = data.get("validation_results", {}).get("activeManifest", {})
        failures = [x.get("code") for x in results.get("failure", [])]
        real = [x for x in failures if x != "signingCredential.untrusted"]
        print(json.dumps({
            "file": path,
            "state": data.get("validation_state"),
            "successes": [x.get("code") for x in results.get("success", [])],
            "failures": failures,
            "generator": active.get("claim_generator_info"),
            "title": active.get("title"),
            "assertions": [a.get("label") for a in active.get("assertions", [])],
            "manifests": len(data.get("manifests", {})),
            "ingredients": len(active.get("ingredients", [])),
        }, indent=1))
        if real:
            bad += 1
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
