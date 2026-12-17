"""Gate only the paired red DeathTower spawns on the Nether scene flag.

Usage: patch_nether_towers.py <in data.unity3d> <out data.unity3d>
Repack with pack_webdata.py as data.unity3d inside Build/slope_data.unityweb.
"""
import copy
import struct
import sys
from pathlib import Path
import UnityPy
import fsmparse
import fsmwrite
from patch_trail import append, empty_actions, find_action, tr

FLAG = 'ModNoTowers'
EVENT = 'ModSkipTowers'
TOWER = ('go', (2, 105))


def apply(env):
    level = next(o.assets_file for o in env.objects if o.assets_file.name == 'level0')
    obj = level.objects[301]
    raw = bytes(obj.get_raw_data())
    f = fsmparse.parse(raw)
    assert level.objects[f['go'][1]].read().m_Name == 't_Spawner'
    assert FLAG not in [v['name'] for v in f['variables']['float']]
    assert any(o.path_id == TOWER[1][1] and o.assets_file.name == 'sharedassets0.assets'
               and o.type.name == 'GameObject' and o.read().m_Name == 'deathTower' for o in env.objects)
    fsmwrite.roundtrip_check(raw, f)
    compare = find_action(env, 'FloatCompare')
    states = []
    cuts = 0
    for st in f['states']:
        a = st['actions']
        params = lambda i: dict(fsmparse.decode_param(a, k) for k in range(a['start'][i], a['start'][i+1] if i+1 < len(a['start']) else len(a['pname'])))
        towers = [i for i, n in enumerate(a['names']) if n.endswith('.PmtSpawn') and params(i).get('gameObject') == TOWER]
        if not towers:
            states.append(st)
            continue
        assert len(towers) == 2 and len(a['names']) == 5 and all(a['enabled']), st['name']
        assert all(a['names'][i+1].endswith('.Translate') and params(i+1).get('gameObject') == params(i)['spawnedGameObject'] for i in towers)
        keep = [i for i in range(len(a['names'])) if i not in towers and i-1 not in towers]
        assert len(keep) == 1 and a['names'][keep[0]].endswith('.PmtSpawn') and params(keep[0])['gameObject'] == ('govar', 'ModBlock')
        normal = copy.deepcopy(st)
        normal['name'] += ' ~with towers'
        skip = copy.deepcopy(st)
        skip['name'] += ' ~without towers'
        skip['actions'] = empty_actions(a)
        append(skip['actions'], a, keep[0])
        gate = copy.deepcopy(st)
        gate['actions'] = empty_actions(a)
        append(gate['actions'], *compare, over=dict(float1=bytes(4) + b'\x01' + FLAG.encode(),
                float2=struct.pack('<fB', .5, 0), tolerance=bytes(5), equal=b'', lessThan=b'',
                greaterThan=EVENT.encode(), everyFrame=b'\0'))
        gate['transitions'] = [tr(EVENT, skip['name']), tr('FINISHED', normal['name'])]
        states += [gate, normal, skip]
        cuts += 1
    assert cuts == 6
    write = fsmwrite.W()
    write.i32(len(states))
    for st in states:
        fsmwrite.write_state(write, st)
    def events(items):
        w = fsmwrite.W()
        w.arr(items,lambda e:(w.str(e['name']), w.bool(e['sys']), w.bool(e['glob'])))
        return bytes(w.b)
    ev_pos = f['_afterStates']
    old = events(f['events'])
    assert raw[ev_pos:ev_pos+len(old)] == old
    new = events(f['events'] + [dict(name=EVENT, sys=False, glob=False)])
    var_pos = f['variables']['_pos']
    floats = f['variables']['float']
    f_end = floats[-1]['_valPos'] + 4
    entry = fsmwrite.W()
    entry.bool(False); entry.str(FLAG); entry.str(''); entry.bool(False); entry.bool(False); entry.f32(0)
    result = (raw[:f['states'][0]['_pos']-4] + bytes(write.b) + new + raw[ev_pos+len(old):var_pos]
              + struct.pack('<i',len(floats)+1) + raw[var_pos+4:f_end] + bytes(entry.b) + raw[f_end:])
    parsed = fsmparse.parse(result)
    fsmwrite.roundtrip_check(result, parsed)
    assert len(parsed['states']) == len(f['states']) + 2 * cuts and parsed['variables']['float'][-1]['name'] == FLAG
    obj.set_raw_data(result)
    print(f'{cuts} tower pairs branch around their spawns and colliders in the Nether only')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    env = UnityPy.load(sys.argv[1]); apply(env)
    Path(sys.argv[2]).write_bytes(env.file.save(packer='original'))
