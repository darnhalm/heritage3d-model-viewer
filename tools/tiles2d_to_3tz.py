"""Local 2D 3TZ experiment. RGB8, in-memory pyramid; no cloud operations."""
import argparse
import hashlib
import io
import json
import struct
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms, ImageDraw

SRGB = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB'))
B = 4


def chart(path):
    w, h = 4096, 2816
    im = Image.new('RGB', (w, h), 'white')
    d = ImageDraw.Draw(im)
    for x in range(w):
        v = round(255*x/(w-1))
        d.line((x, 0, x, 399), (v,)*3)
        d.line((x, 400, x, 799), (v//6,)*3)
        d.line((x, 800, x, 1199), (v, 255-v, 128))
        if x % 2 == 0:
            d.line((x, 1200, x, 1599), 'black')
    for y in range(1600, 2000, 2):
        d.line((0, y, w-1, y), 'black')
    for i in range(24):
        x, y = (i % 8)*512, 2000+(i//8)*272
        d.rectangle((x, y, x+511, y+271), ((i*47)%256, (i*71)%256, (i*109)%256))
    for x in range(0, w, 512):
        d.line((x-128, 0, x+128, h-1), 'white', 5)
        d.line((x-128, 0, x+128, h-1), 'black', 1)
    for y in range(0, h, 512):
        for x in range(0, w, 512):
            d.text((x+10, y+110), f'{x}, {y}', fill='white', stroke_width=2, stroke_fill='black', font_size=28)
    for x in range(1792, 2304):
        d.line((x, 1024, x, 1199), (255*(x%2),)*3)
    for y in range(1024, 1200, 2):
        d.line((1792, y, 2303, y), 'black')
    d.text((35, 30), 'TOP LEFT   /   HERITAGE 2D   /   4096 x 2816', fill='white', font_size=64)
    im.save(path, icc_profile=SRGB.tobytes())


def pyramid(im):
    levels = [im]
    while max(im.size) > 256:
        channels = []
        for c in im.split():
            a = np.asarray(c, dtype=np.float32)/255
            a = np.where(a <= .04045, a/12.92, ((a+.055)/1.055)**2.4)
            a = np.pad(a, ((0, im.height%2), (0, im.width%2)), mode='edge')
            a = a.reshape(a.shape[0]//2, 2, a.shape[1]//2, 2).mean(axis=(1, 3))
            a = np.where(a <= .0031308, 12.92*a, 1.055*a**(1/2.4)-.055)
            channels.append(Image.fromarray(np.rint(a*255).astype('uint8')))
        im = Image.merge('RGB', channels)
        levels.append(im)
    return levels


def encode(obj):
    return json.dumps(obj, separators=(',', ':')).encode()


def glb(image, rect, xy):
    x, y, r, b = rect
    l, t, u, v = max(0, x-B), max(0, y-B), min(image.width, r+B), min(image.height, b+B)
    data = io.BytesIO()
    image.crop((l, t, u, v)).save(data, 'WEBP', quality=95, method=5)
    left, top, right, bottom = xy
    s0, s1 = (x-l)/(u-l), (r-l)/(u-l)
    t0, t1 = (y-t)/(v-t), (b-t)/(v-t)
    vertices = struct.pack('<20f6H', left, top, 0, left, bottom, 0, right, bottom, 0, right, top, 0,
                           s0, t0, s0, t1, s1, t1, s1, t0, 0, 1, 2, 0, 2, 3)
    binary = vertices + data.getvalue()
    unlit, webp = 'KHR_materials_unlit', 'EXT_texture_webp'
    meta = dict(asset=dict(version='2.0'), extensionsUsed=[unlit, webp], extensionsRequired=[webp],
                scene=0, scenes=[dict(nodes=[0])], nodes=[dict(mesh=0)],
                meshes=[dict(primitives=[dict(attributes=dict(POSITION=0, TEXCOORD_0=1), indices=2, material=0)])],
                buffers=[dict(byteLength=len(binary))],
                bufferViews=[dict(buffer=0, byteOffset=o, byteLength=n) for o,n in
                             [(0,48), (48,32), (80,12), (92,len(binary)-92)]],
                accessors=[dict(bufferView=0, componentType=5126, count=4, type='VEC3',
                                min=[left,bottom,0], max=[right,top,0]),
                           dict(bufferView=1, componentType=5126, count=4, type='VEC2'),
                           dict(bufferView=2, componentType=5123, count=6, type='SCALAR')],
                images=[dict(bufferView=3, mimeType='image/webp')],
                textures=[dict(sampler=0, extensions={webp:dict(source=0)})],
                samplers=[dict(wrapS=33071, wrapT=33071, magFilter=9728, minFilter=9987)],
                materials=[dict(doubleSided=True, extensions={unlit:{}},
                                pbrMetallicRoughness=dict(baseColorTexture=dict(index=0), metallicFactor=0))])
    js = encode(meta)
    js += b' '*(-len(js)%4)
    binary += bytes(-len(binary)%4)
    return (struct.pack('<4sIII4s', b'glTF', 2, 28+len(js)+len(binary), len(js), b'JSON') +
            js + struct.pack('<I4s', len(binary), b'BIN\0') + binary)


def pack(path, levels, size, gsd, color):
    w, h = levels[0].size
    eps = max(.001, .5*gsd)
    with zipfile.ZipFile(path, 'x', zipfile.ZIP_STORED) as z:
        pending = []
        def visit(k, x, y):
            im = levels[k]
            scale = 2**k
            r, b = min(x+size, im.width), min(y+size, im.height)
            left, right = (x*scale-w/2)*gsd, (min(w,r*scale)-w/2)*gsd
            top, bottom = (h/2-y*scale)*gsd, (h/2-min(h,b*scale))*gsd
            uri = f'tiles/{k}/{x//size}_{y//size}.glb'
            pending.append((uri, im, (x, y, r, b), (left, top, right, bottom)))
            # glTF Y-up becomes tileset Z-up, front faces -Y.
            box = [(left+right)/2,0,(top+bottom)/2, (right-left)/2,0,0, 0,eps,0, 0,0,(top-bottom)/2]
            tile = dict(boundingVolume=dict(box=box), content=dict(uri=uri),
                        geometricError=scale*gsd if k else 0, refine='REPLACE')
            if k:
                tile['children'] = [visit(k-1, i, j)
                    for j in range(2*y, min(2*b,levels[k-1].height),size)
                    for i in range(2*x, min(2*r,levels[k-1].width),size)]
            return tile
        root = visit(len(levels)-1, 0, 0)
        extras = dict(profile='heritage-2d', widthPx=w, heightPx=h, gsdMeters=gsd,
                      normal=[0,-1,0], up=[0,0,1], orientation='vertical', tileSize=size,
                      borderPx=B, color=color, converterVersion='0.1-test')
        z.writestr('tileset.json', encode(dict(asset=dict(version='1.1', extras=extras),
                                               geometricError=root['geometricError'], root=root)))
        for uri, im, rect, xy in pending:
            z.writestr(uri, glb(im, rect, xy))
        records = [hashlib.md5(a.filename.encode()).digest()+struct.pack('<Q',a.header_offset) for a in z.infolist()]
        records.sort(key=lambda rec: struct.unpack_from('<QQ', rec))
        z.writestr('@3dtilesIndex1@', b''.join(records))
    print(path, path.stat().st_size, 'bytes, tiles:', len(records)-1)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--input', type=Path)
    p.add_argument('--gsd', type=float, help='metres per pixel')
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    if args.input and not args.gsd:
        p.error('supply --gsd for a real scan')
    if args.gsd is not None and not 0 < args.gsd < float('inf'):
        p.error('expected positive finite GSD')
    args.out.mkdir(parents=True, exist_ok=False)
    source = args.input or args.out/'target.png'
    if not args.input:
        chart(source)
    im = Image.open(source)
    if im.mode != 'RGB' or not im.info.get('icc_profile'):
        p.error('this prototype requires RGB with embedded ICC')
    icc = ImageCms.ImageCmsProfile(io.BytesIO(im.info['icc_profile']))
    color = dict(source=ImageCms.getProfileName(icc).strip(), output='sRGB', intent='relative-colorimetric',
                 codec='webp', quality=95, synthetic=not bool(args.input))
    levels = pyramid(ImageCms.profileToProfile(im, icc, SRGB, renderingIntent=1, outputMode='RGB'))
    for size in (512, 1024):
        pack(args.out/f'heritage-2d-{size}.3tz', levels, size, args.gsd or .0001, color)
