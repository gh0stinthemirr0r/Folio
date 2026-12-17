"""Removes filler re-exports and imports that tsc reports as unused. Run from the repo root."""
import re, subprocess, sys, collections, os

roots = sys.argv[1:] or ["packages/core/src"]

# Filler `export { x, y };` lines at the bottom of modules, which only silenced unused-import checks.
for root in roots:
    for dp, _, fs in os.walk(root):
        for f in fs:
            if not f.endswith(".ts"):
                continue
            p = os.path.join(dp, f)
            s = open(p, encoding="utf-8").read()
            t = re.sub(r"\n(?:export \{[^}\n]*\};\n|export type \{[^}\n]*\};\n|void \[[^\]\n]*\];\n)+$", "\n", s)
            if t != s:
                open(p, "w", encoding="utf-8").write(t)

tsc = ["node", "node_modules/typescript/bin/tsc"]
for attempt in range(4):
    out = subprocess.run(tsc + ["--noEmit", "-p", "tsconfig.json", "--noUnusedLocals", "--pretty", "false"], capture_output=True, text=True).stdout
    unused = collections.defaultdict(list)
    for line in out.splitlines():
        m = re.match(r"(.+?)\((\d+),(\d+)\): error TS(6133|6192): (.*)", line)
        if not m:
            continue
        path, ln, col, code, msg = m.groups()
        name = re.search(r"'([^']+)'", msg)
        unused[path].append((int(ln), name.group(1) if name else None, code))
    if not unused:
        break
    changed = False
    for path, items in unused.items():
        lines = open(path, encoding="utf-8").read().split("\n")
        for ln, name, code in sorted(items, reverse=True):
            i = ln - 1
            if code == "6192":
                # All imports in the declaration are unused: drop the statement.
                j = i
                while not re.search(r"from ['\"]", lines[j]) and j < len(lines) - 1:
                    j += 1
                del lines[i : j + 1]
                changed = True
                continue
            if not name:
                continue
            # Find the import statement containing this line.
            j = i
            while j >= 0 and not lines[j].lstrip().startswith("import"):
                j -= 1
            if j < 0:
                continue
            k = i
            while k < len(lines) - 1 and not re.search(r"from ['\"]", lines[k]):
                k += 1
            stmt = "\n".join(lines[j : k + 1])
            if "import" not in stmt or "from" not in stmt:
                continue
            new = re.sub(r"(?<![\w$])(type\s+)?" + re.escape(name) + r"(\s+as\s+\w+)?\s*,\s*", "", stmt, count=1)
            if new == stmt:
                new = re.sub(r",?\s*(?<![\w$])(type\s+)?" + re.escape(name) + r"(\s+as\s+\w+)?(?=\s*\})", "", stmt, count=1)
            if new == stmt:
                continue
            if re.search(r"import\s*\{\s*\}\s*from", new):
                del lines[j : k + 1]
            else:
                new = re.sub(r"\{\s*,", "{", new)
                lines[j : k + 1] = new.split("\n")
            changed = True
        open(path, "w", encoding="utf-8").write("\n".join(lines))
    if not changed:
        break
out = subprocess.run(tsc + ["--noEmit", "-p", "tsconfig.json", "--pretty", "false"], capture_output=True, text=True).stdout
print(out[:3000] or "tsc clean")
