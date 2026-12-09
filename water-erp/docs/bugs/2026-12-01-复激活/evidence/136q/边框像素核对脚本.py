# 标签小图（四周留了 8 个样式像素 = 16 个设备像素）：逐行取中间一段出现最多的颜色，看边框那一行是什么色。只取颜色、不算对比度。
# 用法：python3 -I 边框像素核对脚本.py <小图> [...]
import sys
from collections import Counter
from PIL import Image

def rows(path):
    img = Image.open(path).convert('RGB')
    w, h = img.size
    out = []
    for y in range(h):
        span = img.crop((int(w * 0.3), y, int(w * 0.7), y + 1)).getdata()
        cnt = Counter(span)
        out.append((y, cnt.most_common(1)[0][0], round(cnt.most_common(1)[0][1] / max(1, len(list(span))) , 2)))
    return (w, h), out

for path in sys.argv[1:]:
    (w, h), rs = rows(path)
    print(path.split('/')[-1], f'宽高（设备像素）{w}×{h}')
    # 背景：最上面一行；边框：第 16、17 行（样式像素第 0 行）；底色：正中那一行
    bg = rs[0][1]
    print('  卡片底色（小图最上面一行）', 'rgb%s' % (bg,))
    for y in (15, 16, 17, 18):
        print(f'  第 {y} 行', 'rgb%s' % (rs[y][1],), f'占 {rs[y][2]}')
    mid = rs[h // 2][1]
    print('  标签底色（正中一行出现最多的）', 'rgb%s' % (mid,))
    border = rs[16][1] if rs[16][2] >= 0.8 else rs[17][1]
    g = lambda c: (c[1] - (c[0] + c[2]) / 2)
    print(f'  边框色 rgb{border}：绿色比红蓝平均高出 {g(border):.0f}（卡片底色 {g(bg):.0f}；修复前的深色边框是负的）')
