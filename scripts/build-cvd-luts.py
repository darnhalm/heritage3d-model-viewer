#!/usr/bin/env python3
"""
build_cvd_luts.py — LUTs for colour vision deficiency (CVD): correction (spectral-shift
daltonization) and simulation, in the formats HERITAGE3D Viewer reads.

    python3 scripts/build-cvd-luts.py OUT_DIR [--correction-only]

Simulation (what a viewer with the deficiency sees), as recommended by DaltonLens:
  * protan/deutan, severity < 1 — Machado, Oliveira & Fernandes (2009);
  * protanopia/deuteranopia      — Viénot, Brettel & Mollon (1999);
  * tritan                        — Brettel, Viénot & Mollon (1997).

Correction — Kotera-inspired perceptual spectral-shift daltonization (Kotera 2012;
Fidaner et al. 2005 error-redistribution family):
  1. Compute the exact physiologically lost perceptual vector in CIELAB:
         dLab = Lab(c) - Lab(simulate_cvd(c, deficiency, severity))
     Because simulate_cvd() is distinct for each of the 6 variants (protan/deutan/tritan ×
     anomaly/anopia) and leaves the neutral grey axis invariant, dLab is physiologically
     specific to each deficiency and identically zero on all neutrals (black, greys, white).
  2. Redirect the lost opponent chromatic signal into BOTH surviving perceptual dimensions:
       - protan / deutan: lost a* -> surviving blue-yellow axis (b*) + lightness (L*);
       - tritan:          lost b* -> surviving red-green axis (a*) + lightness (L*).
     For anomalous trichromacy (severity < 1), also boost the weakened residual cone axis
     (k_self) so residual chromatic sensitivity is restored alongside the spectral shift.

Outputs per variant:
  * <name>-16.png — 256×16 horizontal strip (16³, Unreal layout, sRGB). This is the size the
    PlayCanvas compose pass (CameraFrame colorLUT) samples, so it is the one to use.
  * <name>-33.cube — 33³ Adobe/IRIDAS cube, display sRGB in and out, for Photoshop, DaVinci
    Resolve, OBS and similar tools.

Simulation matrices match DaltonLens-Python (MIT, commit 3cba5e6):
https://github.com/DaltonLens/DaltonLens-Python
"""
import argparse
import os
import sys

import numpy as np
from PIL import Image

# Exact DaltonLens-Python (MIT) linear-RGB simulation matrices, row-normalized so D65
# neutral greys map to exact neutrals (error < 1e-15).
def _rownorm(m):
    m = np.array(m, dtype=np.float64)
    return m / m.sum(axis=1, keepdims=True)


M_MACHADO_PROTAN_06 = _rownorm([
    [0.385450, 0.769005, -0.154455],
    [0.100526, 0.829802, 0.069673],
    [-0.007442, -0.022190, 1.029632],
])

M_MACHADO_DEUTAN_06 = _rownorm([
    [0.498864, 0.674741, -0.173604],
    [0.205199, 0.754872, 0.039929],
    [-0.011131, 0.030969, 0.980162],
])

M_VIENOT_PROTAN = _rownorm([
    [0.1123828, 0.8876173, 0.0],
    [0.1123828, 0.8876173, 0.0],
    [0.0040058, -0.0040058, 1.0],
])

M_VIENOT_DEUTAN = _rownorm([
    [0.2927502, 0.7072500, 0.0],
    [0.2927502, 0.7072500, 0.0],
    [-0.0223366, 0.0223366, 1.0],
])

M_BRETTEL_TRITAN_P1 = _rownorm([
    [1.0127685, 0.1354847, -0.1482479],
    [-0.0124286, 0.8681206, 0.1443031],
    [0.0758651, 0.8050030, 0.1191625],
])

M_BRETTEL_TRITAN_P2 = _rownorm([
    [0.9368355, 0.1897844, -0.1265799],
    [0.0614838, 0.8152658, 0.1232117],
    [-0.3753023, 1.1276330, 0.2479062],
])

BRETTEL_TRITAN_SEP = np.array([0.7923549, -0.5666134, -0.2261038], dtype=np.float64)

# sRGB (D65) <-> CIELAB
M_XYZ = np.array([
    [0.4124, 0.3576, 0.1805],
    [0.2126, 0.7152, 0.0722],
    [0.0193, 0.1192, 0.9505],
], dtype=np.float64)
M_RGB = np.linalg.inv(M_XYZ)
WHITE = np.array([0.95047, 1.0, 1.08883], dtype=np.float64)


def srgb_to_linear(srgb):
    srgb = np.clip(srgb, 0.0, 1.0)
    return np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(lin):
    lin = np.clip(lin, 0.0, 1.0)
    return np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * (lin ** (1.0 / 2.4)) - 0.055)


