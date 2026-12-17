"""Fetches old-format Office test files from Apache POI's public test data, for tests that are given them with
FOLIO_OFFICE_CORPUS. They are not part of Folio. Treat them as untrusted, since many are deliberately malformed.
Usage: get-office-corpus.py <folder>
"""
import concurrent.futures, json, os, sys, urllib.request

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
wanted = {"document": (".doc", 600_000), "slideshow": (".ppt", 800_000), "spreadsheet": (".xls", 400_000)}
jobs = []
for folder, (ext, limit) in wanted.items():
    with urllib.request.urlopen(f"https://api.github.com/repos/apache/poi/contents/test-data/{folder}?ref=trunk", timeout=30) as r:
        for item in json.load(r):
            if item["name"].lower().endswith(ext) and item["size"] <= limit:
                jobs.append((item["name"], item["download_url"]))


def fetch(job):
    name, url = job
    target = os.path.join(out, name)
    if os.path.exists(target):
        return
    try:
        with urllib.request.urlopen(url, timeout=40) as r:
            data = r.read()
        with open(target, "wb") as f:
            f.write(data)
    except Exception as e:
        print("skipped", name, e)


with concurrent.futures.ThreadPoolExecutor(8) as pool:
    list(pool.map(fetch, jobs))
print(len(jobs), "listed;", len(os.listdir(out)), "present")
