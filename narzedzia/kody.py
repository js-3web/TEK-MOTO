"""kody.py - kody QR trasy TEK-MOTO.
  python3 narzedzia/kody.py czytaj kody.json zrzut1.png zrzut2.png ...   zrzuty ekranu z kodami -> kody.json (dopisuje)
  python3 narzedzia/kody.py rysuj qr.json                                qr.json -> animowany GIF do zeskanowania telefonem
Potrzebne: pip install opencv-python-headless pillow
"""
import json, os, re, sys


def czytaj(wynik, pliki):
    import cv2
    zebrane = json.load(open(wynik)) if os.path.exists(wynik) else []
    det = [cv2.QRCodeDetector()] + ([cv2.QRCodeDetectorAruco()] if hasattr(cv2, 'QRCodeDetectorAruco') else [])
    for f in pliki:
        im, t = cv2.imread(f, 0), ''
        if im is None: print(f, 'nie da się otworzyć'); continue
        # jeden kod potrafi nie dać się odczytać w jednej skali, a w innej tak
        for s in (1, 1.5, 2, 2.5, 3):
            for b in (0, 3, 5):
                q = cv2.resize(im, None, fx=s, fy=s, interpolation=cv2.INTER_CUBIC)
                if b: q = cv2.GaussianBlur(q, (b, b), 0)
                for d in det:
                    try: t = d.detectAndDecode(q)[0]
                    except Exception: t = ''
                    if t.startswith('TM1:'): break
                if t.startswith('TM1:'): break
            if t.startswith('TM1:'): break
        m = re.match(r'TM1:(\w+):(\d+):(\d+):', t)
        print(os.path.basename(f)[-24:], f'kod {int(m[2]) + 1} z {m[3]}' if m else 'nieodczytany')
        if m:
            if zebrane and not zebrane[0].startswith(f'TM1:{m[1]}:'): zebrane = []  # inna trasa: od nowa
            if t not in zebrane: zebrane.append(t)
    json.dump(zebrane, open(wynik, 'w'))
    if zebrane:
        n = int(zebrane[0].split(':')[3]); mam = {int(z.split(':')[2]) + 1 for z in zebrane}
        print('KOMPLET' if len(mam) == n else f'BRAKUJE kodów: {sorted(set(range(1, n + 1)) - mam)}')


def rysuj(plik):
    from PIL import Image, ImageDraw, ImageFont
    o = json.load(open(plik)); qs = o['qr']; kadry = []
    def font(px, gruba=False):
        p = '/usr/share/fonts/truetype/dejavu/DejaVuSans' + ('-Bold' if gruba else '') + '.ttf'
        return ImageFont.truetype(p, px) if os.path.exists(p) else ImageFont.load_default(px)
    for i, q in enumerate(qs):
        n = len(q); s = 800 // n; im = Image.new('L', (900, 1010), 255); d = ImageDraw.Draw(im)
        k = Image.new('L', (n, n)); k.putdata([0 if c == '1' else 255 for w in q for c in w]); k = k.resize((n * s, n * s), 0)
        im.paste(k, ((900 - n * s) // 2, 50 + (800 - n * s) // 2))
        d.text((450, 895), o['title'], font=font(30, True), fill=0, anchor='mm')
        d.text((450, 940), 'TEK-MOTO: Trasy, potem Skanuj kod', font=font(24), fill=0, anchor='mm')
        if len(qs) > 1: d.text((450, 977), f'kod {i + 1} z {len(qs)}, zmieniają się same', font=font(20), fill=0, anchor='mm')
        kadry.append(im)
    out = o['base'] + ' - kod QR.gif'
    kadry[0].save(out, save_all=True, append_images=kadry[1:], duration=450, loop=0); print('Zapisano', out)


if __name__ == '__main__':
    if len(sys.argv) >= 4 and sys.argv[1] == 'czytaj': czytaj(sys.argv[2], sys.argv[3:])
    elif len(sys.argv) == 3 and sys.argv[1] == 'rysuj': rysuj(sys.argv[2])
    else: sys.exit(__doc__)