def lab_from_linear(lin):
    x = (np.clip(lin, 0.0, 1.0) @ M_XYZ.T) / WHITE
    f = np.where(x > 0.008856, np.cbrt(np.maximum(x, 0.0)), 7.787 * x + 16.0 / 116.0)
    return np.stack([
        116.0 * f[:, 1] - 16.0,
        500.0 * (f[:, 0] - f[:, 1]),
        200.0 * (f[:, 1] - f[:, 2]),
    ], axis=-1)


def linear_from_lab(lab):
    fy = (lab[:, 0] + 16.0) / 116.0
    f = np.stack([fy + lab[:, 1] / 500.0, fy, fy - lab[:, 2] / 200.0], axis=-1)
    x = np.where(f > 0.206893, f ** 3, (f - 16.0 / 116.0) / 7.787)
    return np.clip((x * WHITE) @ M_RGB.T, 0.0, 1.0)


# Variant specification:
#   stem, deficiency, severity, (k_self, k_hue, k_lum), Russian title
#
# Parameter rationale (physiologically distinct for all 6 profiles):
# - protan: L-cone loss strongly darkens long-wavelength red already, so we use moderate
#   lightness coding (k_lum) paired with strong blue-yellow spectral shift (k_hue) to push
#   red toward readable cool violet-blue and green toward warm yellow-green without crushing
#   reds into black.
# - deutan: M-cone loss collapses red and green to similar mid-olive luminance, so we combine
#   strong blue-yellow spectral shift (k_hue) with stronger lightness separation (k_lum).
# - tritan: S-cone loss collapses blue/green into teal and yellow/pink; shifting lost b*
#   into surviving red-green (a*) + lightness (L*) separates blue (magenta/violet) from
#   green (vivid emerald-cyan) while preserving neutral greys.
# - Anomalous trichromacy (severity=0.6) additionally restores residual cone contrast via
#   k_self > 0 along the attenuated axis.
VARIANTS = [
    ('protanomaly',   'protan', 0.6, (0.45, -0.45, -0.14), 'Протаномалия (слабое восприятие красного)'),
    ('protanopia',    'protan', 1.0, (0.00, -0.60, -0.24), 'Протанопия (нет восприятия красного)'),
    ('deuteranomaly', 'deutan', 0.6, (0.45, -0.50, -0.22), 'Дейтераномалия (слабое восприятие зелёного)'),
    ('deuteranopia',  'deutan', 1.0, (0.00, -0.68, -0.35), 'Дейтеранопия (нет восприятия зелёного)'),
    ('tritanomaly',   'tritan', 0.6, (0.35, -0.42,  0.16), 'Тританомалия (слабое восприятие синего)'),
    ('tritanopia',    'tritan', 1.0, (0.00, -0.58,  0.22), 'Тританопия (нет восприятия синего)'),
]


def simulate_lin(lin, deficiency, severity):
    lin = np.asarray(lin, dtype=np.float64)
    if deficiency == 'protan':
        m = M_VIENOT_PROTAN if severity >= 1.0 else M_MACHADO_PROTAN_06
        return np.clip(lin @ m.T, 0.0, 1.0)
    if deficiency == 'deutan':
        m = M_VIENOT_DEUTAN if severity >= 1.0 else M_MACHADO_DEUTAN_06
        return np.clip(lin @ m.T, 0.0, 1.0)
    dot = lin @ BRETTEL_TRITAN_SEP
    sim1 = np.where((dot >= 0.0)[:, None], lin @ M_BRETTEL_TRITAN_P1.T, lin @ M_BRETTEL_TRITAN_P2.T)
    return np.clip(lin * (1.0 - severity) + sim1 * severity, 0.0, 1.0)


def correct_lin(lin, deficiency, severity, params):
    """Perceptual spectral-shift daltonization (Kotera 2012 / LMS error-redistribution).

    Measures the exact lost perceptual error dLab = Lab(c) - Lab(simulate_lin(c)) for the
    target deficiency and severity, then projects the lost opponent component into both
    surviving perceptual dimensions (surviving hue axis + lightness), plus residual cone
    restoration (k_self) for anomalous trichromacy. Neutral greys have dLab == 0 identically.
    """
    k_self, k_hue, k_lum = params
    sim = simulate_lin(lin, deficiency, severity)
    lab = lab_from_linear(lin)
    dlab = lab - lab_from_linear(sim)
    out = lab.copy()
    if deficiency in ('protan', 'deutan'):
        sig = dlab[:, 1]
        out[:, 0] = lab[:, 0] + k_lum * sig
        out[:, 1] = lab[:, 1] + k_self * sig
        out[:, 2] = lab[:, 2] + k_hue * sig
    else:
        sig = dlab[:, 2]
        out[:, 0] = lab[:, 0] + k_lum * sig
        out[:, 1] = lab[:, 1] + k_hue * sig
        out[:, 2] = lab[:, 2] + k_self * sig
    return linear_from_lab(out)


