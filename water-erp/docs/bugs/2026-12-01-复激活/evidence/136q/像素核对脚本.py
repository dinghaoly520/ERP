# 截图里一小块区域：出现最多的颜色当背景，最深的颜色当文字，按 WCAG 2.x 的相对亮度公式算对比度。
# 用法：python3 -I 像素核对脚本.py <截图> <x0,y0,x1,y1> [...]（坐标是图片的像素）
#       python3 -I 像素核对脚本.py --selfcheck   用几个已知答案的颜色对核对这个脚本自己的公式
import sys
from collections import Counter
from PIL import Image

def lin(v):
    v = v / 255
    return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4

def lum(c):
    return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])

def ratio(a, b):
    la, lb = lum(a), lum(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)

if len(sys.argv) == 2 and sys.argv[1] == '--selfcheck':
    # WCAG 2.x 定义里的对照：黑对白 21:1；#767676 对白 4.54:1（AA 正文线的常用参照色）
    for a, b, want in [((0, 0, 0), (255, 255, 255), 21.00), ((118, 118, 118), (255, 255, 255), 4.54), ((32, 41, 56), (224, 240, 235), 12.42), ((46, 165, 92), (226, 242, 235), 2.73)]:
        got = ratio(a, b)
        print(f'rgb{a} 对 rgb{b}：{got:.2f}（应为 {want:.2f}）{"对" if abs(got - want) < 0.005 else "不对"}')
        if abs(got - want) >= 0.005:
            sys.exit(1)
    sys.exit(0)

img = Image.open(sys.argv[1]).convert('RGB')
for box in sys.argv[2:]:
    x0, y0, x1, y1 = (int(v) for v in box.split(','))
    cnt = Counter(img.crop((x0, y0, x1, y1)).getdata())
    bg = cnt.most_common(1)[0][0]
    text = min(cnt, key=lum)
    print(f'区域 ({x0},{y0})-({x1},{y1})：背景（最多）rgb{bg}，文字（最深）rgb{text}，对比度 {ratio(text, bg):.2f}')
