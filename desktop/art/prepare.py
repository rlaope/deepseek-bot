"""
Turns the green-screen illustrations in this folder into the companion's runtime layers.

    /usr/bin/python3 art/prepare.py <base.png> <closed.png|-> <happy.png|-> <out dir> [--marks <file.json>] [--debug <dir>]

Run it from `desktop/` when the art changes:

    /usr/bin/python3 art/prepare.py art/base.png art/closed.png art/happy.png src/renderer/avatar

The pictures are the same illustration, 1024x1536 on flat #00FF00: eyes open, eyes closed (for the blink)
and closed in happy arcs with a wider smile (for the completion moment); `-` for a variant there is none of.
A variant is used only inside feathered regions around the eyes and the mouth, after its offset against
the base is measured and corrected.

Everything is measured from the pictures: the frame the panel shows (her bust, from above the ahoge to about
the waist), the face, and the parts that swing on their own (the ahoge, the fin ears, the bow at the collar)
with the point each hangs from. If a measurement fails (an eye not found, a variant that does not line up),
the script stops and says which. `--marks` takes a JSON file of hand marks in pixels of the 1024x1536 art,
for a picture where a measurement goes wrong: `frame` [left, top, right, bottom]; `ahoge` and `bow` as
{"box": [left, top, right, bottom], "root": [x, y]}; `ears` a list of two of those. What it names wins.

Needs Pillow and numpy, nothing else. It writes, all in that frame:

- body.webp     the character keyed out, with the irises taken out of the eyes (eye white in their place)
                and the brows taken off the skin, so both can be moved
- iris.webp     the two irises with their highlights, extended under the lids so a moved iris shows no gap
- brows.webp    the two brows, where they show on the skin
- closed.webp   the closed eyes of the blink variant, feathered, everything else transparent
- happy.webp    the happy eyes and smile of the third variant, feathered
- eyes.png      R: the eye openings; G, B: signed distance below the upper lid line and above the lower one
                (0.5 on the line, 1/128 per pixel)
- sway.png      R: hair sway weight (the long hair below the chin, heavier toward the tips); G: unused;
                B: how far the upper lid travels to close, per column (1/128 per pixel)
- rig.json      the landmarks and the parts, in pixels of the frame
"""
import json
import os
import sys
from collections import deque

import numpy as np
from PIL import Image, ImageFilter

# The frame: the 1024x1536 art moved by OFFSET into a FRAME-sized picture, both set from the frame that
# frame_of measures on the base picture (or the `frame` hand mark).
FRAME = (1024, 1536)
OFFSET = (0, 0)
GREEN = np.array([4.0, 250.0, 12.0])


def fail(message):
    sys.stderr.write('prepare: %s\n' % message)
    sys.exit(1)


def load(path, whole=False):
    im = Image.open(path).convert('RGB')
    if im.size != (1024, 1536):
        fail('%s is %dx%d, not 1024x1536' % (path, im.size[0], im.size[1]))
    art = np.asarray(im).astype(np.float32)
    out = np.empty((FRAME[1], FRAME[0], 3), np.float32)
    out[:] = GREEN
    ox, oy = OFFSET
    sy0, sy1 = max(0, -oy), min(1536, FRAME[1] - oy)
    sx0, sx1 = max(0, -ox), min(1024, FRAME[0] - ox)
    out[sy0 + oy:sy1 + oy, sx0 + ox:sx1 + ox] = art[sy0:sy1, sx0:sx1]
    if whole:
        return out
    # The frame cuts her at the waist on purpose; above that, nothing of her may be cut off.
    k = art[..., 1] - np.maximum(art[..., 0], art[..., 2])
    ys, xs = np.nonzero(k[:sy1] < 150)
    if ys.min() + oy < 8 or xs.min() + ox < 4 or xs.max() + ox > FRAME[0] - 4:
        fail('%s: her head or ears do not fit inside the frame' % path)
    return out


def at(x, y):
    """A point of the 1024x1536 art, in the frame."""
    return [float(x) + OFFSET[0], float(y) + OFFSET[1]]


# ---------------------------------------------------------------- small image tools (numpy only)

def blur(a, radius):
    if radius <= 0:
        return a
    im = Image.fromarray(np.clip(a * 255.0, 0, 255).astype(np.uint8))
    return np.asarray(im.filter(ImageFilter.GaussianBlur(radius))).astype(np.float32) / 255.0


def dilate(mask, r):
    im = Image.fromarray((mask * 255).astype(np.uint8))
    return np.asarray(im.filter(ImageFilter.MaxFilter(2 * r + 1))) > 127


def erode(mask, r):
    im = Image.fromarray((mask * 255).astype(np.uint8))
    return np.asarray(im.filter(ImageFilter.MinFilter(2 * r + 1))) > 127


def components(mask):
    """Connected components (4-neighbour), largest first, as lists of (ys, xs) arrays."""
    seen = np.zeros(mask.shape, bool)
    h, w = mask.shape
    out = []
    for y0, x0 in zip(*np.nonzero(mask)):
        if seen[y0, x0]:
            continue
        ys, xs = [], []
        queue = deque([(y0, x0)])
        seen[y0, x0] = True
        while queue:
            y, x = queue.popleft()
            ys.append(y)
            xs.append(x)
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    queue.append((ny, nx))
        out.append((np.array(ys), np.array(xs)))
    out.sort(key=lambda c: -len(c[0]))
    return out


