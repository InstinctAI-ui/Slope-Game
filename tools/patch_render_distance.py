"""Separate track layout from play progress in Slope's Unity scene.

Usage: python tools/patch_render_distance.py data.unity3d output.unity3d
Use unpack_webdata.py and pack_webdata.py to access the scene in the WebGL build.
"""
import argparse
import copy
import struct
from pathlib import Path

import UnityPy
import fsmparse
import fsmwrite

GENERATED = 'ModGeneratedLaps'
LAYOUT_SCORE = 'ModLayoutScore'
HORIZON = 'ModHorizon'
IDLE = 'Mod Wait for Lap'
COOLDOWN = 'Mod Between Laps'
BUILD_EVENT = 'Mod Build Next Lap'


def int_param(value):
    if isinstance(value, str):
        return struct.pack('<iB', 0, 1) + value.encode()
    return struct.pack('<iB', value, 0)


def bounds(a, i):
    return range(a['start'][i], a['start'][i+1] if i+1 < len(a['start']) else len(a['pname']))


def add_inline(a, k, data):
    a['ppos'][k] = len(a['bytes'])
    a['psize'][k] = len(data)
    a['bytes'] += data


def add_action(a, source, i, **overrides):
    a['start'].append(len(a['pname']))
    for key in ('names', 'custom', 'enabled', 'open', 'hash'):
        a[key].append(source[key][i])
    ks = list(bounds(source, i))
    assert set(overrides).issubset(source['pname'][k] for k in ks)
    for k in ks:
        name, typ, pos, size = (source[key][k] for key in ('pname', 'ptype', 'ppos', 'psize'))
        assert typ in (1, 15, 16, 23), (name, typ)
        a['pname'].append(name)
        a['ptype'].append(typ)
        a['ppos'].append(0)
        a['psize'].append(0)
        add_inline(a, len(a['pname'])-1, overrides.get(name, source['bytes'][pos:pos+size]))


def transition(event, dest):
    return dict(event=dict(name=event, sys=event == 'FINISHED', glob=False), to=dest,
                linkStyle=0, linkConstraint=0, color=False)


