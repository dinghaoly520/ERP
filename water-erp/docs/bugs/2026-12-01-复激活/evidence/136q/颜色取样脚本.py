# 截图里一小块区域出现最多的颜色。用法：python3 -I px8.py <截图> <x0,y0,x1,y1> [...]
import sys
from collections import Counter
from PIL import Image

img = Image.open(sys.argv[1]).convert('RGB')
print(sys.argv[1].split('/')[-1], '%d×%d' % img.size)
for box in sys.argv[2:]:
    x0, y0, x1, y1 = (int(v) for v in box.split(','))
    cnt = Counter(img.crop((x0, y0, x1, y1)).getdata()).most_common(3)
    print('  (%d,%d)-(%d,%d)：' % (x0, y0, x1, y1), '；'.join('rgb%s 占 %.0f%%' % (c, n * 100.0 / ((x1 - x0) * (y1 - y0))) for c, n in cnt))
