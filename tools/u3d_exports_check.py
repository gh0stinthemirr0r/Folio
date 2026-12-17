"""Loads the OBJ and STL files tools/u3d_flow.mjs wrote from U3D models with MeshLab, an independent reader, and holds what MeshLab
measures to what it measured on the source meshes before they were written as U3D (truth.json from tools/u3d_samples.py): faces, area,
size and volume, and, for colored models, each vertex's color in the OBJ. U3D quantizes positions, so sizes and areas agree to the
quantization, not to every digit.

Usage: python -I tools/u3d_exports_check.py <folder with pymeshlab and numpy> <flow folder> <samples folder>
"""
import json
import os
import sys

lib, flow, samples = sys.argv[1:4]
sys.path.insert(0, lib)
import pymeshlab as ml  # noqa: E402

truth = json.load(open(os.path.join(samples, 'truth.json')))['models']
names = json.load(open(os.path.join(flow, 'order.json')))
failed = 0
for name in names:
    t = truth[name]
    tsize = sorted(a - b for a, b in zip(t['max'], t['min']))
    for ext in ('obj', 'stl'):
        ms = ml.MeshSet()
        ms.load_new_mesh(os.path.join(flow, f'{name}.{ext}'))
        m = ms.current_mesh()
        geo = ms.get_geometric_measures()
        box = m.bounding_box()
        size = sorted([box.dim_x(), box.dim_y(), box.dim_z()])
        area = geo.get('surface_area', 0.0)
        volume = geo.get('mesh_volume')
        if volume is None and t['volume'] is not None:
            # A position written once for each color it has splits the surface at color edges; joined again, it has a volume.
            joined = ml.MeshSet()
            joined.load_new_mesh(os.path.join(flow, f'{name}.{ext}'))
            joined.meshing_merge_close_vertices(threshold=ml.PercentageValue(0.0001))
            volume = joined.get_geometric_measures().get('mesh_volume')
        checks = {
            'faces': m.face_number() == t['faces'],
            'area': abs(area - t['area']) <= 2e-3 * max(t['area'], 1e-9),
            'size': all(abs(a - b) <= 2e-3 * max(tsize[-1], 1e-9) for a, b in zip(size, tsize)),
            'volume': t['volume'] is None or (volume is not None and abs(volume - t['volume']) <= 3e-3 * max(abs(t['volume']), 1e-9)),
        }
        note = ''
        if ext == 'obj' and t['colors']:
            # The OBJ's vertex colors against the source's, matched by place through MeshLab's turn. The source's colors are read from the
            # OFF text here: MeshLab's own OFF reader takes the colors of this layout (x y z r g b a nx ny nz) for something else.
            import numpy as np  # noqa: E402
            lines = [ln.split() for ln in open(os.path.join(samples, f'{name}.off')).read().splitlines() if ln.strip() and not ln.startswith('#')]
            nv = int(lines[1][0])
            rows = np.array([[float(x) for x in r[:7]] for r in lines[2:2 + nv]])
            sv = rows[:, :3]
            sc = rows[:, 3:7] / 255.0
            ov = m.vertex_matrix()
            oc = m.vertex_color_matrix()
            turned = np.stack([-sv[:, 0], sv[:, 2], sv[:, 1]], axis=1)
            # Each written vertex against the source vertices where it is (U3D having moved it by up to half a quantization step): where the
            # source has two vertices in one place with different colors, as along a seam, either color is right.
            tol = 2e-3 * max(float(np.abs(turned).max()), 1e-9)
            same = 0
            for start in range(0, len(ov), 256):
                chunk = ov[start:start + 256]
                d = np.abs(chunk[:, None, :] - turned[None, :, :]).max(axis=2)
                close = d <= max(tol, d.min(axis=1, keepdims=True).max())
                close = d <= np.maximum(tol, d.min(axis=1, keepdims=True))
                colorDiff = np.abs(sc[None, :, :3] - oc[start:start + 256, None, :3]).max(axis=2)
                same += int(((colorDiff < 1.5 / 255) & close).any(axis=1).sum())
            checks['colors'] = same >= 0.99 * len(ov)
            note = f', colors {same} of {len(ov)} vertices'
        ok = all(checks.values())
        failed += 0 if ok else 1
        print(f"{'PASS' if ok else 'FAIL'}  {name}.{ext}: {m.face_number()} faces, area {area:.5f} against {t['area']:.5f}, size {' x '.join(f'{x:.4f}' for x in size)}, volume {'-' if volume is None else f'{volume:.5f}'}{note}{'' if ok else ' ' + str(checks)}")
print(f'{2 * len(names) - failed} of {2 * len(names)} files read back as their source')
sys.exit(1 if failed else 0)
