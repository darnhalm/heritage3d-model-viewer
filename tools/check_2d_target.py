"""Validate synthetic chart coverage and CIEDE2000 on 24 flat fields, not a ColorChecker."""
import io
import json
import struct
import sys
import zipfile
from pathlib import Path

from coloraide import Color
import numpy as np
from PIL import Image


def decode(path):
    with zipfile.ZipFile(path) as z:
        assert z.testzip() is None
        doc = json.loads(z.read('tileset.json'))
        meta = doc['asset']['extras']
        w, h = meta['widthPx'], meta['heightPx']
        assert meta['color']['synthetic'] and (w, h) == (4096, 2816)
        result = Image.new('RGB', (w, h))
        coverage = np.zeros((h, w), dtype=np.uint8)

        def visit(tile):
            if 'children' in tile:
                assert tile['geometricError'] > 0
                for child in tile['children']:
                    visit(child)
                return
            assert tile['geometricError'] == 0
            data = z.read(tile['content']['uri'])
            length = struct.unpack_from('<I', data, 12)[0]
            gltf = json.loads(data[20:20+length])
            blob = data[28+length:]
            view = gltf['bufferViews'][gltf['images'][0]['bufferView']]
            offset = view['byteOffset']
            texture = Image.open(io.BytesIO(blob[offset:offset+view['byteLength']]))
            pos, uv = gltf['bufferViews'][:2]
            coords = struct.unpack_from('<12f', blob, pos['byteOffset'])
            tex = struct.unpack_from('<8f', blob, uv['byteOffset'])
            x, y = round(w/2+coords[0]/meta['gsdMeters']), round(h/2-coords[1]/meta['gsdMeters'])
            r, b = round(w/2+coords[6]/meta['gsdMeters']), round(h/2-coords[7]/meta['gsdMeters'])
            crop = texture.crop(tuple(round(v*s) for v,s in zip((*tex[:2], *tex[4:6]), texture.size*2)))
            assert crop.size == (r-x, b-y)
            result.paste(crop, (x, y))
            coverage[y:b, x:r] += 1

        visit(doc['root'])
        assert np.all(coverage == 1), 'duplicate or missing pixels'
        return result


def compare(target, image, rect):
    left, top, width, height = rect
    errors = []
    for i in range(24):
        # Sample below the desktop toolbar, which overlays the final row at fit.
        x, y = 512*(i%8)+256, 2000+272*(i//8)+210
        ox, oy = round(left+width*x/4096), round(top+height*y/2816)
        rgb = np.asarray(image.crop((ox-3, oy-3, ox+4, oy+4))).mean(axis=(0, 1))[:3]
        original = Color('srgb', np.array(target.getpixel((x, y)))/255)
        errors.append(original.delta_e(Color('srgb', rgb/255), method='2000'))
    print(f'mean ΔE00 {np.mean(errors):.3f}, max {max(errors):.3f}')


if __name__ == '__main__':
    folder = Path(sys.argv[1])
    target = Image.open(folder/'target.png')
    for path in sorted(folder.glob('*.3tz')):
        print(path.name)
        compare(target, decode(path), (0, 0, *target.size))
    for name in sys.argv[2:]:
        image = Image.open(name)
        scale = min(image.width/target.width, image.height/target.height)
        w, h = target.width*scale, target.height*scale
        print(name)
        compare(target, image, ((image.width-w)/2, (image.height-h)/2, w, h))
