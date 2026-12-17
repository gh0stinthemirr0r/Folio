"""Reads each .xls with xlrd, an independent reader, and writes what each cell holds, to compare with Folio's reader.
Usage: xlrd_compare.py <pydeps> <folder> <output.json>
"""
import glob, json, os, sys

sys.path.insert(0, sys.argv[1])
import xlrd

out = {}
for path in sorted(glob.glob(os.path.join(sys.argv[2], "*.xls"))):
    name = os.path.basename(path)
    try:
        book = xlrd.open_workbook(path, formatting_info=False, on_demand=False, logfile=open(os.devnull, "w"))
    except Exception as e:
        out[name] = {"error": str(e)[:200]}
        continue
    sheets = []
    for s in book.sheets():
        cells = {}
        for r in range(s.nrows):
            for c in range(s.ncols):
                cell = s.cell(r, c)
                if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
                    continue
                if cell.ctype == xlrd.XL_CELL_ERROR:
                    value = xlrd.error_text_from_code.get(cell.value, "#ERROR")
                elif cell.ctype == xlrd.XL_CELL_BOOLEAN:
                    value = bool(cell.value)
                else:
                    value = cell.value
                if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
                    value = "not-a-number"
                cells[f"{r},{c}"] = value
        sheets.append({"name": s.name, "cells": cells})
    out[name] = {"sheets": sheets}
with open(sys.argv[3], "w", encoding="utf8") as f:
    json.dump(out, f, ensure_ascii=False)
print(len(out))
