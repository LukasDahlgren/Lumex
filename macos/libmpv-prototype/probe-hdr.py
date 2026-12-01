#!/usr/bin/env python3
"""Measure HDR decode/render separately from display presentation. No app update."""
import json
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parent
build = root / 'build'
build.mkdir(exist_ok=True)
prefix = Path(os.environ.get('MPV_PREFIX', '/opt/homebrew' if Path('/opt/homebrew/include/mpv/client.h').exists() else '/usr/local'))
binary = build / 'hdr-probe'
subprocess.run([
    'xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Wno-unused-parameter',
    '-framework', 'Cocoa', '-framework', 'OpenGL', f'-I{prefix}/include', f'-L{prefix}/lib',
    f'-Wl,-rpath,{prefix}/lib', str(root / 'hdr-probe.m'), '-lmpv', '-o', str(binary),
], check=True)
fixture = build / 'hdr10-patches.mp4'
# ST 2084: encode neutral 100/1000/4000-nit patches into limited-range 10-bit luma.
def pq(nits):
    m1, m2, c1, c2, c3 = 2610/16384, 2523/32, 3424/4096, 2413/128, 2392/128
    y = (nits/10000)**m1
    return ((c1+c2*y)/(1+c3*y))**m2
codes = [round(64+876*pq(nits)) for nits in (100, 1000, 4000)]
if not fixture.exists():
    levels = f'if(lt(X,W/3),{codes[0]},if(lt(X,2*W/3),{codes[1]},{codes[2]}))'
    subprocess.run([
        'ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi',
        '-i', f"nullsrc=s=384x96:r=24,format=yuv420p10le,geq=lum='{levels}':cb=512:cr=512",
        '-t', '2', '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '10',
        '-x265-params', 'log-level=error:pools=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:hdr10=1:max-cll=4000,400',
        '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', str(fixture),
    ], check=True)
reports = {}
for mode in ('pq', 'linear'):
    result = subprocess.run([str(binary), str(fixture), mode], capture_output=True, text=True, timeout=20)
    if result.stderr:
        print(result.stderr, end='')
    assert result.returncode == 0, result.stdout
    report = json.loads(result.stdout)
    assert report['renderedDistinctPatches'] and report['floatTargetPreservesExtendedValues']
    assert report['sourceTransfer'] == 'pq' and report['glError'] == 0
    reports[mode] = report
# PQ output should preserve the known encoded patches without collapsing highlights.
expected = [(code-64)/876 for code in codes]
assert all(abs(actual-wanted) < 0.005 for actual, wanted in zip(reports['pq']['redSamples'], expected)), reports
linear = reports['linear']['redSamples']
assert linear[1] > 1 and linear[2] > linear[1], reports
assert 9 < linear[1]/linear[0] < 11 and 36 < linear[2]/linear[0] < 44, reports
output = build / 'hdr-probe-report.json'
output.write_text(json.dumps(reports, indent=2)+'\n')
print(json.dumps(reports, indent=2))
print(f'Report: {output}')
print('This verifies offscreen HDR rendering, not HDR brightness on the physical display.')
