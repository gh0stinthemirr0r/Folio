"""Makes U3D sample models with MeshLab's exporter (Intel's reference U3D library, inside pymeshlab), and beside each the truth to hold a
U3D reader to: the same mesh as OFF (positions, faces and, for colored ones, each vertex's color), and MeshLab's own measures of it.
Nothing here reads U3D: the truth comes from the mesh before it was written.

MeshLab turns a model as it writes U3D: what the file holds is (-x, z, y) of the source.

Usage: python -I tools/u3d_samples.py <folder with pymeshlab and numpy> <output folder>
"""
import json
import os
import sys

lib, out = sys.argv[1:3]
sys.path.insert(0, lib)
import numpy as np  # noqa: E402
import pymeshlab as ml  # noqa: E402

os.makedirs(out, exist_ok=True)
truth = {'exporter': f'MeshLab {ml.__version__ if hasattr(ml, "__version__") else "(pymeshlab)"}', 'turn': '(-x, z, y)', 'models': {}}


def record(name, ms, colors=False):
    m = ms.current_mesh()
    geo = ms.get_geometric_measures()
    box = m.bounding_box()
    truth['models'][name] = {
        'vertices': m.vertex_number(),
        'faces': m.face_number(),
        'min': [float(x) for x in box.min()],
        'max': [float(x) for x in box.max()],
        'area': float(geo.get('surface_area', 0.0)),
        'volume': float(geo['mesh_volume']) if 'mesh_volume' in geo else None,
        'colors': colors,
    }
    ms.save_current_mesh(os.path.join(out, name + '.off'), save_vertex_color=colors)


def save(name, ms, colors=False):
    ms.save_current_mesh(os.path.join(out, name + '.u3d'), save_vertex_color=colors)
    record(name, ms, colors)


# Small shapes with corners known exactly, to pin down each step of a progressive mesh.
shapes = {
    'triangle': ([[0, 0, 0], [3, 0, 0], [0, 2, 0]], [[0, 1, 2]]),
    'quad': ([[0, 0, 0], [3, 0, 0], [3, 2, 0], [0, 2, 0]], [[0, 1, 2], [0, 2, 3]]),
    'tetra': ([[0, 0, 0], [3, 0, 0], [0, 2, 0], [0, 0, 1]], [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]]),
    'octa': ([[1, 0, 0], [-1, 0, 0], [0, 2, 0], [0, -2, 0], [0, 0, 3], [0, 0, -3]],
             [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]]),
    'fan': ([[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [-2, 2, 0], [-2, 0, 0]], [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]]),
}
for name, (v, f) in shapes.items():
    ms = ml.MeshSet()
    ms.add_mesh(ml.Mesh(vertex_matrix=np.array(v, dtype=np.float64), face_matrix=np.array(f, dtype=np.int32)))
    save(name, ms)

# Spheres: one small, and one big enough that the exporter writes it in several blocks and the coder halves its counts.
for subdiv in (3, 5):
    ms = ml.MeshSet()
    ms.create_sphere(subdiv=subdiv)
    save(f'sphere{subdiv}', ms)

# Colors that vary over a sphere, each vertex its own.
for subdiv in (2, 4):
    ms = ml.MeshSet()
    ms.create_sphere(subdiv=subdiv)
    ms.compute_color_by_function_per_vertex(x='(x+1)*127', y='(y+1)*127', z='(z+1)*127')
    save(f'color_sphere{subdiv}', ms, colors=True)

# pymeshlab's own sample meshes, where present.
samples = os.path.join(lib, 'pymeshlab', 'tests', 'sample_meshes')
for name, source, colors in [('cube', 'cube.obj', False), ('bunny', 'bunny.obj', False), ('cow', 'cow.obj', False), ('airplane', 'airplane.obj', False), ('bone', 'bone.ply', False), ('color_airplane', 'colored_airplane.ply', True)]:
    path = os.path.join(samples, source)
    if not os.path.exists(path):
        continue
    ms = ml.MeshSet()
    ms.load_new_mesh(path)
    save(name, ms, colors)

with open(os.path.join(out, 'truth.json'), 'w') as fh:
    json.dump(truth, fh, indent=1)
for k, v in truth['models'].items():
    print(k, v['vertices'], v['faces'], 'colors' if v['colors'] else '')