def grid(n):
    v = np.linspace(0.0, 1.0, n)
    b, g, r = np.meshgrid(v, v, v, indexing='ij')      # red fastest, then green, then blue
    return np.stack([r, g, b], axis=-1).reshape(-1, 3)


def apply_srgb(srgb, fn):
    lin = srgb_to_linear(srgb)
    return np.clip(linear_to_srgb(fn(lin)), 0.0, 1.0)


def apply_strip_nodes(srgb, fn):
    """Strip nodes for the PlayCanvas compose pass, which looks the table up at pow(linear, 1/2.2),
    not at the sRGB curve: node i/15 therefore stands for linear (i/15)^2.2. Placing the nodes
    where the engine samples them cuts the error of a neutral strip from ~9 to ~3 levels."""
    return np.clip(linear_to_srgb(fn(srgb ** 2.2)), 0.0, 1.0)


def write_strip(path, values, n=16):
    """values: n³ RGB in grid order (red fastest). Strip: x = b·n + r, y = g (top row g = 0)."""
    cube = values.reshape(n, n, n, 3)                  # [b, g, r]
    strip = np.zeros((n, n * n, 3))
    for b in range(n):
        strip[:, b * n:(b + 1) * n] = cube[b]          # rows g, columns r
    Image.fromarray(np.round(strip * 255).astype(np.uint8)).save(path, optimize=True)


def write_cube(path, title, values, n):
    with open(path, 'w', newline='\n') as f:
        f.write(f'TITLE "{title}"\n# HERITAGE3D colour vision LUT. Input and output: display sRGB.\n')
        f.write(f'LUT_3D_SIZE {n}\nDOMAIN_MIN 0.0 0.0 0.0\nDOMAIN_MAX 1.0 1.0 1.0\n')
        for r, g, b in values:
            f.write(f'{r:.6f} {g:.6f} {b:.6f}\n')


def main(argv):
    parser = argparse.ArgumentParser(description='Generate HERITAGE3D CVD LUTs.')
    parser.add_argument('out', nargs='?', default='luts/color-vision', help='Output directory')
    parser.add_argument('--correction-only', action='store_true', help='Only regenerate correction LUTs')
    parser.add_argument('--sync-static', default=None, help='Copy correction 16^3 PNGs to static dir')
    args = parser.parse_args(argv)

    os.makedirs(os.path.join(args.out, 'correction'), exist_ok=True)
    if not args.correction_only:
        os.makedirs(os.path.join(args.out, 'simulation'), exist_ok=True)

    g16 = grid(16)
    g33 = grid(33)

    for stem, d, s, params, title in VARIANTS:
        c_fn = lambda lin, d=d, s=s, params=params: correct_lin(lin, d, s, params)
        c_png = os.path.join(args.out, 'correction', f'correction-{stem}-16.png')
        c_cube = os.path.join(args.out, 'correction', f'correction-{stem}-33.cube')
        write_strip(c_png, apply_strip_nodes(g16, c_fn))
        write_cube(c_cube, f'{title} — коррекция', apply_srgb(g33, c_fn), 33)

        if args.sync_static:
            os.makedirs(args.sync_static, exist_ok=True)
            dst = os.path.join(args.sync_static, f'cvd-correction-{stem}.png')
            with open(c_png, 'rb') as src_f, open(dst, 'wb') as dst_f:
                dst_f.write(src_f.read())

        if not args.correction_only:
            s_fn = lambda lin, d=d, s=s: simulate_lin(lin, d, s)
            write_strip(
                os.path.join(args.out, 'simulation', f'simulation-{stem}-16.png'),
                apply_strip_nodes(g16, s_fn),
            )
            write_cube(
                os.path.join(args.out, 'simulation', f'simulation-{stem}-33.cube'),
                f'{title} — симуляция',
                apply_srgb(g33, s_fn),
                33,
            )

    if not args.correction_only:
        # Achromatopsia cannot be corrected: simulation only (relative luminance, Rec. 709).
        lum = lambda lin: np.repeat((lin @ np.array([0.2126, 0.7152, 0.0722]))[:, None], 3, axis=1)
        write_strip(
            os.path.join(args.out, 'simulation', 'simulation-achromatopsia-16.png'),
            apply_strip_nodes(g16, lum),
        )
        write_cube(
            os.path.join(args.out, 'simulation', 'simulation-achromatopsia-33.cube'),
            'Ахроматопсия — симуляция',
            apply_srgb(g33, lum),
            33,
        )
        write_strip(os.path.join(args.out, 'neutral-16.png'), apply_strip_nodes(g16, lambda lin: lin))


if __name__ == '__main__':
    main(sys.argv[1:])