def fill_holes(mask):
    """Everything not reachable from the border through False pixels becomes True."""
    outside = np.zeros(mask.shape, bool)
    h, w = mask.shape
    queue = deque()
    for y in range(h):
        for x in (0, w - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                queue.append((y, x))
    for x in range(w):
        for y in (0, h - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                queue.append((y, x))
    while queue:
        y, x = queue.popleft()
        for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
            if 0 <= ny < h and 0 <= nx < w and not mask[ny, nx] and not outside[ny, nx]:
                outside[ny, nx] = True
                queue.append((ny, nx))
    return ~outside


def diffuse_fill(rgb, hole, source, iterations=400):
    """Fill `hole` pixels by repeated averaging, taking values only from `source` pixels and filled ones."""
    out = rgb.copy()
    known = source & ~hole
    weight = known.astype(np.float32)
    acc = out * weight[..., None]
    for _ in range(iterations):
        s = np.zeros_like(acc)
        n = np.zeros_like(weight)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            s += np.roll(acc, (dy, dx), (0, 1))
            n += np.roll(weight, (dy, dx), (0, 1))
        update = hole & (n > 0)
        out[update] = s[update] / n[update][:, None]
        acc[update] = out[update]
        weight[update] = 1.0
    return out


# ---------------------------------------------------------------- keying

def key(rgb):
    """Alpha from how much greener than red and blue a pixel is; colour unmixed from the green; spill removed."""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    k = g - np.maximum(r, b)
    lo, hi = -20.0, 226.0
    alpha = 1.0 - np.clip((k - lo) / (hi - lo), 0.0, 1.0)
    alpha[alpha < 0.03] = 0.0
    a = np.maximum(alpha, 1e-3)[..., None]
    fg = (rgb - (1.0 - a) * GREEN) / a
    fg = np.clip(fg, 0.0, 255.0)
    # Near the edge, green above red and blue is spill from the screen. Inside, a pale cyan is the art's own.
    edge = dilate(alpha < 0.99, 4)
    fg[..., 1] = np.where(edge, np.minimum(fg[..., 1], np.maximum(fg[..., 0], fg[..., 2])), fg[..., 1])
    # Faint edges carry little colour information: pull them toward the dark navy of the outline.
    faint = np.clip((0.4 - alpha) / 0.4, 0.0, 1.0)[..., None]
    fg = fg * (1.0 - faint * 0.7) + np.array([38.0, 42.0, 78.0]) * faint * 0.7
    return fg / 255.0, alpha


def measure_offset(base, variant, window, exclude):
    """The whole-pixel shift that best lines a variant up with the base, inside a window and outside what it changes."""
    x0, y0, x1, y1 = window
    bl = base.mean(2)[y0:y1, x0:x1]
    vl = variant.mean(2)
    keep = ~exclude[y0:y1, x0:x1]
    best = None
    for dy in range(-8, 9):
        for dx in range(-8, 9):
            patch = vl[y0 + dy:y1 + dy, x0 + dx:x1 + dx]
            err = np.abs(patch - bl)[keep].mean()
            if best is None or err < best[0]:
                best = (err, dx, dy)
    return best


def shift(a, dx, dy):
    return np.roll(a, (-dy, -dx), (0, 1))


# ---------------------------------------------------------------- measuring the face

def skin_of(rgb):
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    return (r > 195) & (g > 150) & (r - b > 10) & (r >= g)


def measure(rgb):
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    skin = skin_of(rgb)
    # The face is the largest patch of skin in the frame (the hands, if any show, are far smaller).
    parts = components(skin)
    if not parts:
        fail('no face found')
    ys, xs = parts[0]
    face = np.zeros(skin.shape, bool)
    face[ys, xs] = True
    top, bottom, left, right = int(ys.min()), int(ys.max()), int(xs.min()), int(xs.max())

    # The irises: blue, in the face's box, each one a round blob (the fringe's strands are long ones).
    height = bottom - top
    band = np.zeros(skin.shape, bool)
    band[top + int(0.1 * height):top + int(0.8 * height), left:right] = True
    # Saturated blue: the eye white's lavender shadow is blue-ish too, but pale.
    blue = (b - r > 0.3 * b) & (b > 50) & band & ~skin
    found = []
    for cys, cxs in components(blue)[:12]:
        w = cxs.max() - cxs.min() + 1
        h = cys.max() - cys.min() + 1
        fill = len(cys) / (np.pi * w * h / 4.0)
        if len(cys) > 1500 and 0.85 < h / float(w) < 1.9 and fill > 0.6:
            found.append((cys, cxs))
    found = found[:2]
    if len(found) < 2:
        fail('two irises not found in the face (found %d)' % len(found))
    found.sort(key=lambda c: c[1].mean())
    eyes = []
    for ys, xs in found:
        iris = np.zeros(skin.shape, bool)
        iris[ys, xs] = True
        # The iris as drawn: its blue, closed over small gaps, with the highlights inside it (a highlight
        # that reaches the edge counts if it lies well inside the iris's ellipse).
        blob = fill_holes(erode(dilate(iris, 3), 3))
        inner = erode(ellipse_of(blob), 4)
        visible = fill_holes(blob | (inner & (rgb.mean(2) > 170)))
        # Filled across each row and down each column: a highlight that cuts into the iris's edge leaves no notch.
        visible = convex_rows_cols(fill_holes(erode(dilate(visible, 2), 2)))
        # Under the lids the iris goes on: its ellipse is added where the lids hide it.
        ellipse = visible | ellipse_of(visible, grow=1.0)
        iy, ix = np.nonzero(ellipse)
        x0, y0, x1, y1 = ix.min() - 70, iy.min() - 45, ix.max() + 70, iy.max() + 30
        sub = rgb[y0:y1, x0:x1]
        sr, sb = sub[..., 0], sub[..., 2]
        # Eye white: bright and not pink (skin is redder than it is blue).
        white = (sub.mean(2) > 150) & (sr - sb < 12)
        seed = visible[y0:y1, x0:x1]
        opening = np.zeros(seed.shape, bool)
        for cys, cxs in components(white | seed):
            if seed[cys, cxs].any():
                opening[cys, cxs] = True
        opening = fill_holes(erode(dilate(opening, 2), 2))
        full = np.zeros(skin.shape, bool)
        full[y0:y1, x0:x1] = opening
        eyes.append({'iris': ellipse, 'visible': visible & full, 'opening': full})
    return {'face': face, 'top': top, 'bottom': bottom, 'left': left, 'right': right, 'eyes': eyes}


def convex_rows_cols(mask):
    out = mask.copy()
    for y in np.nonzero(mask.any(1))[0]:
        xs = np.nonzero(mask[y])[0]
        out[y, xs.min():xs.max() + 1] = True
    for x in np.nonzero(out.any(0))[0]:
        ys = np.nonzero(out[:, x])[0]
        out[ys.min():ys.max() + 1, x] = True
    return out


def ellipse_of(mask, grow=0.0):
    """The ellipse with the same centre and second moments as a mask, grown by some pixels."""
    ys, xs = np.nonzero(mask)
    cy, cx = ys.mean(), xs.mean()
    cov = np.cov(np.stack([xs - cx, ys - cy]))
    vals, vecs = np.linalg.eigh(cov)
    radii = 2.0 * np.sqrt(vals) + grow
    yy, xx = np.mgrid[0:mask.shape[0], 0:mask.shape[1]]
    d = np.stack([xx - cx, yy - cy], -1) @ vecs
    return (d[..., 0] / radii[0]) ** 2 + (d[..., 1] / radii[1]) ** 2 <= 1.0


def smoothstep(a, b, v):
    t = np.clip((v - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def vertical_runs(mask, length):
    """Pixels that belong to a vertical run of at least `length` set pixels (an opening with a vertical line)."""
    h = mask.shape[0]
    core = mask.copy()
    for k in range(1, length):
        core[:h - k] &= mask[k:]
        core[h - k:] = False
    out = core.copy()
    for k in range(1, length):
        out[k:] |= core[:h - k]
    return out


def columns(mask, x0, x1, reduce):
    """Per column x0..x1-1 of a mask, the first (min) or last (max) set row; -1 where none."""
    out = np.full(x1 - x0, -1, np.int64)
    for i, x in enumerate(range(x0, x1)):
        ys = np.nonzero(mask[:, x])[0]
        if len(ys):
            out[i] = ys.min() if reduce == 'min' else ys.max()
    return out


def fill_gaps(values):
    """Missing (-1) entries take the nearest valid neighbour's value."""
    v = values.astype(np.float64)
    valid = np.nonzero(values >= 0)[0]
    if not len(valid):
        fail('a column profile is empty')
    idx = np.arange(len(v))
    return np.interp(idx, valid, v[valid])


def smooth1d(v, n):
    k = np.ones(n) / n
    pad = np.concatenate([np.full(n, v[0]), v, np.full(n, v[-1])])
    return np.convolve(pad, k, 'same')[n:-n]


def ridges(lum):
    """How much darker a pixel is than both its neighbours 3 to 5 rows above and below (a thin level line),
    and the same across columns (a thin upright line)."""
    level = np.zeros_like(lum)
    upright = np.zeros_like(lum)
    for d in (3, 4, 5):
        level = np.maximum(level, np.minimum(np.roll(lum, d, 0), np.roll(lum, -d, 0)) - lum)
        upright = np.maximum(upright, np.minimum(np.roll(lum, d, 1), np.roll(lum, -d, 1)) - lum)
    return level, upright


def brows_of(rgb, eyes):
    """Each brow as a curve: the level thin dark line on the skin in a band above the eye."""
    lum = rgb.mean(2)
    level, upright = ridges(lum)
    skin = dilate(skin_of(rgb), 4)
    out = []
    for e in eyes:
        ox0, oy0, ox1, oy1 = e['open_box']
        y0, y1, x0, x1 = oy0 - 110, oy0 - 18, ox0 - 40, ox1 + 40
        ys, xs = np.nonzero((level[y0:y1, x0:x1] > 10) & (upright[y0:y1, x0:x1] < 6) & skin[y0:y1, x0:x1])
        ys, xs = ys + y0, xs + x0
        # Start from the strongest line on the skin.
        wts = level[ys, xs]
        if len(xs) < 30:
            fail('a brow was not found above the eye at x %d' % ((ox0 + ox1) // 2))
        # A straight line first, kept to the points near it, then a gentle curve through those.
        order = np.argsort(-wts)[:max(30, len(wts) // 3)]
        coef = np.polyfit(xs[order], ys[order], 1, w=wts[order])
        for deg in (1, 1, 1, 2, 2):
            keep = np.abs(np.polyval(coef, xs) - ys) < (2.5 if deg == 2 else 4.0)
            if keep.sum() < 20:
                fail('a brow was not found above the eye at x %d' % ((ox0 + ox1) // 2))
            fit = np.polyfit(xs[keep], ys[keep], deg, w=wts[keep])
            if deg == 2 and abs(fit[0]) > 0.003:
                break
            coef = fit if deg == 2 else np.concatenate([[0.0], fit])
        # In this style the brow shows through the fringe: follow the line out across the hair too.
        ays, axs = np.nonzero((level[y0:y1, x0:x1] > 8) & (upright[y0:y1, x0:x1] < 6))
        ays, axs = ays + y0, axs + x0
        awts = level[ays, axs]
        for _ in range(5):
            near = np.abs(np.polyval(coef, axs) - ays) < 4.0
            fit = np.polyfit(axs[near], ays[near], 2, w=awts[near])
            if abs(fit[0]) > 0.006:
                break
            coef = fit
        keep = np.abs(np.polyval(coef, axs) - ays) < 2.5
        kx = np.sort(axs[keep])
        # Its extent: the run of the line's points without a long gap.
        gaps = np.nonzero(np.diff(kx) > 14)[0]
        runs = np.split(kx, gaps + 1)
        run = max(runs, key=len)
        out.append({'coef': coef, 'x0': int(run.min()), 'x1': int(run.max())})
    return out


def brow_layer(fg, brows):
    """Lift each brow off the skin: the skin under it is interpolated down each column, and the brow is what
    is darker than that. Where hair covers the brow, the hair stays and nothing is lifted."""
    h, w = fg.shape[:2]
    clean = fg.copy()
    rgb = np.zeros((h, w, 3), np.float32)
    alpha = np.zeros((h, w), np.float32)
    half = 3

    def skinlike(c):
        return c[0] - c[2] > 0.04 and c.mean() > 0.62

    def hairlike(c):
        return c[2] - c[0] > 0.08

    ink = []
    for b in brows:
        b['cols'] = []
        for x in range(b['x0'] - 4, b['x1'] + 5):
            yc = float(np.polyval(b['coef'], x))
            ya, yb = int(np.floor(yc - half - 2)), int(np.ceil(yc + half + 2))
            above, below = fg[ya, x], fg[yb, x]
            b['cols'].append(x)
            on_skin = skinlike(below)
            for y in range(ya + 1, yb):
                if on_skin and hairlike(fg[y, x]):
                    continue
                # On the skin under a fringe the brow runs along the hair's edge: the skin below is carried up
                # to it. Across the hair (the brow showing through it) the strands are carried down each column.
                t = (y - ya) / float(yb - ya) if (skinlike(above) or not on_skin) else 1.0
                clean[y, x] = above * (1 - t) + below * t
            ink.append(fg[int(round(yc)), x])
    if not ink:
        fail('no brow shows on the skin')
    ink = np.array(ink)
    dark = ink[np.argsort(ink.mean(1))[:max(5, len(ink) // 6)]].mean(0)
    for b in brows:
        for x in b['cols']:
            yc = float(np.polyval(b['coef'], x))
            end = min(x - b['x0'], b['x1'] - x)
            taper = np.clip((end + 4) / 14.0, 0, 1)
            on_skin = skinlike(fg[int(yc + half + 2), x])
            for y in range(int(yc - half - 2), int(yc + half + 3)):
                if on_skin and hairlike(fg[y, x]):
                    continue
                bg = clean[y, x]
                d = bg - dark
                denom = float((d * d).sum())
                if denom < 1e-4:
                    continue
                # Only the line itself: a hair's edge running beside it is not brow.
                near = 1.0 - smoothstep(1.6, 3.2, abs(y - yc))
                a = np.clip(float(((bg - fg[y, x]) * d).sum()) / denom, 0, 1) * taper * near
                alpha[y, x] = a if on_skin else min(a, 0.6)
                rgb[y, x] = dark
    return clean, rgb, alpha


def mouth_of(rgb, face_cx, eye_bottom, chin):
    lum = rgb.mean(2)
    local = blur(lum / 255.0, 10) * 255.0 - lum
    band = np.zeros(lum.shape, bool)
    span = chin - eye_bottom
    band[int(eye_bottom + 0.2 * span):int(eye_bottom + 0.8 * span), int(face_cx - 90):int(face_cx + 90)] = True
    # A wide, thin line, the one nearest the middle of the face (the blush's hatching is beside it).
    parts = [c for c in components((local > 7) & band) if c[1].max() - c[1].min() > 20 and (c[1].max() - c[1].min()) > 2.5 * (c[0].max() - c[0].min())]
    if not parts:
        fail('the mouth was not found')
    ys, xs = min(parts, key=lambda c: abs(c[1].mean() - face_cx))
    left, right = xs.min(), xs.max()
    return {'x': float(xs.mean()), 'y': float(ys.mean()), 'left': [float(left), float(ys[xs <= left + 2].mean())],
            'right': [float(right), float(ys[xs >= right - 2].mean())]}


def eye_white_plate(fg, opening, hole):
    """Eye white where the iris was: each row interpolated between the clean white on its left and right,
    smoothed, then shaded under the upper lid."""
    out = fg.copy()
    lum = fg.mean(2)
    known_mask = opening & ~dilate(hole, 1) & (lum > 0.65)
    ys = np.nonzero(hole.any(1))[0]
    rows = {}
    for y in ys:
        known = np.nonzero(known_mask[y])[0]
        if len(known) < 2:
            continue
        missing = np.nonzero(hole[y])[0]
        for c in range(3):
            out[y, missing, c] = np.interp(missing, known, fg[y, known, c])
        rows[y] = True
    if not rows:
        fail('no eye white found beside an iris')
    done = np.array(sorted(rows))
    for y in ys:
        if y in rows:
            continue
        near = done[np.argmin(np.abs(done - y))]
        missing = np.nonzero(hole[y])[0]
        out[y, missing] = out[near, missing]
    soft = np.stack([blur(out[..., c], 3.0) for c in range(3)], -1)
    out[hole] = soft[hole]
    # A soft shadow under the upper lid, as the art has beside the iris.
    x0, x1 = np.nonzero(opening.any(0))[0][[0, -1]]
    top = fill_gaps(columns(opening, x0, x1 + 1, 'min'))
    yy = np.arange(fg.shape[0], dtype=np.float32)[:, None]
    depth = yy - top[None, :]
    shade = 0.2 * np.exp(-np.clip(depth, 0, None) / 9.0)
    tint = np.array([0.70, 0.74, 0.88], np.float32)
    region = out[:, x0:x1 + 1]
    m = hole[:, x0:x1 + 1][..., None]
    shaded = region * (1 - shade[..., None]) + tint * shade[..., None]
    out[:, x0:x1 + 1] = np.where(m, shaded, region)
    return out


def save_rgba(path, rgb, alpha):
    data = np.dstack([np.clip(rgb, 0, 1), np.clip(alpha, 0, 1)])
    Image.fromarray((data * 255.0 + 0.5).astype(np.uint8)).save(path, quality=92, method=6, alpha_quality=100)


def save_rgb(path, data):
    """A data layer: channels are numbers, not colour, and there is no alpha to premultiply them away."""
    Image.fromarray((np.clip(data, 0, 1) * 255.0 + 0.5).astype(np.uint8)).save(path, optimize=True)


def frame_of(path):
    """The panel's frame, from the full picture: her bust from just above the ahoge down to about the waist
    (a set number of face heights below the chin), as wide as she is there plus room for the ears to swing,
    centred on her face."""
    global FRAME, OFFSET
    FRAME, OFFSET = (1024, 1536), (0, 0)
    art = load(path, whole=True)
    m = measure(art)
    _, alpha = key(art)
    cx = float(np.mean([np.nonzero(e['iris'])[1].mean() for e in m['eyes']]))
    face_h = m['bottom'] - m['top']
    rows = np.nonzero(alpha.max(1) > 0.5)[0]
    top = int(rows.min()) - 24
    bottom = int(min(m['bottom'] + 2.2 * face_h, art.shape[0]))
    cols = np.nonzero(alpha[top + 24:bottom].max(0) > 0.5)[0]
    half = int(max(cx - cols.min(), cols.max() - cx)) + 40
    return [int(cx) - half, top, int(cx) + half, bottom]


def parts_of(rgb, alpha, m, face_cx, face_r, chin, eye_y):
    """The parts that swing on their own, found in the picture: a box around each and the point it hangs from."""
    r, b = rgb[..., 0], rgb[..., 2]
    lum = rgb.mean(2)
    h, w = lum.shape
    yy = np.arange(h)[:, None]
    xx = np.arange(w)[None, :]
    solid = alpha > 0.5
    hairish = solid & (b - r > 0.25 * b) & (lum < 200)
    box = lambda ys, xs: [int(xs.min()) - 6, int(ys.min()) - 6, int(xs.max()) + 6, int(ys.max()) + 6]
    # The ahoge: the hair above the headband's frill.
    frill = solid & (lum > 200) & (np.abs(r - b) < 40)
    frill_top = np.array([np.argmax(frill[:, x]) if frill[:, x].any() else h for x in range(w)])
    above = hairish & (yy < frill_top[None, :] - 2) & (yy < m['top'])
    found = components(above)
    if not found or len(found[0][0]) < 200:
        fail('the ahoge was not found above the headband')
    ys, xs = found[0]
    low = ys >= ys.max() - 6
    ahoge = {'box': box(ys, xs), 'root': [float(xs[low].mean()), float(ys.max())]}
    # The fin ears: what sticks out sideways beside the head, between the headband and below the eyes.
    band = (yy > eye_y - 0.8 * face_r) & (yy < eye_y + 0.15 * face_r)
    ears = []
    for side in (-1, 1):
        out = solid & band & ((xx - face_cx) * side > 1.75 * face_r)
        found = components(out)
        if not found or len(found[0][0]) < 400:
            fail('a fin ear was not found on the %s' % ('left' if side < 0 else 'right'))
        ys, xs = found[0]
        inner = xs.max() if side < 0 else xs.min()
        near = np.abs(xs - inner) < 20
        ears.append({'box': box(ys, xs), 'root': [float(inner), float(ys[near].mean())]})
    # The bow at the collar: the dark knot of ribbon just below the chin.
    face_h = m['bottom'] - m['top']
    region = solid & (lum < 95) & (b > r) & (yy > chin + 4) & (yy < chin + 0.9 * face_h) & (np.abs(xx - face_cx) < 1.0 * face_r)
    # Its loops are split by the brooch: every sizeable dark piece there belongs to it.
    found = [c for c in components(region) if len(c[0]) > 300]
    if not found:
        fail('the bow at the collar was not found')
    ys, xs = np.concatenate([c[0] for c in found]), np.concatenate([c[1] for c in found])
    bow = {'box': box(ys, xs), 'root': [float(face_cx), float(ys.min() + 0.3 * (ys.max() - ys.min()))]}
    return {'ahoge': ahoge, 'ears': ears, 'bow': bow}


def main(argv):
    args = [a for a in argv[1:]]
    opts = {}
    for flag in ('--debug', '--marks'):
        if flag in args:
            i = args.index(flag)
            opts[flag] = args[i + 1]
            del args[i:i + 2]
    debug = opts.get('--debug')
    if len(args) != 4:
        fail('usage: prepare.py <base.png> <closed.png|-> <happy.png|-> <out dir> [--marks <file.json>] [--debug <dir>]')
    base_path, closed_path, happy_path, out_dir = args
    marks = {}
    if '--marks' in opts:
        with open(opts['--marks']) as f:
            marks = json.load(f)
    global FRAME, OFFSET
    fx0, fy0, fx1, fy1 = marks.get('frame') or frame_of(base_path)
    FRAME, OFFSET = (fx1 - fx0, fy1 - fy0), (-fx0, -fy0)
    sys.stdout.write('frame: %d, %d to %d, %d of the art\n' % (fx0, fy0, fx1, fy1))
    base = load(base_path)
    h, w = base.shape[:2]
    lum = base.mean(2)
    yy = np.arange(h, dtype=np.float32)[:, None]
    xx = np.arange(w, dtype=np.float32)[None, :]
    m = measure(base)
    eyes = m['eyes']
    for e in eyes:
        oy, ox = np.nonzero(e['opening'])
        e['open_box'] = (int(ox.min()), int(oy.min()), int(ox.max()) + 1, int(oy.max()) + 1)
    fg, alpha = key(base)

    # ---- landmarks
    iris_c = []
    for e in eyes:
        ys, xs = np.nonzero(e['iris'])
        iris_c.append((float(xs.mean()), float(ys.mean()), float((xs.max() - xs.min()) / 2), float((ys.max() - ys.min()) / 2)))
    face_cx = (iris_c[0][0] + iris_c[1][0]) / 2
    face_r = float((m['right'] - m['left']) / 2)
    chin = int(np.nonzero(m['face'][:, int(face_cx)])[0].max())
    eye_bottom = max(e['open_box'][3] for e in eyes)
    mouth = mouth_of(base, face_cx, eye_bottom, chin)
    face_cy = (np.mean([c[1] for c in iris_c]) + mouth['y']) / 2
    brows = brows_of(base, eyes)

    # ---- eye boxes: around each opening, split between the eyes
    mid = int(face_cx)
    for i, e in enumerate(eyes):
        ox0, oy0, ox1, oy1 = e['open_box']
        x0, x1 = ox0 - 30, ox1 + 30
        if i == 0:
            x1 = min(x1, mid - 2)
        else:
            x0 = max(x0, mid + 2)
        # Tall enough above for the lid's skin to stretch inside it.
        e['box'] = (x0, oy0 - 72, x1, oy1 + 30)

    # ---- the variants, lined up with the base outside what they change
    exclude = np.zeros((h, w), bool)
    for e in eyes:
        x0, y0, x1, y1 = e['box']
        exclude[y0 - 10:y1 + 10, x0 - 10:x1 + 10] = True
    exclude[int(mouth['y']) - 30:int(mouth['y']) + 40, int(mouth['left'][0]) - 40:int(mouth['right'][0]) + 40] = True
    window = (m['left'] - 40, m['top'] - 120, m['right'] + 40, chin + 20)
    variants = {}
    for name, path in (('closed', closed_path), ('happy', happy_path)):
        if path == '-':
            continue
        v = load(path)
        err, dx, dy = measure_offset(base, v, window, exclude)
        sys.stdout.write('%s: offset %d, %d (mean difference %.2f)\n' % (name, dx, dy, err))
        if err > 10:
            fail('%s does not line up with the base (mean difference %.1f at its best offset)' % (path, err))
        variants[name] = shift(v, dx, dy)

    # ---- body: irises out of the eyes, brows off the skin
    body = fg.copy()
    for e in eyes:
        blueish = (base[..., 2] - base[..., 0] > 0.3 * base[..., 2]) | (lum < 120)
        hole = (dilate(e['iris'], 3) | dilate(e['opening'] & blueish & dilate(e['iris'], 6), 1)) & e['opening']
        body = eye_white_plate(body, e['opening'], hole)
    body, b_rgb, b_alpha = brow_layer(body, brows)

    # ---- iris layer: the iris ellipse, coloured from the visible iris and extended under the lids
    iris_rgb = fg.copy()
    iris_alpha = np.zeros((h, w), np.float32)
    for e in eyes:
        x0, y0, x1, y1 = e['box']
        sl = (slice(y0, y1), slice(x0, x1))
        ell = e['iris'][sl]
        vis = e['visible'][sl] & erode(e['opening'], 1)[sl]
        # Colour for what does not show, spread smoothly from what does.
        iris_rgb[sl] = diffuse_fill(fg[sl], ell & ~vis, vis, 250)
        # A pixel wider than the hole it covers, so no eye white shows around its edge.
        iris_alpha[sl] = np.maximum(iris_alpha[sl], blur(dilate(ell, 1).astype(np.float32), 0.8))
        iris_rgb[sl] = np.where(dilate(ell, 1)[..., None] & ~ell[..., None], diffuse_fill(iris_rgb[sl], dilate(ell, 1) & ~ell, ell, 4), iris_rgb[sl])

    # ---- eye masks, and how far each upper lid travels to close
    eye_open = np.zeros((h, w), np.float32)
    upper = np.ones((h, w), np.float32)
    lower = np.ones((h, w), np.float32)
    travel_map = np.zeros((h, w), np.float32)
    eye_json = []
    for i, e in enumerate(eyes):
        x0, y0, x1, y1 = e['box']
        ox0, oy0, ox1, oy1 = e['open_box']
        eye_open = np.maximum(eye_open, blur(e['opening'].astype(np.float32), 1.0))
        top = fill_gaps(columns(e['opening'], x0, x1, 'min'))
        bot = fill_gaps(columns(e['opening'], x0, x1, 'max'))
        cols = np.arange(x0, x1)
        inside = (cols >= ox0) & (cols < ox1)
        if 'closed' in variants:
            # Down to the bottom of the closed variant's lash line.
            v = variants['closed']
            dark = (v.mean(2) < 110) & (v[..., 2] - v[..., 0] < 30)
            band = np.zeros((h, w), bool)
            band[oy0 - 6:oy1 + 12, ox0:ox1] = True
            closed_bot = columns(dark & band, x0, x1, 'max')
            travel = np.where((closed_bot >= 0) & inside, closed_bot - top + 1, -1)
            travel = smooth1d(fill_gaps(travel), 9)
        else:
            travel = (bot - top) * 0.85
        # The lid moves as one piece: the most at the middle, easing off toward and past the corners, so the
        # lash line bends instead of tearing where it reaches beyond the opening.
        mid_x, half_w = (ox0 + ox1) / 2.0, (ox1 - ox0) / 2.0 + 26.0
        profile = np.cos(np.clip((cols - mid_x) / half_w, -1, 1) * np.pi / 2) ** 0.7
        travel = float(np.percentile(np.clip(travel[inside], 0, None), 60)) * profile
        sl = (slice(y0, y1), slice(x0, x1))
        upper[sl] = np.clip(0.5 + (yy[y0:y1] - top[None, :]) / 128.0, 0, 1)
        lower[sl] = np.clip(0.5 + (bot[None, :] - yy[y0:y1]) / 128.0, 0, 1)
        travel_map[sl] = np.clip(travel[None, :] / 128.0, 0, 1)
        # How thick the upper lash line is: the dark run above the opening, per column.
        runs = []
        for k, x in enumerate(range(ox0, ox1)):
            y = int(top[x - x0]) - 1
            n = 0
            while y - n > y0 and lum[y - n, x] < 110:
                n += 1
            runs.append(n)
        lash = float(np.percentile(runs, 95)) + 3
        # How far the iris may slide and stay in the opening, at its centre row.
        cx, cy, rx, ry = iris_c[i]
        xs_open = np.nonzero(e['opening'][int(cy)])[0]
        margin = min(cx - rx - xs_open.min(), xs_open.max() - (cx + rx))
        eye_json.append({
            'iris': [round(cx, 1), round(cy, 1)], 'irisRadius': [round(rx, 1), round(ry, 1)],
            'open': [ox0, oy0, ox1, oy1], 'box': [x0, y0, x1, y1],
            # The iris may tuck a little under the corners: big chibi eyes need real travel to read as a look.
            'slide': [round(float(np.clip(max(margin + 2, rx * 0.26), 6, 14)), 1), round(float(np.clip(ry * 0.12, 3, 7)), 1)],
            'travel': round(float(travel.max()), 1),
            'lash': round(lash, 1),
            # The lid's own colour, for where the lid slides under hair that hangs in front of it.
            'skin': [round(float(v), 3) for v in np.median(fg[y0:oy0, x0:x1][skin_of(base[y0:oy0, x0:x1])], 0)],
        })

    # ---- the variants' layers, feathered: eyes for the blink; eyes and mouth for the happy face
    feather_c = np.zeros((h, w), np.float32)
    feather_h = np.zeros((h, w), np.float32)
    for e in eyes:
        x0, y0, x1, y1 = e['box']
        feather_c[y0 + 42:y1 - 6, x0 + 4:x1 - 4] = 1
        feather_h[y0 + 38:y1 - 2, x0 + 4:x1 - 4] = 1
    feather_c = blur(feather_c, 7) * dilate(feather_c > 0, 6)
    mx0, mx1 = int(mouth['left'][0]) - 30, int(mouth['right'][0]) + 30
    my0, my1 = int(mouth['y']) - 22, int(mouth['y']) + 26
    feather_h[my0:my1, mx0:mx1] = 1
    feather_h = blur(feather_h, 7) * dilate(feather_h > 0, 6)
    # Where the base shows hair inside those regions, the base is kept: a variant redraws strands its own way.
    keep_base = blur((((base[..., 2] - base[..., 0]) > 20) & ~dilate(eye_open > 0.5, 6)).astype(np.float32), 2.0)
    layers = {}
    for name, feather in (('closed', feather_c), ('happy', feather_h)):
        if name in variants:
            vf, va = key(variants[name])
            layers[name] = (vf, va * feather * (1 - keep_base))
        else:
            layers[name] = (fg, np.zeros((h, w), np.float32))

    # ---- hair sway: blue hair below the chin, beside the body, heavier toward the tips
    r_, b_ = base[..., 0], base[..., 2]
    skin = dilate(skin_of(base), 6)
    hair = (b_ - r_ > 30) & (alpha > 0.05) & ~skin & (lum > 70)
    hair = dilate(hair, 2) | ((alpha < 0.05) & dilate(hair, 10))
    ys_hair = np.nonzero(hair & (yy > chin))[0]
    tips = float(np.percentile(ys_hair, 99)) if len(ys_hair) else float(h)
    side = smoothstep(face_r * 0.85, face_r * 1.45, np.abs(xx - face_cx))
    sway = hair * smoothstep(chin - 60, tips, yy) * side
    sway = blur(sway.astype(np.float32), 6)

    # ---- write
    os.makedirs(out_dir, exist_ok=True)
    save_rgba(os.path.join(out_dir, 'body.webp'), body, alpha)
    save_rgba(os.path.join(out_dir, 'iris.webp'), iris_rgb, iris_alpha)
    save_rgba(os.path.join(out_dir, 'brows.webp'), b_rgb, b_alpha)
    save_rgba(os.path.join(out_dir, 'closed.webp'), *layers['closed'])
    save_rgba(os.path.join(out_dir, 'happy.webp'), *layers['happy'])
    save_rgb(os.path.join(out_dir, 'eyes.png'), np.dstack([eye_open, upper, lower]))
    save_rgb(os.path.join(out_dir, 'sway.png'), np.dstack([sway, np.zeros_like(sway), travel_map]))

    r1 = lambda v: round(float(v), 1)
    P = lambda x, y: [r1(x), r1(y)]
    found = parts_of(base, alpha, m, face_cx, face_r, chin, float(np.mean([c[1] for c in iris_c])))
    # A mark given by hand (art pixels) wins over what was found.
    part = lambda p: {'box': at(p['box'][0], p['box'][1]) + at(p['box'][2], p['box'][3]), 'root': at(*p['root'])}
    parts = {k: ([part(e) for e in marks[k]] if k == 'ears' else part(marks[k])) if k in marks else found[k] for k in ('ahoge', 'ears', 'bow')}
    rig = {
        'size': [w, h],
        'face': {'centre': P(face_cx, face_cy), 'radius': r1(face_r), 'top': r1(m['top']), 'chin': r1(chin)},
        'neck': P(face_cx, chin + 0.2 * face_r),
        'shoulders': r1(chin + 0.55 * face_r),
        'happy': 'happy' in variants,
        'eyes': eye_json,
        'brows': [{'centre': P((b['x0'] + b['x1']) / 2, np.polyval(b['coef'], (b['x0'] + b['x1']) / 2)), 'halfWidth': r1((b['x1'] - b['x0']) / 2 + 4)} for b in brows],
        'mouth': {'centre': P(mouth['x'], mouth['y']), 'left': P(*mouth['left']), 'right': P(*mouth['right'])},
        'ahoge': parts['ahoge'],
        'ears': parts['ears'],
        'bow': parts['bow'],
    }
    with open(os.path.join(out_dir, 'rig.json'), 'w') as f:
        json.dump(rig, f, indent=1)
        f.write('\n')

    if debug:
        os.makedirs(debug, exist_ok=True)
        out = base.copy()
        for e in eyes:
            out[e['opening']] = out[e['opening']] * 0.5 + np.array([255, 0, 0]) * 0.5
            out[e['iris']] = out[e['iris']] * 0.5 + np.array([0, 255, 0]) * 0.5
        Image.fromarray(out.astype(np.uint8)).save(debug + '/eyes.png')
        for name, bg in (('light', np.array([238, 245, 255.0])), ('dark', np.array([20, 30, 60.0]))):
            comp = fg * 255 * alpha[..., None] + bg * (1 - alpha[..., None])
            Image.fromarray(comp.astype(np.uint8)).save(debug + '/key-%s.png' % name)
        Image.fromarray((body * 255).astype(np.uint8)).save(debug + '/body.png')
        Image.fromarray((iris_rgb * 255 * iris_alpha[..., None]).astype(np.uint8)).save(debug + '/iris.png')
        Image.fromarray((np.dstack([sway, b_alpha, travel_map * 4]) * 255).clip(0, 255).astype(np.uint8)).save(debug + '/masks.png')
        print(json.dumps(rig))


if __name__ == '__main__':
    main(sys.argv)