def patch_spawner(raw):
    f = fsmparse.parse(raw)
    assert '_err' not in f
    fsmwrite.roundtrip_check(raw, f)
    states = {s['name']: s for s in f['states']}
    assert IDLE not in states
    assert len([t for t in f['globalTransitions'] if t['event']['name'] == 'SpeedUp']) == 1

    def template(state, action):
        a = copy.deepcopy(states[state]['actions'])
        idx = [i for i, name in enumerate(a['names']) if name.endswith('.' + action) and a['enabled'][i]]
        assert len(idx) == 1, (state, action, idx)
        return a, idx[0]

    add = template('Repeat easy obsticle?', 'IntAdd')
    compare = template('Check score', 'IntCompare')
    set_int = template('Set Repeats to Count', 'SetIntValue')
    wait = template('resets', 'Wait')

    def empty(name, transitions):
        s = copy.deepcopy(states['State 1'])
        assert not s['actions']['names']
        return dict(s, name=name, transitions=transitions)

    idle = empty(IDLE, [transition(BUILD_EVENT, 'Check score')])
    for target in ('LapsComplete', HORIZON):
        add_action(idle['actions'], *compare, integer1=int_param(GENERATED), integer2=int_param(target),
                   equal=b'', lessThan=BUILD_EVENT.encode(), greaterThan=b'', everyFrame=b'\1')
    cooldown = empty(COOLDOWN, [transition('FINISHED', IDLE)])
    add_action(cooldown['actions'], *wait, time=struct.pack('<fB', 0.10, 0), finishEvent=b'FINISHED')

    # The regular and prebuilt sections use their own ordinal, not whether the
    # player already touched the corresponding speed-up arch. The track also
    # counts the score markers it placed; real score, coins and boosts are unchanged.
    replacements = {'SpeedUpCount': GENERATED, 'LapsComplete': GENERATED, 'Score': LAYOUT_SCORE}
    replaced = dict.fromkeys(replacements, 0)
    score_spawners = 0
    for s in f['states']:
        a = s['actions']
        for i, name in enumerate(a['names']):
            if not a['enabled'][i]:
                continue
            if name.endswith(('.IntCompare', '.SetIntValue')) and s['name'] != 'resets':
                for k in bounds(a, i):
                    _, param = fsmparse.decode_param(a, k)
                    if a['ptype'][k] == 16 and isinstance(param, tuple) and param[0] == 'var' and param[1] in replacements:
                        add_inline(a, k, int_param(replacements[param[1]]))
                        replaced[param[1]] += 1
            if name.endswith('.PmtSpawn') and a['custom'][i] == 'Pmt Spawn Score':
                assert i == len(a['names'])-1, s['name']
                add_action(a, *add, intVariable=int_param(LAYOUT_SCORE), add=int_param(1))
                score_spawners += 1
    assert replaced == {'SpeedUpCount': 6, 'LapsComplete': 2, 'Score': 1}, replaced
    assert score_spawners >= 10

    # Increment before selecting a layout, so lap 1 sees one speed increase.
    select = states['Check score']['actions'] = copy.deepcopy(states['State 1']['actions'])
    add_action(select, *add, intVariable=int_param(GENERATED), add=int_param(1))
    add_action(select, *compare, integer1=int_param(LAYOUT_SCORE))

    first = states['spawn go tunnel run']['actions']
    for name in (GENERATED, LAYOUT_SCORE, HORIZON):
        add_action(first, *set_int, intVariable=int_param(name), intValue=int_param(0))
    states['spawn go tunnel run #7 ~spawn']['transitions'].append(transition('FINISHED', COOLDOWN))
    end = states['spawn tunnel run #7 ~spawn']['transitions']
    assert len(end) == 1 and end[0]['to'] == 'Offset Buildings to Match Spawner'
    end[0]['to'] = COOLDOWN

    # This terminal state used to broadcast the distant spawner's X to every
    # already placed building chunk. New chunks already take X from the ball.
    # Keep the state name for older callers that park the spawner on game over.
    old = states['Offset Buildings to Match Spawner']['actions']
    assert [name.rsplit('.',1)[-1] for name in old['names']] == ['GetPosition','SendEvent']
    old['enabled'] = [False, False]

    w = fsmwrite.W()
    w.arr(f['states'] + [idle, cooldown], lambda s: fsmwrite.write_state(w, s))
    w.arr(f['events'] + [dict(name=BUILD_EVENT, sys=False, glob=False)],
          lambda e: (w.str(e['name']), w.bool(e['sys']), w.bool(e['glob'])))
    # Idle reads the real lap counter. Removing the spawner's immediate global
    # transition prevents a boost from cutting short a section being built.
    globals_ = [t for t in f['globalTransitions'] if t['event']['name'] != 'SpeedUp']
    def write_global(t):
        e = t['event']
        w.str(e['name']); w.bool(e['sys']); w.bool(e['glob']); w.str(t['to'])
        w.i32(t['linkStyle']); w.i32(t['linkConstraint']); w.bool(t['color'])
    w.arr(globals_, write_global)
    v = f['variables']
    print('layout substitutions:', replaced, 'score marker spawners:', score_spawners)
    int_pos = v['int'][0]['_pos'] - 4
    int_end = v['int'][-1]['_valPos'] + 4
    w.b += raw[v['_pos']:int_pos]
    w.i32(len(v['int'])+3)
    w.b += raw[int_pos+4:int_end]
    for name in (GENERATED, LAYOUT_SCORE, HORIZON):
        w.bool(False); w.str(name); w.str(''); w.bool(False); w.bool(False); w.i32(0)
    start = f['states'][0]['_pos'] - 4
    result = raw[:start] + bytes(w.b) + raw[int_end:]
    check = fsmparse.parse(result)
    assert '_err' not in check and len(check['states']) == len(f['states']) + 2
    assert all(any(v['name'] == name for v in check['variables']['int']) for name in (GENERATED, LAYOUT_SCORE, HORIZON))
    fsmwrite.roundtrip_check(result, check)
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('src', type=Path)
    p.add_argument('dst', type=Path)
    args = p.parse_args()
    env = UnityPy.load(str(args.src))
    level = next(o.assets_file for o in env.objects if o.assets_file.name == 'level0')
    owner = next(o for o in level.objects.values() if o.type.name == 'GameObject' and o.read().m_Name == 't_Spawner')
    spawner, = (c.component.deref() for c in owner.read().m_Component
                if c.component.type.name == 'MonoBehaviour' and c.component.deref().read(check_read=False).m_Script.read().m_ClassName == 'PlayMakerFSM')
    spawner.set_raw_data(patch_spawner(bytes(spawner.get_raw_data())))
    args.dst.write_bytes(env.file.save(packer='original'))


if __name__ == '__main__':
    main()
