"""Склейки и сбои в готовом ролике (PySceneDetect + OpenCV). Запускает pipeline/src/cuts.ts (pnpm cuts).

python tools/cuts.py <video.mp4> [--sheet out.jpg] [--threshold 27]
Печатает JSON: fps, длительность, планы (между склейками), short — планов короче --flash сек (шторки, наплывы),
«вспышки» — короткий план, после которого картинка та же, что до него (сбой рендера),
чёрные участки от 0,3 с (средняя яркость < 8). Лист: по кадру из середины каждого плана, подписи — время.
"""
import argparse, json, sys

import cv2
import numpy as np
from scenedetect import ContentDetector, detect

ap = argparse.ArgumentParser()
ap.add_argument("video")
ap.add_argument("--sheet")
ap.add_argument("--threshold", type=float, default=27.0)
ap.add_argument("--flash", type=float, default=0.25)
a = ap.parse_args()

cap = cv2.VideoCapture(a.video)
if not cap.isOpened():
    sys.exit(f"cannot open {a.video}")
fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
duration = frames / fps

scenes = detect(a.video, ContentDetector(threshold=a.threshold, min_scene_len=1))
shots = [(s.seconds, e.seconds) for s, e in scenes] or [(0.0, duration)]

def frame_at(t):
    cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, int(round(t * fps))))
    ok, img = cap.read()
    return img if ok else None


def hist(img):
    h = cv2.calcHist([cv2.cvtColor(img, cv2.COLOR_BGR2HSV)], [0, 1], None, [32, 32], [0, 180, 0, 256])
    return cv2.normalize(h, h).flatten()


# «Вспышка» = короткий план, после которого картинка возвращается к прежней (кадр до ≈ кадр после).
# Шторки и наплывы тоже дают серию коротких планов, но картинка до и после у них разная — это не сбой.
flashes, short = [], 0
for i, (s, e) in enumerate(shots):
    if not (e - s < a.flash and 0 < i < len(shots) - 1):
        continue
    short += 1
    before, mid, after = frame_at(s - 1 / fps), frame_at((s + e) / 2), frame_at(e)
    if before is None or mid is None or after is None:
        continue
    same = cv2.compareHist(hist(before), hist(after), cv2.HISTCMP_CORREL)
    odd = cv2.compareHist(hist(before), hist(mid), cv2.HISTCMP_CORREL)
    if same > 0.9 and odd < same - 0.2:
        flashes.append({"start": round(s, 3), "len": round(e - s, 3), "same": round(same, 2), "odd": round(odd, 2)})
cap.set(cv2.CAP_PROP_POS_FRAMES, 0)

# чёрные кадры: каждый 3-й кадр, уменьшенный
black, f = [], 0
while True:
    ok = cap.grab()
    if not ok:
        break
    if f % 3 == 0:
        _, img = cap.retrieve()
        if img is not None and float(cv2.resize(img, (32, 56)).mean()) < 8:
            black.append(round(f / fps, 2))
    f += 1

# чёрные участки: подряд идущие тёмные отсчёты; переход через чёрное (один-два отсчёта) — норма, сбой — от 0,3 с
runs, cur = [], []
for t in black:
    if cur and t - cur[-1] > 3.5 / fps:
        runs.append(cur)
        cur = []
    cur.append(t)
if cur:
    runs.append(cur)
black = [{"start": r[0], "len": round(r[-1] - r[0] + 3 / fps, 2)} for r in runs if r[-1] - r[0] + 3 / fps >= 0.3]

if a.sheet:
    thumbs = []
    for s, e in shots:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int((s + e) / 2 * fps))
        ok, img = cap.read()
        if not ok:
            continue
        h, w = img.shape[:2]
        t = cv2.resize(img, (180, int(180 * h / w)))
        cv2.putText(t, f"{s:.1f}s", (6, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 3)
        cv2.putText(t, f"{s:.1f}s", (6, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1)
        thumbs.append(t)
    if thumbs:
        cols = min(8, len(thumbs))
        th, tw = thumbs[0].shape[:2]
        rows = (len(thumbs) + cols - 1) // cols
        grid = np.full((rows * th, cols * tw, 3), 255, np.uint8)
        for i, t in enumerate(thumbs):
            r, c = divmod(i, cols)
            grid[r * th : r * th + t.shape[0], c * tw : c * tw + t.shape[1]] = t
        cv2.imwrite(a.sheet, grid, [cv2.IMWRITE_JPEG_QUALITY, 85])

print(json.dumps({
    "fps": fps, "duration": round(duration, 3),
    "shots": [{"start": round(s, 3), "end": round(e, 3)} for s, e in shots],
    "short": short,
    "flashes": flashes,
    "black": black,
}))
