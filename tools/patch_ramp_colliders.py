"""Add reusable PhysX wedge colliders to the game scene (Unity 2017 WebGL).
Usage: patch_ramp_colliders.py <unpacked data.unity3d> <patched data.unity3d>
The mesh is in ramp lane coordinates (right, up, forward), matching ramps.js.
The native PlayMaker SetPosition/SetRotation actions place an otherwise invisible
collider at each selected ramp, or park it far from the course between uses.
"""
import copy
from pathlib import Path
import struct
import sys

import UnityPy
import fsmparse
import fsmwrite
from patch_camera import combine, nofloat, quaternion, vector, write_variable

COUNT = 4
PARK_X = -2000
MESH = 4100
BASE = 400


def clone(source, target, path_id):
    assert path_id not in target.objects
    result = copy.copy(source)
    result.path_id = path_id
    target.objects[path_id] = result
    return result


def make_mesh(shared):
    o = clone(shared.objects[4000], shared, MESH)
    mesh = o.read()
    mesh.m_Name = 'ModSuperRampWedge'
    foot, top, height, left, right = 7.5, 14.0, 2.8, 0.6, 9.4
    points = [(left, 0, foot), (right, 0, foot), (right, height, top),
              (left, height, top), (right, 0, top), (left, 0, top)]
    triangles = [0, 2, 1, 0, 3, 2, 3, 4, 2, 3, 5, 4, 0, 5, 3,
                 1, 2, 4, 0, 1, 4, 0, 4, 5]
    mesh.m_VertexData.m_VertexCount = len(points)
    mesh.m_VertexData.m_DataSize = b''.join(struct.pack('<5f', *xyz, 0, 0) for xyz in points)
    mesh.m_IndexBuffer = struct.pack(f'<{len(triangles)}H', *triangles)
    sm = mesh.m_SubMeshes[0]
    sm.indexCount = len(triangles)
    sm.vertexCount = len(points)
    for box in (sm.localAABB, mesh.m_LocalAABB):
        box.m_Center.x, box.m_Center.y, box.m_Center.z = (left + right)/2, height/2, (top + foot)/2
        box.m_Extent.x, box.m_Extent.y, box.m_Extent.z = (right - left)/2, height/2, (top - foot)/2
    mesh.m_BakedConvexCollisionMesh = mesh.m_BakedTriangleCollisionMesh = b''
    mesh.save()


def make_fsm(template, owner, slot):
    source = bytes(template.get_raw_data())
    f = fsmparse.parse(source)
    park = (PARK_X - slot * 20, 0., 0.)
    pos, rot = f'ModRampPosition{slot}', f'ModQRamp{slot}'
    idle = copy.deepcopy(next(s for s in f['states'] if s['name'] == 'do nothing'))
    idle.update(name='Parked', transitions=[])
    move = copy.deepcopy(idle)
    move['name'] = 'Move ramp collider'
    ref = next(s for s in f['states'] if s['name'] == 'reset rotation and pos')['actions']
    common = dict(everyFrame=b'\0', lateUpdate=b'\0')
    a = combine(move['actions'], [(ref, 0, dict(common, quaternion=quaternion(rot),
                  vector=vector(''), xAngle=nofloat(), yAngle=nofloat(), zAngle=nofloat()), True),
                 (ref, 2, dict(common, vector=vector(pos)), True)])
    # The camera helper appends a camera-specific heartbeat; this FSM only moves on request.
    cut = a['start'][-1]
    a['bytes'] = a['bytes'][:a['ppos'][cut]]
    for k in ('names','custom','enabled','open','hash','start'):
        a[k] = a[k][:-1]
    for k in ('pname','ptype','ppos','psize'):
        a[k] = a[k][:cut]
    move['actions'] = a
    w = fsmwrite.W()
    w.pptr((0, owner)); w.bool(True); w.pptr(f['script']); w.str(''); w.i32(f['dataVersion'])
    w.pptr((0, 0)); w.str('Mod ramp collider'); w.str(idle['name'])
    w.arr([idle, move], lambda s: fsmwrite.write_state(w, s))
    w.i32(0); w.i32(0)  # no events or global transitions
    for kind in ('float','int','bool','string','v2','v3','color','rect','quat','gameObject','object'):
        item = { 'v3': (pos, park), 'quat': (rot, (0., 0., 0., 1.)) }.get(kind)
        w.i32(int(bool(item)))
        if item:
            write_variable(w, dict(use=False, name=item[0], tooltip='', show=False, net=False, v=item[1]), kind)
    w.b.extend(source[f['_afterVars']:])
    out = bytes(w.b)
    parsed = fsmparse.parse(out)
    assert '_err' not in parsed and not parsed['globalTransitions']
    fsmwrite.roundtrip_check(out, parsed)
    return out


def patch(src, dst):
    env = UnityPy.load(str(src))
    level = next(o.assets_file for o in env.objects if o.assets_file.name == 'level0')
    shared = next(o.assets_file for o in env.objects if o.assets_file.name == 'sharedassets0.assets')
    assert level.externals[1].path == shared.name
    make_mesh(shared)
    for slot in range(COUNT):
        go, transform, collider, fsm = range(BASE + 4 * slot, BASE + 4 * slot + 4)
        o = clone(level.objects[66], level, go)
        d = o.read(); d.m_Name = f'ModRampCollider{slot}'
        d.m_Component = [d.m_Component[i] for i in (0, 4, 6)]
        for c, pid in zip(d.m_Component, (transform, collider, fsm)):
            c.component.m_PathID = pid
        d.save()
        o = clone(level.objects[78], level, transform)
        d = o.read(); d.m_GameObject.m_PathID = go; d.m_Father.m_PathID = 0
        d.m_LocalPosition.x, d.m_LocalPosition.y, d.m_LocalPosition.z = PARK_X - slot * 20, 0., 0.
        d.m_LocalRotation.x = d.m_LocalRotation.y = d.m_LocalRotation.z = 0.; d.m_LocalRotation.w = 1.
        d.save()
        o = clone(level.objects[123], level, collider)
        d = o.read(); d.m_GameObject.m_PathID = go; d.m_Mesh.m_FileID = 2; d.m_Mesh.m_PathID = MESH
        d.m_Material.m_FileID = 2; d.m_Material.m_PathID = 84  # ordinary lane material
        d.m_Convex = True
        assert d.m_Enabled and not d.m_IsTrigger
        d.save()
        o = clone(level.objects[282], level, fsm)
        o.set_raw_data(make_fsm(level.objects[282], go, slot))
    dst.write_bytes(env.file.save(packer='original'))


if __name__ == '__main__':
    patch(*map(Path, sys.argv[1:]))
