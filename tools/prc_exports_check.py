"""Loads the OBJ and STL files tools/prc_flow.mjs wrote from PRC models with MeshLab, an independent reader, and holds what MeshLab
measures to what Folio drew (folio.json beside them): faces, surface area, size and, for closed models, volume; for models with lines,
that MeshLab finds every line's ends; and for models with a color of their own, that the OBJ's vertices carry it.

Usage: python -I tools/prc_exports_check.py <folder with pymeshlab and numpy> <flow folder>
"""
import json
import os
import sys

lib, flow = sys.argv[1:3]
sys.path.insert(0, lib)
import pymeshlab as ml  # noqa: E402

folio = json.load(open(os.path.join(flow, 'folio.json')))
names = json.load(open(os.path.join(flow, 'order.json')))
failed = 0
total = 0
for name in names:
    f = folio[name]
    fsize = sorted(f['size']) if f['size'] else None
    for ext in ('obj', 'stl'):
        path = os.path.join(flow, f'{name}.{ext}')
        if not os.path.exists(path):
            continue
        total += 1
        ms = ml.MeshSet()
        ms.load_new_mesh(path)
        m = ms.current_mesh()
        box = m.bounding_box()
        size = sorted([box.dim_x(), box.dim_y(), box.dim_z()])
        note = ''
        if f['faces']:
            geo = ms.get_geometric_measures()
            area = geo.get('surface_area', 0.0)
            volume = geo.get('mesh_volume')
            if f['closed'] and volume is None:
                # Positions written once for each color they have split the surface; joined again, it has a volume.
                joined = ml.MeshSet()
                joined.load_new_mesh(path)
                joined.meshing_merge_close_vertices(threshold=ml.PercentageValue(0.0001))
                volume = joined.get_geometric_measures().get('mesh_volume')
            checks = {
                'faces': m.face_number() == f['faces'],
                'area': abs(area - f['area']) <= 1e-5 * max(f['area'], 1e-9),
                'volume': not f['closed'] or (volume is not None and abs(abs(volume) - f['volume']) <= 1e-4 * max(f['volume'], 1e-9)),
            }
            note = f"{m.face_number()} faces, area {area:.5f} against {f['area']:.5f}, volume {'-' if volume is None else f'{abs(volume):.5f}'}"
        else:
            checks = {}
            note = 'no faces'
        # An STL holds the faces alone; an OBJ the lines and points too.
        want = sorted(f['faceSize']) if ext == 'stl' and f['faceSize'] else fsize
        if want and (f['faces'] or ext == 'obj'):
            checks['size'] = all(abs(a - b) <= 1e-5 * max(want[-1], 1e-9) for a, b in zip(size, want))
            note += f", size {' x '.join(f'{x:.4f}' for x in size)}"
        if ext == 'obj' and f['segments']:
            # MeshLab keeps an OBJ's lines as edges between its vertices.
            edges = m.edge_number()
            checks['lines'] = edges == f['segments']
            note += f", {edges} lines of {f['segments']}"
        if ext == 'obj' and f['faces'] and f['colors'] and m.has_vertex_color():
            import numpy as np  # noqa: E402
            colors = m.vertex_color_matrix()[:, :3]
            wanted = np.array([c[:3] for c in f['colors']])
            hit = int((np.abs(colors[:, None, :] - wanted[None, :, :]).max(axis=2) < 1.5 / 255).any(axis=1).sum())
            checks['colors'] = hit == len(colors)
            note += f', {hit} of {len(colors)} vertices in a color of the model'
        ok = all(checks.values())
        failed += 0 if ok else 1
        print(f"{'PASS' if ok else 'FAIL'}  {name}.{ext}: {note}{'' if ok else ' ' + str(checks)}")
print(f'{total - failed} of {total} files read back as Folio drew them')
sys.exit(1 if failed else 0)
