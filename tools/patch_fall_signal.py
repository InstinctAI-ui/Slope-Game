"""Expose the actual fall-out trigger without changing Unity's obstacle/death logic.
Usage: patch_fall_signal.py <in data.unity3d> <out data.unity3d>
Then repack data.unity3d with tools/pack_webdata.py.
"""
import struct
import sys
from pathlib import Path

import UnityPy

import fsmparse
import fsmwrite
from patch_trail import append, empty_actions, named

VAR = 'ModFallSignal'


def apply(env):
    level = next(o.assets_file for o in env.objects if o.assets_file.name == 'level0')
    zone = level.objects[270]
    raw = bytes(zone.get_raw_data())
    f = fsmparse.parse(raw)
    assert f['go'] == (0, 26) and level.objects[26].read().m_Name == 't_fallOutZone'
    fsmwrite.roundtrip_check(raw, f)
    entered = next(s for s in f['states'] if s['name'] == 'entered')
    original = entered['actions']
    assert original['names'] == ['HutongGames.PlayMaker.Actions.SendEvent']
    assert fsmparse.decode_param(original, 1) == ('sendEvent', ('event', 'fall death'))
    spawner = fsmparse.parse(level.objects[301].get_raw_data())
    template = next(s['actions'] for s in spawner['states'] if s['name'] == 'resets')
    i = template['names'].index('HutongGames.PlayMaker.Actions.SetIntValue')
    actions = empty_actions(original)
    append(actions, template, i, over=dict(intVariable=struct.pack('<iB', 0, 1) + VAR.encode(),
                                           intValue=struct.pack('<iB', 1, 0), everyFrame=b'\0'))
    append(actions, original, 0)
    entered['actions'] = actions
    v = f['variables']
    assert not v['float'] and not v['int'] and raw[v['_boolPos'] - 4:v['_boolPos']] == bytes(4)
    w = fsmwrite.W()
    w.i32(len(f['states']))
    for s in f['states']:
        fsmwrite.write_state(w, s)
    vi = fsmwrite.W()
    vi.arr([named(name=VAR, v=0)], lambda a: (vi.bool(a['use']), vi.str(a['name']), vi.str(a['tooltip']),
                                              vi.bool(a['show']), vi.bool(a['net']), vi.i32(a['v'])))
    new = raw[:f['states'][0]['_pos'] - 4] + bytes(w.b) + raw[f['_afterStates']:v['_boolPos'] - 4] + bytes(vi.b) + raw[v['_boolPos']:]
    patched = fsmparse.parse(new)
    fsmwrite.roundtrip_check(new, patched)
    assert [a['name'] for a in patched['variables']['int']] == [VAR]
    zone.set_raw_data(new)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    env = UnityPy.load(sys.argv[1])
    apply(env)
    Path(sys.argv[2]).write_bytes(env.file.save(packer='original'))
