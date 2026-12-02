# 上传件图片流附属信息剥离 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在线识别发给端点的子 PDF 里，JPEG / JPEG 2000 图片流只剩解码显色要用的部分——EXIF、XMP、Photoshop、注释段与 EOI 之后的字节、JPEG 2000 的附属盒子都不外发，页面像素不变。

**Architecture:** 在 `online_ocr.build_upload_pdf` 追加完各段页之后、保存之前，对上传用子 PDF 的每个图片对象做一遍字节级剥离（两个纯函数分别管 JPEG 与 JPEG 2000），写回时把 `/Filter` 写回成图片编码本身；少见的结构改写后逐张解码核对像素，读不出、对不上一律抛错——整份文档落本机引擎。

**Tech Stack:** Python 3.10、PyMuPDF 1.28.2（`pymupdf`）、Pillow 12.3.0（只用于测试里生成样本）；标准库 `re`、`zlib`。无新依赖。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-01-ocr-upload-image-stream-metadata-design.md`

## Global Constraints

- 只动 `water-erp/services/ocr/online_ocr.py`、`test_online_ocr.py`、`test_main.py`。不装依赖、不发网络请求、不读语料目录、不改既有用例的断言（既有用例因这次改动变红，如实写进报告，不要把断言改松）。
- 解释器用主工作区的虚拟环境（绝对路径）：`/home/asus/桌面/ERP/water-erp/services/ocr/.venv/bin/python`。测试从本工作区的 `water-erp/services/ocr` 目录跑：
  `cd <工作区>/water-erp/services/ocr && /home/asus/桌面/ERP/water-erp/services/ocr/.venv/bin/python -m unittest discover -s . -p "test_*.py"`（基线 230 条全绿，约 5 秒）。单个类：把 `-p` 换成 `-m unittest test_online_ocr.JpegStripTest` 这样的写法。
- **不改调用方给的源文档**：`build_upload_pdf(doc, …)` 调用前后，`doc` 逐对象一致，图片流的原始字节也一致。
- **处理过程中任何一步抛错都原样上抛、不返回字节**（现行契约）。读不出来、核对不过都是抛 `ValueError`，异常消息是中文常量（写法照 `_UPLOAD_UNREADABLE_FIELD_TYPE`），抛的时候在后面带上对象号。
- PyMuPDF 1.28.2 的三件事：
  - `xref_get_key(xref, key)` 返回的是 `(类型, 值)`——`kind, value = doc.xref_get_key(...)`，键不存在时 `("null", "null")`。
  - **`update_stream()` 会把对象的 `/Filter` 与 `/DecodeParms` 删掉**。写回之后不补 `/Filter`，图片就被当成未压缩像素读（本次探针踩过：1202 张「像素不一致」全是这个原因）。取图片像素核对时一律在补回 `/Filter` 之后。
  - **子 PDF 里有「号在、对象不在」的空号**：真实文档里常有指向空对象的引用，`insert_pdf` 原样搬过来就是这种号——`xref_is_stream(xref)` 对它返回 `False`，`xref_get_key` 对它抛 `FzErrorFormat: cannot find object in xref`。本机语料 796 份里 4 份有（42 个号，都不是流）。所以逐个对象号扫时**先判是不是流、再读键**：空号跳过，不当成「读不出来」。
- JPEG 规范口径：霍夫曼编码的扫描，`FF` 后面是 `00`（字节填充）或 `D0`–`D7`（重启标记）时不是标记的结尾；算术编码的扫描（帧头 SOF9–11、SOF13–15，即 `0xC9`–`0xCB`、`0xCD`–`0xCF`），`FF` 后面 `≤ 0x8F` 时不是（ITU T.81 BYTEIN）。标记前的 `FF` 填充字节跟着它后面那个段走（段被删就一起删）。重启标记不结束扫描（两种编码都一样）；扫描停在重启标记上——只可能是它前面带了填充字节（`FF FF D0`）——就从它之后接着找扫描的结尾，这一支算少见结构。少见看的是出现过的每一处帧头，不是最后一个。
- JPEG 里只留三个 APP 段：APP0 且载荷以 `JFIF\0` 开头、APP2 且以 `ICC_PROFILE\0` 开头、APP14 且以 `Adobe` 开头；其余 APPn 与 COM 整段删。第一个 EOI 之后的字节截掉。其余段与标记（含不认识的）原样保留。
- JPEG 2000：`FF 4F FF 51` 开头是裸码流，不动；否则必须以签名盒子 `00 00 00 0C 6A 50 20 20 0D 0A 87 0A` 开头，按顶层盒子解析，只留 `jP  `、`ftyp`、`jp2h`、`jp2c`。盒子长度 1 是 64 位长度（头部 16 字节），长度 0 表示直到末尾。**`jp2h` 是套盒子的，它的子盒子同样按白名单走**：只留 `ihdr`、`bpcc`、`colr`、`pclr`、`cmap`、`cdef`（尺寸、位深、色彩、调色板、分量映射、通道定义），其余子盒子（嵌在图片头里的 `xml `、`uuid`、不认识的）删；子盒子读不出来同样抛错；子盒子里长度 0 表示直到 `jp2h` 结束。其余盒子的内部不动（`jp2c` 是码流）。
- 图片编码之前允许没有包装层或只有一道 Flate（**只认 zlib 头**，12-02 R-28：不带 zlib 头的 Flate 流 MuPDF 解不开、页面上是
  一片空白，替它解开再剥离，上传件里的画面就变了——解不开就抛错；本机语料里带 Flate 的图片流 3,867 个全带 zlib 头）。别的包装层
  抛错。**只有去掉包装层时才重排**（12-02 R-29、R-30、R-33）：`/Filter` 写成 `/DCTDecode` 或 `/JPXDecode`；`/DecodeParms`
  **按位置取**图片编码自己那一项（字典源码或 `null`；数组比道数短 = 没有自己的一项、不写，长了多出的不看；那一项是间接引用的
  当作对不上、抛错）。流里本来就只有图片编码一道时（`/Filter` 是名字或单元素数组），两个键原样写回（缩写补全成全名）——收成
  名字会让 MuPDF 开始理会原来不理会的 `/DecodeParms`，像素跟着变（本机语料里 `[/DCTDecode]` 这个写法有 275 张）。原来没有
  `/DecodeParms` 就不写。
- 核对像素只对**少见结构**做：出现过的帧头里有不是 SOF0/SOF1 的（或一张帧头都没有）、扫描不止一张、第一张 SOS 之后删过段、段外出现过 APPn/COM/量化表/帧头/霍夫曼表/DRI/SOS/EOI 以外的标记、扫描里有前面带填充字节的重启标记、没有 EOI、JPEG 2000 容器——任一成立即核对。核对 = 改写前后各 `pymupdf.Pixmap(sub, xref)` 一次，宽、高、分量数、透明通道、像素字节全同才放行；解码抛错、对不上、解码后超过 `1 << 30` 字节都抛错。
- 每条流都读 `/Filter`（空号除外；12-02 R-27、R-31、R-32）：`/Subtype`、`/Filter`、`/DecodeParms` 写成间接引用的跟过去
  读一层；按 JPEG、JPEG 2000 编码存、却认不出是图片的流（`/Subtype` 所指读不出，或没有 `/Subtype`）抛
  `ValueError(_UPLOAD_STREAM_KIND_UNREADABLE)`——不拦的话 JPEG 字节带着附属信息原样外发；不是图片的流 `/Filter` 读不出来
  → 跳过。`xref_get_key` 给数组值时名字之间没有空格（`[/FlateDecode/DCTDecode]`、`[null<</ColorTransform 1>>]`），
  按 PDF 语法切、不按空白切——按空白切会把 892 张包装的 JPEG 当成「不是 JPEG」放过去。

- 注释、文档串、异常消息一律中文；日志行沿用模块里 `[online-ocr]` 前缀的写法，不带任何文件内容。
- 提交：只 `git add` 自己改的文件路径，**不用 `git add -A` / `git add .`**；不用 `git stash`；不推送。提交信息中文、前缀 `feat(ocr):` / `test(ocr):`，末尾一行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 不派子代理（实现者自己做完，评审由控制者另派）。

## Review Focus

1. **写回后没补 `/Filter`**：流被当成未压缩像素，图片全花而哨兵确实没了——只查「哨兵不在」的用例会绿。钉它的是每条「改写后像素与改写前相同」的用例（任务 3 的 `test_upload_images_…`、`test_a_flate_wrapped_jpeg_…`）。
2. **JPEG 不以 SOI 开头**（坏了的流）：要抛错，不能当成「没问题」放过去——任务 3 `test_an_image_stream_that_cannot_be_read_raises`。
3. **流被截断、没有 EOI**：段照删、不截尾、当少见结构核对——任务 1 `test_a_truncated_stream_without_eoi_…`、任务 3 `test_a_truncated_image_is_rewritten_and_verified`。
4. **Flate 包装 + `/DecodeParms` 是数组**：改写后按位置取图片编码自己那一项（订正：不再收成最后一项，以全局约束为准）——任务 3 `test_a_flate_wrapped_jpeg_…`。
5. **少见结构的大图**：核对不了要抛错，不能跳过核对发出去——任务 3 `test_an_image_too_large_to_verify_raises`。
6. **真实文档里指向空对象的引用**（搬进子 PDF 是「号在、对象不在」的空号）：跳过它，不能让整份文档落本机——任务 3 `test_a_dangling_object_copied_from_the_source_does_not_stop_the_upload`。计划初稿写的是「读不出键就上抛」，全语料干跑时发现会误伤本机语料里的 4 份文档，已改。

---

### Task 1: JPEG 附属段剥离（纯函数）

**Files:**
- Modify: `water-erp/services/ocr/online_ocr.py`（常量块 `_UPLOAD_ACROFORM_KEEP_KEYS` 之后、`build_upload_pdf` 之前）
- Test: `water-erp/services/ocr/test_online_ocr.py`（新类 `JpegStripTest` 与 `JpegOnRealImagesTest`，放在 `UploadSubPdfTest` 之前）

**Interfaces:**
- Produces: `online_ocr._strip_jpeg_metadata(data: bytes) -> tuple[Optional[bytes], bool]`——`(新字节, 是否少见结构)`；没有可去掉的返回 `(None, 是否少见)`；结构读不出来抛 `ValueError(online_ocr._UPLOAD_JPEG_UNREADABLE)`。任务 3 调它。
- Produces（测试夹具，任务 3 与 `test_main.py` 复用）：`jpeg_segment`、`JPEG_*` 标记码常量、`IMAGE_LEAKS`、`IMAGE_KEEPS`、`sample_image`、`jpeg_of`、`tagged_jpeg`、`decoded_by_mupdf`——名字固定，见 Step 3。

- [ ] **Step 1: 写字节级用例**（手工拼的 JPEG 字节序列，不必能解码；下面每条期望值都用原型跑过）

模块级辅助：

```python
def jpeg_segment(code: int, body: bytes = b"") -> bytes:
    """带长度的 JPEG 段：FF、标记码、两字节段长（含它自己）、载荷。"""
    return bytes((0xFF, code)) + (len(body) + 2).to_bytes(2, "big") + body


JPEG_SOI, JPEG_EOI = b"\xff\xd8", b"\xff\xd9"
JPEG_APP0, JPEG_APP1, JPEG_APP2, JPEG_APP12, JPEG_APP13, JPEG_APP14 = 0xE0, 0xE1, 0xE2, 0xEC, 0xED, 0xEE
JPEG_SOF0, JPEG_SOF2, JPEG_SOF9, JPEG_DHT, JPEG_DQT, JPEG_DRI, JPEG_SOS, JPEG_COM, JPEG_DAC, JPEG_DNL = \
    0xC0, 0xC2, 0xC9, 0xC4, 0xDB, 0xDD, 0xDA, 0xFE, 0xCC, 0xDC
```

`JpegStripTest(unittest.TestCase)` 的用例（下面的 `def test_…` 都是类的方法，这里为了好读不缩进；照抄进类里）：

```python
def test_drops_exif_xmp_photoshop_app12_and_comment_keeps_the_rest_verbatim_and_cuts_at_eoi(self):
    scan = b"\x12\x34\xff\x00\x56\xff\xd3\x78"  # 扫描数据里的 FF 00（字节填充）与 FF D3（重启标记）都不是标记
    jfif, icc, adobe = (jpeg_segment(JPEG_APP0, b"JFIF\x00\x01\x01\x00\x07"),
                        jpeg_segment(JPEG_APP2, b"ICC_PROFILE\x00\x01\x01ICC-KEEP"),
                        jpeg_segment(JPEG_APP14, b"Adobe\x00\x64\x00\x00\x00\x00"))
    stream = (JPEG_SOI
              + jpeg_segment(JPEG_APP1, b"Exif\x00\x00SENTINEL-IMAGE-EXIF") + jfif
              + jpeg_segment(JPEG_APP1, b"http://ns.adobe.com/xap/1.0/\x00SENTINEL-IMAGE-XMP") + icc
              + jpeg_segment(JPEG_DQT, b"Q") + jpeg_segment(JPEG_SOF0, b"F") + jpeg_segment(JPEG_DHT, b"H") + adobe
              + jpeg_segment(JPEG_APP12, b"SENTINEL-IMAGE-APP12")
              + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT")
              + jpeg_segment(JPEG_APP13, b"Photoshop 3.0\x00SENTINEL-IMAGE-PHOTOSHOP")
              + jpeg_segment(JPEG_SOS, b"S") + scan + JPEG_EOI + b"SENTINEL-IMAGE-TRAILING")
    expected = (JPEG_SOI + jfif + icc + jpeg_segment(JPEG_DQT, b"Q") + jpeg_segment(JPEG_SOF0, b"F")
                + jpeg_segment(JPEG_DHT, b"H") + adobe + jpeg_segment(JPEG_SOS, b"S") + scan + JPEG_EOI)
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (expected, False),
                     "常见结构：只删该删的段并截尾，留下的顺序与字节原样，不算少见")
```

```python
def test_app_segments_are_kept_only_by_their_identifier(self):
    # 同一个 APP 号，标识不对就不留：APP0 不是 JFIF（JFXX 缩略图）、APP2 不是 ICC（MPF 多图）
    stream = (JPEG_SOI + jpeg_segment(JPEG_APP0, b"JFXX\x00\x10DROP") + jpeg_segment(JPEG_APP2, b"MPF\x00DROP")
              + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI)
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                     (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI, False))

def test_returns_none_when_there_is_nothing_to_remove(self):
    stream = JPEG_SOI + jpeg_segment(JPEG_APP0, b"JFIF\x00") + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, False))

def test_a_truncated_stream_without_eoi_keeps_its_bytes_to_the_end(self):
    stream = (JPEG_SOI + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT") + jpeg_segment(JPEG_SOF0)
              + jpeg_segment(JPEG_SOS) + b"\x01\x02\x03")
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                     (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01\x02\x03", True),
                     "找不到 EOI：只删段、不截尾；没有 EOI 算少见结构")

def test_stuffed_bytes_and_restart_markers_inside_the_scan_do_not_end_it(self):
    restarts = b"".join(bytes((0xFF, 0xD0 + index)) for index in range(8))
    scan = b"\xff\x00" + restarts + b"\xff\xff\xff"  # 末尾三个 FF 是下一段标记的填充字节
    stream = JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + scan \
        + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT") + JPEG_EOI
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                     (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\xff\x00" + restarts + JPEG_EOI, True),
                     "扫描照常读到 COM；COM 连同它前面的填充字节整段删；扫描之后删了段算少见结构")

def test_fill_bytes_before_the_end_marker_are_left_alone_when_nothing_is_dropped(self):
    restarts = b"".join(bytes((0xFF, 0xD0 + index)) for index in range(8))
    stream = JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\xff\x00" + restarts + b"\xff\xff" + JPEG_EOI
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, False), "没有可删的就不改：EOI 前的填充字节照留")

def test_an_arithmetic_scan_ends_by_its_own_rule(self):
    # 算术编码的扫描里 FF 45、FF 8F、FF 01 都是数据（T.81：FF 后面 ≤ 8F 不是标记）；按霍夫曼规则会把第一个 FF 45 当成标记
    scan = b"\x11\xff\x45\x22\xff\x8f\x33\xff\x01\x44"
    stream = (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS) + scan
              + jpeg_segment(JPEG_COM, b"SENTINEL") + JPEG_EOI + b"TRAIL")
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                     (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS) + scan + JPEG_EOI, True))

def test_a_comment_between_the_scans_of_a_progressive_image_is_dropped_and_the_image_is_uncommon(self):
    stream = (JPEG_SOI + jpeg_segment(JPEG_SOF2) + jpeg_segment(JPEG_SOS) + b"\x01"
              + jpeg_segment(JPEG_COM, b"SENTINEL") + jpeg_segment(JPEG_SOS) + b"\x02" + JPEG_EOI)
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                     (JPEG_SOI + jpeg_segment(JPEG_SOF2) + jpeg_segment(JPEG_SOS) + b"\x01" + jpeg_segment(JPEG_SOS) + b"\x02" + JPEG_EOI,
                      True))

def test_unknown_markers_are_kept_and_make_the_image_uncommon(self):
    stream = JPEG_SOI + jpeg_segment(JPEG_DNL, b"\x00\x10") + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI
    self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, True), "没有可删的，但结构少见")

def test_unreadable_structure_raises(self):
    cases = (("不以 SOI 开头", b"\x00\x01" + JPEG_EOI),
             ("该是标记的地方不是", JPEG_SOI + b"\x00\x11"),
             ("段长小于 2", JPEG_SOI + b"\xff\xfe\x00\x01xxxx"),
             ("段长越过末尾", JPEG_SOI + b"\xff\xfe\x00\x40xxxx"),
             ("长度字段处就到了末尾", JPEG_SOI + b"\xff\xfe\x00"),
             ("只有填充字节就到了末尾", JPEG_SOI + b"\xff\xff"))
    for label, stream in cases:
        with self.subTest(label=label), self.assertRaises(ValueError):
            online_ocr._strip_jpeg_metadata(stream)
```

- [ ] **Step 2: 跑 `test_online_ocr.JpegStripTest`，确认全红**（`AttributeError`：函数不存在）

- [ ] **Step 3: 写真图片用例的夹具与用例**

夹具（模块级，名字固定）：

- `IMAGE_LEAKS`、`IMAGE_KEEPS`——图片流里不该外发 / 必须留下的哨兵（名字 → 字节）：

```python
IMAGE_LEAKS = {
    "image-exif": b"SENTINEL-IMAGE-EXIF",
    "image-xmp": b"SENTINEL-IMAGE-XMP",
    "image-photoshop": b"SENTINEL-IMAGE-PHOTOSHOP",
    "image-app12": b"SENTINEL-IMAGE-APP12",
    "image-comment": b"SENTINEL-IMAGE-COMMENT",
    "image-trailing": b"SENTINEL-IMAGE-TRAILING",
}
IMAGE_KEEPS = {"image-jfif": b"JFIF\x00", "image-icc": b"ICC_PROFILE\x00\x01\x01ICC-KEEP"}
```

- `sample_image(mode="RGB", size=(72, 54)) -> PIL.Image.Image`：各通道取不同方向渐变的小图（水平、垂直、对角线；第四个通道取常数），JPEG 压不出常数块。
- `jpeg_of(image, **save_options) -> bytes`：`quality=80`。
- `tagged_jpeg(mode="RGB", **save_options) -> bytes`：先按 `mode` 取图（`"L"`、`"CMYK"` 也支持），编码后在 SOI 之后依次插入 APP1 `Exif\0\0` + exif 哨兵、APP1 `http://ns.adobe.com/xap/1.0/\0` + xmp 哨兵、APP13 `Photoshop 3.0\0` + photoshop 哨兵、APP12 哨兵、APP2 ICC 段（载荷就是 `IMAGE_KEEPS["image-icc"]`）、COM 哨兵；末尾追加 trailing 哨兵。JFIF 段是 Pillow 自己写的。
- `decoded_by_mupdf(data: bytes) -> tuple`：`pymupdf.Pixmap(data)` 的 `(width, height, n, samples)`。

`JpegOnRealImagesTest(unittest.TestCase)`：

- `test_tagged_images_lose_sentinels_and_decode_to_the_same_pixels`——对 基线 / 渐进式（`progressive=True`）/ 带重启标记（`restart_marker_blocks=4`）/ 灰度（`mode="L"`）/ CMYK（`mode="CMYK"`）各做一遍（`subTest`）：
  - 布置自证：`IMAGE_LEAKS` 的每个值都在 `tagged` 里；`IMAGE_KEEPS` 的 ICC 在每一档里，JFIF 只在前四档里（Pillow 给 CMYK 写的是 Adobe 段、没有 JFIF）；`decoded_by_mupdf(tagged)` 的宽高是 `(72, 54)`。
  - `stripped, uncommon = online_ocr._strip_jpeg_metadata(tagged)`：`stripped` 不是 `None`；`IMAGE_LEAKS` 的每个值都不在 `stripped` 里；ICC 在；JFIF 在前四档里、CMYK 档里是 `b"Adobe"` 在；`stripped.endswith(JPEG_EOI)`。
  - `decoded_by_mupdf(stripped) == decoded_by_mupdf(tagged)`。
  - `uncommon` 只有「渐进式」是 `True`，其余四档 `False`。
- `test_a_clean_image_is_left_alone`：`jpeg_of(sample_image())` → `(None, False)`。

- [ ] **Step 4: 跑两个新类，确认全红**

- [ ] **Step 5: 实现** `_strip_jpeg_metadata`（算法即 Spec 第 5 节「我的裁定 2」「我的裁定 5」；常量名用 `_JPEG_KEEP_APP`、`_JPEG_SCAN_END_HUFFMAN`、`_JPEG_SCAN_END_ARITHMETIC`、`_JPEG_ARITHMETIC_SOF`、`_JPEG_COMMON_MARKERS`、`_UPLOAD_JPEG_UNREADABLE`；扫描数据的结尾用正则在 C 层找，不要逐字节循环——语料里单张扫描 30 万字节、单文件 956 张）。注释写清「为什么」，特别是：填充字节跟着段走、两种扫描结束规则、少见的判定。

- [ ] **Step 6: 全套绿 + 变异自查**（每做一处变异跑一遍两个新类，记下变红的用例名，写进报告，做完还原）：

| 变异 | 应当变红 |
|---|---|
| APP 段全留 | 主用例、按标识、真图片用例 |
| 不截 EOI 之后的字节 | 主用例、算术编码用例、真图片用例 |
| 霍夫曼扫描的结束规则改成「见到 FF 就算」 | 填充与重启标记用例、填充字节照留用例、真图片用例（带重启标记档） |
| 算术编码也按霍夫曼规则找结束 | 算术编码用例 |
| 读不出来时返回 `(None, False)` 而不抛 | 读不出来用例 |
| 「少见」恒为 `False` | 截断、填充与重启、算术、渐进式、未知标记、真图片（渐进式档） |

- [ ] **Step 7: 提交**：`git add water-erp/services/ocr/online_ocr.py water-erp/services/ocr/test_online_ocr.py`，`feat(ocr): 上传件 JPEG 图片流去掉附属段与 EOI 之后的字节（纯函数）`

**订正（控制者 12-02 裁定，已落在提交 `15356a110`；以下是对上面各步的增补，名字以提交为准）**

- 变异自查发现上面两条用例钉不住的地方，`JpegStripTest` 另加用例：`test_an_out_of_range_scan_header_length_raises_even_when_no_marker_follows`（段长越界的 SOS——别的段段长越界时下一轮读标记就会抛，这两例钉不住这条检查）、`test_only_fill_bytes_after_the_scan_raises`（扫描之后只有填充字节 = 读不出来，不算「找不到 EOI」）。
- 重启标记：算术编码的扫描里 `FF D0–D7` 同样不结束扫描（`test_a_restart_marker_does_not_end_an_arithmetic_scan`）；重启标记前面带填充字节（`FF FF D0`，T.81 允许）时从它之后接着找扫描的结尾、算少见结构（`test_fill_bytes_before_a_restart_marker_do_not_end_a_huffman_scan`、`…_an_arithmetic_scan`、`test_a_resumed_scan_ends_by_the_same_rules_as_any_other_scan`）。扫描结尾的搜索因此挪进了 `_jpeg_scan_end`。
- 少见看的是出现过的每一处帧头，不是最后一个（`test_an_uncommon_frame_header_counts_even_when_a_later_one_is_common`）——多帧的流里后面的 SOF0 盖不掉前面的算术 / 渐进式帧头。
- 夹具的 ICC 段是假的，`decoded_by_mupdf` 里用既有的 `quiet_mupdf()` 包住解码（MuPDF 从字节加载这张图时会往标准输出报一行）。

### Task 2: JPEG 2000 容器剥离（纯函数）

**Files:**
- Modify: `water-erp/services/ocr/online_ocr.py`（紧接任务 1 的代码）
- Test: `water-erp/services/ocr/test_online_ocr.py`（新类 `Jpeg2000StripTest`，放在 `JpegOnRealImagesTest` 之后）

**Interfaces:**
- Consumes: 任务 1 的常量命名风格。
- Produces: `online_ocr._strip_jp2_metadata(data: bytes) -> Optional[bytes]`——裸码流、没有可去掉的返回 `None`；读不出来抛 `ValueError(online_ocr._UPLOAD_JP2_UNREADABLE)`。测试夹具 `jp2_box(kind, body=b"")`、`JP2_SIGNATURE`、`jp2_with_extra_boxes()`（拼的、不必能解码）、`jp2_tagged()`（能解码，任务 3 复用）。

- [ ] **Step 1: 写用例**（期望值都用原型跑过）

夹具：

```python
JP2_SIGNATURE = b"\x00\x00\x00\x0cjP  \x0d\x0a\x87\x0a"


def jp2_box(kind: bytes, body: bytes = b"") -> bytes:
    """顶层盒子：四字节长度（含头部 8 字节）、四字节类型、载荷。"""
    return (len(body) + 8).to_bytes(4, "big") + kind + body


def jp2_with_extra_boxes() -> bytes:
    """签名 + ftyp + xml(哨兵) + jp2h + uuid(哨兵) + jp2c + exif(哨兵) + asoc(哨兵) + jp2i(哨兵) + 不认识的盒子(哨兵)。"""
```

夹具：

- `jp2_tagged() -> bytes`：`PIL.Image.save(临时文件, format="JPEG2000")` 存一张 `sample_image()`，读回字节，在 `ftyp` 之后插入 `exif`、`asoc`（里面套一个 `lbl ` 与一个 `xml `）、`jp2i` 三个带哨兵的盒子——MuPDF 只认这三个位置，`xml `/`uuid` 放在签名盒子之后它读不出头。任务 3 的 `image_pdf()` 也用它。

`Jpeg2000StripTest(unittest.TestCase)` 的用例：

- `test_a_bare_codestream_is_left_alone`：`b"\xff\x4f\xff\x51" + b"\x00" * 40` → `None`。
- `test_only_the_four_required_boxes_survive_in_order_and_byte_for_byte`：`jp2_with_extra_boxes()` → 依次是签名、`ftyp`、`jp2h`、`jp2c` 四个盒子，字节与原文件里的一样；结果里没有任何 `SENTINEL`。
- `test_returns_none_when_there_is_nothing_to_remove`：签名 + ftyp + jp2h + jp2c → `None`。
- `test_a_last_box_with_length_zero_runs_to_the_end`：签名 + ftyp + jp2h + 长度写 0 的 `jp2c` → `None`；签名 + ftyp + jp2h + jp2c + 长度写 0 的 `xml `（载荷是哨兵）→ 前四个盒子。
- `test_a_box_with_a_64_bit_length_is_handled_whole`：签名 + ftyp + 64 位长度的 `uuid`（16 字节头、载荷 100 个 `S`）+ jp2h + jp2c → 签名 + ftyp + jp2h + jp2c；把 `jp2c` 也写成 64 位长度、后面跟一个 `xml ` 哨兵盒子 → 前三个 + 64 位写法的 `jp2c` 原样。
- `test_unreadable_structure_raises`：不以裸码流或签名盒子开头；盒子头不足 8 字节；盒子长度小于 8；盒子长度越过末尾；64 位长度的头部不足 16 字节；64 位长度小于 16——各抛 `ValueError`。
- `test_a_real_file_with_extra_boxes_still_decodes_to_the_same_pixels`：`jp2_tagged()` → 布置自证：插入前 `pymupdf.Pixmap(原文件字节)` 能解码；剥离后三个哨兵都不在；`pymupdf.Pixmap(剥离后)` 与 `pymupdf.Pixmap(原文件字节)` 的 `(width, height, n, samples)` 全同。

- [ ] **Step 2: 红 → Step 3: 实现** `_strip_jp2_metadata`（常量 `_JP2_SIGNATURE`、`_JP2_KEEP_BOXES`、`_UPLOAD_JP2_UNREADABLE`；顶层盒子逐个走，不进盒子内部）。
- [ ] **Step 4: 全套绿 + 变异自查**：留的盒子多加一个 `xml ` → 「只留四个」变红；长度 0 当成 8 → 「长度 0」变红；读不出来返回 `None` → 「读不出来」变红。
- [ ] **Step 5: 提交**：`feat(ocr): 上传件 JPEG 2000 容器只留四个必需盒子（纯函数）`

**订正（控制者 12-02 裁定，来自任务 2 评审的 ⚠️ 项；名字以提交为准）**

- **`jp2h` 的子盒子也要按白名单走**。只走顶层盒子时，嵌在图片头里的 `xml `、`uuid` 不会去掉，而 OpenJPEG 对 `jp2h` 里不认识的子盒子静默跳过——解得了、像素核对也过，照样外发。做法：`jp2h` 的子盒子只留 `ihdr`、`bpcc`、`colr`、`pclr`、`cmap`、`cdef`（常量 `_JP2_KEEP_HEADER_BOXES`），其余删；子盒子读不出来同样抛错；子盒子里长度 0 表示直到 `jp2h` 结束。走盒子的那段逻辑顶层与 `jp2h` 内共用一份（按字节区间走），不要复制两遍；只进 `jp2h` 这一层，`jp2c` 与其它盒子里面不动。
- 加用例：
  - 拼的：`jp2h` 里 `ihdr` + `colr` + `xml `(哨兵) + `uuid`(哨兵)，顶层另有一个要删的盒子 → 顶层只留四个、`jp2h` 里只留前两个，留下的字节原样；`jp2h` 里没有多余子盒子、顶层也没有 → `None`。
  - `jp2h` 的子盒子里 64 位长度一例、长度 0（直到 `jp2h` 结束）一例。
  - `jp2h` 里子盒子头不完整、长度越界 → 抛 `ValueError(_UPLOAD_JP2_UNREADABLE)`。
  - 真文件：Pillow 存的 JP2 在 `jp2h` 里（`colr` 之后）插一个带哨兵的 `xml `（`jp2h` 的长度字段跟着改）→ 布置自证原文件 MuPDF 解得开；剥离后与 Pillow 干净存出来的字节逐字节相同、解出来的像素相同。
- 另三条次要一并处理（任务 2 评审次要 1–3）：`test_unreadable_structure_raises` 里「盒子长度小于 8、后面恰好是完好的盒子」那例的注释写准（不拦的话是这 4 个字节被当成要删的盒子跳过去、不抛、返回新字节，不是返回 `None`）；64 位长度那条用例按简报字面改成同一条流里 64 位的 `uuid` 与 64 位的 `jp2c` 并存；真文件用例补两条断言——剥离后与干净文件逐字节相同、干净文件本身返回 `None`（`jp2_tagged()` 旁边加一个返回干净字节的夹具 `jp2_clean()`）。

### Task 3: 接进 `build_upload_pdf`——扫描图片对象、包装层、写回、核对、日志；整条链路与线上级用例

**Files:**
- Modify: `water-erp/services/ocr/online_ocr.py`（`build_upload_pdf` 的追加循环之后、`_save_for_upload(sub)` 之前加一行 `_strip_image_stream_metadata(sub)`；文档串补一段；新函数放在 `_save_for_upload` 之后）
- Test: `water-erp/services/ocr/test_online_ocr.py`（新类 `UploadImageStreamTest`，放在 `UploadSubPdfTest` 之后；夹具 `image_pdf()`、`dangling_pdf()`，辅助 `image_streams`、`image_pixels`、`image_stream_hits`）
- Test: `water-erp/services/ocr/test_main.py`（`annotated_pdf()` 第 1 页加一张带哨兵的图；`UPLOAD_LEAKS` 并入 `IMAGE_LEAKS`；`OnlineUploadContentTest` 的断言补图片流；新增一条「图片处理抛错就不上传」）

**Interfaces:**
- Consumes: `_strip_jpeg_metadata`、`_strip_jp2_metadata`（任务 1、2）与它们的夹具。
- Produces: `online_ocr._strip_image_stream_metadata(sub) -> int`——对上传用子 PDF 的每个 `/Subtype /Image` 流对象做一遍，返回改写了几张；任何一步出错抛 `ValueError`（消息常量 `_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED`、`_UPLOAD_IMAGE_UNREADABLE`、`_UPLOAD_IMAGE_UNDECODABLE`、`_UPLOAD_IMAGE_CHANGED`、`_UPLOAD_IMAGE_TOO_LARGE`，抛时带对象号）。常量 `_UPLOAD_VERIFY_MAX_BYTES = 1 << 30`。有改写时打一行 `logger.info("[online-ocr] upload images stripped jpeg=%d jp2=%d verified=%d", …)`。

- [ ] **Step 1: 写 `UploadImageStreamTest` 的夹具与用例**

夹具 `image_pdf() -> bytes`——四页，每页放得下的矩形里嵌图：

| 页 | 图 | 怎么造 |
|---|---|---|
| 1 | `tagged_jpeg()`，裸 DCT | `page.insert_image(rect, stream=…)` |
| 2 | `tagged_jpeg(progressive=True)`，Flate 包装 | 嵌入后 `doc.update_stream(xref, zlib.compress(doc.xref_stream_raw(xref)), compress=False)`，再 `/Filter` 写 `[/FlateDecode/DCTDecode]`、`/DecodeParms` 写 `[null << /ColorTransform 1 >>]` |
| 3 | 干净图 `jpeg_of(sample_image())`；非 JPEG 图（`page.insert_image(rect, stream=png_bytes)`，Pillow 存 PNG——进 PDF 后是没有 `/Filter` 的原始采样） | 不动它们 |
| 4 | `jp2_tagged()`；一张嵌在 Form XObject 里的 `tagged_jpeg(mode="CMYK")`（`inner = pymupdf.open()`，内页 `insert_image`，外页 `page.show_pdf_page(rect, inner, 0)`——图片是文档里独立的 `/Subtype /Image` 对象，只是页面经 Form 引用它） | 都要被处理到 |

夹具里凡是**从字节**加载带哨兵 JPEG 的地方——`image_pdf()` 的 `insert_image(rect, stream=tagged_jpeg(…))`（三处，含 Form 里那张）、`annotated_pdf()` 的那一处、以及任何 `pymupdf.Pixmap(tagged_jpeg())`——都要包在既有的 `quiet_mupdf()` 里（`test_online_ocr.py` 已有，`test_main.py` 已在导入）：夹具的 ICC 段是假的，MuPDF 从字节加载这张图时会往标准输出打一行 `MuPDF error: format error: cmsOpenProfileFromMem failed`（C 层直接写的，`contextlib.redirect_stdout` 拦不住），照常解码。经对象号取像素的 `pymupdf.Pixmap(doc, xref)`（`image_pixels`、生产的核对路径）不出声；干净图、PNG 不出声；JPEG 2000 那一处若出声，同样包住。全套输出除那 6 行既有告警外不该有任何别的行。

辅助（模块级，`test_main.py` 也用）：

- `image_streams(pdf_bytes) -> list[bytes]`：打开文档，按对象号升序取每个 `/Subtype /Image` 流对象的**编码字节**——先判 `xref_is_stream(xref)`、再读 `Subtype`（同实现的扫描顺序），`xref_stream_raw`；`/Filter` 里图片编码不是第一道时把前面的 Flate 解掉（zlib 头解不开就按裸 deflate）。
- `image_pixels(pdf_bytes) -> list[tuple]`：每个图片对象 `pymupdf.Pixmap(doc, xref)` 的 `(width, height, n, samples)`。比较时两边各自 `sorted(...)`——`insert_pdf` 搬对象的次序未必与源文档一致，顺序不作数。
- `image_stream_hits(pdf_bytes, needles: dict) -> list[str]`：在 `image_streams` 的每一段里找哨兵，返回命中的名字。

用例（`build`、`open` 两个辅助照 `UploadSubPdfTest`）：

- `test_upload_images_carry_no_sentinels_keep_what_decoding_needs_and_their_pixels`：布置自证——源里 `image_stream_hits(source, IMAGE_LEAKS)` 命中全部六个名字、`IMAGE_KEEPS` 的两个值在源里；`build(source, (0, 3))` 后：`image_stream_hits(upload, IMAGE_LEAKS) == []`；JFIF 在第 1 页那张的编码字节里、ICC 在四张 JPEG 的编码字节里；`sorted(image_pixels(upload)) == sorted(image_pixels(source))`（逐字节）；`len(image_streams(upload)) == 6`。
- `test_a_flate_wrapped_jpeg_becomes_plain_dct_with_its_own_decode_parms`：`image_pdf()` 第 2 页那张图在源里 `/Filter` 是 `[/FlateDecode/DCTDecode]`（布置自证）；上传里按页面找它（`open(upload)[1].get_images(full=True)`，这一页只有这一张）：`/Filter` 是 `/DCTDecode`（类型 `name`），`/DecodeParms` 是 `<< /ColorTransform 1 >>`（类型 `dict`），编码字节里没有哨兵、以 `JPEG_EOI` 结尾。再拿 `/DecodeParms` 写 `[null null]` 的一张（同样包装）做一遍：`/DecodeParms` 的类型是 `null`。
- `test_clean_and_non_jpeg_images_are_left_byte_identical`：第 3 页两张图在上传里的编码字节与源里逐字节相同，`/Filter` 不变。
- `test_an_image_inside_a_form_xobject_is_treated_too`：布置自证——源里第 4 页经 Form 引用的那张（`open(source)[3].get_images(full=True)` 取对象号）编码字节里有哨兵；上传里分量数是 4（CMYK）的那一段图片流没有哨兵、以 `JPEG_EOI` 结尾。
- `test_the_source_document_is_left_as_it_was_including_image_streams`：在还开着的 `doc` 上 `build_from(doc, (0, 3))` 两次，前后 `object_sources(doc)` 相同、每个图片对象的 `xref_stream_raw` 相同、两次构建的字节相同。
- `test_common_rewrites_are_not_decoded_and_uncommon_ones_are_verified`：`patch.object(pymupdf, "Pixmap", wraps=pymupdf.Pixmap)` 作探针——`image_pdf()` 里少见结构有两张（渐进式、JP2 容器）→ 探针被调 4 次；只用第 1 页与第 3 页构建（只有常见结构）→ 探针被调 0 次。
- `test_an_image_whose_pixels_change_is_never_uploaded`：`patch.object(online_ocr, "_strip_jpeg_metadata", return_value=(另一张同尺寸不同画面的 JPEG 字节, True))`（另一张：`jpeg_of(sample_image().transpose(PIL.Image.FLIP_LEFT_RIGHT))`），构建第 1 页 → 抛 `ValueError`，消息含 `online_ocr._UPLOAD_IMAGE_CHANGED`。
- `test_an_image_that_cannot_be_decoded_for_verification_raises`：`patch.object(pymupdf, "Pixmap", side_effect=RuntimeError("解不了"))`，构建第 2 页（少见结构）→ `ValueError`，消息含 `_UPLOAD_IMAGE_UNDECODABLE`。
- `test_an_image_too_large_to_verify_raises`：`patch.object(online_ocr, "_UPLOAD_VERIFY_MAX_BYTES", 16)`，构建第 2 页 → `ValueError`，消息含 `_UPLOAD_IMAGE_TOO_LARGE`；构建第 1 页（常见结构，不核对）照常成功。
- `test_an_unsupported_wrapper_raises`：把一张图改成 `[/ASCII85Decode/DCTDecode]`（载荷 `base64.a85encode(原字节, adobe=True)`）→ `ValueError`，消息含 `_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED` 与 `ASCII85Decode`。
- `test_an_image_stream_that_cannot_be_read_raises`：一张图的流换成不以 SOI 开头的字节（`b"\x00\x01" + JPEG_EOI`），`/Filter` 仍是 `/DCTDecode` → `ValueError`，消息含 `_UPLOAD_JPEG_UNREADABLE`。
- `test_a_truncated_image_is_rewritten_and_verified`：`tagged_jpeg()` 去掉末尾的 `JPEG_EOI` 与尾巴 → 上传里这段以扫描数据的最后一字节结尾（没有 `EOI`）、没有哨兵；探针被调 2 次。
- `test_one_log_line_counts_what_was_rewritten`：`assertLogs("online_ocr", level="INFO")` 下 `build(source, (0, 3))` → 恰好一行，含 `stripped jpeg=`；只用第 3 页（两张图都没有可改写的）构建 → 没有这一行（`assertNoLogs`）。

夹具 `dangling_pdf() -> bytes`（模块级）：一页，放一张 `tagged_jpeg()`；再建一个空对象（`empty = doc.get_new_xref()`、`doc.update_object(empty, "null")`），在页面的 XObject 资源字典里加一项 `Dangling` 指向它——资源字典是间接对象就设在它上面（`xref_set_key(那个号, "Dangling", f"{empty} 0 R")`），是内联的就设在页面对象上（路径 `XObject/Dangling`）；带间接对象的路径 `xref_set_key` 会抛 `path to … has indirects`，所以要先看 `Resources`、`XObject` 各自是 `xref` 还是 `dict`。`insert_pdf` 把这个引用原样搬进子 PDF，子 PDF 里对应的就是空号。

- `test_a_dangling_object_copied_from_the_source_does_not_stop_the_upload`：先用 `patch.object(online_ocr, "_save_for_upload", spying_save)` 包一层做布置自证——`spying_save(sub)` 里数子 PDF 的空号（`xref_is_stream(xref)` 是 `False`、而 `xref_get_key(xref, "Subtype")` 抛错的号），记下后再调原来的 `_save_for_upload`。断言：至少有一个空号；`build(source, (0, 0))` 不抛错；`image_stream_hits(upload, IMAGE_LEAKS) == []`；`len(image_streams(upload)) == 1`。

- [ ] **Step 2: 跑新类，确认全红**

- [ ] **Step 3: 改 `test_main.py`**

- `annotated_pdf()`：第 1 页右下空白处（`pymupdf.Rect(430, 600, 580, 820)`，先确认那里没有别的注释）`insert_image(rect, stream=tagged_jpeg())`——在直接改对象那一步之前做。文档串补一句。
- `UPLOAD_LEAKS` 并入 `IMAGE_LEAKS` 的六项（在字典定义之后、两段 `for` 循环之后：`UPLOAD_LEAKS.update(IMAGE_LEAKS)`）。
- `OnlineUploadContentTest.assert_upload_carries_only_visible_content` 补两条：`image_stream_hits(uploaded, IMAGE_LEAKS) == []`（逐条图片流看编码字节——`object_hits` 看到的是解码后的像素，查不到 JPEG 段里的哨兵）；`image_pixels(uploaded) == ([那一张图的像素] if 1 in pages else [])`，那一张图的像素取 `decoded_by_mupdf(tagged_jpeg())`（任务 1 的夹具，已静音；从字节取与经对象号取到的像素相同——控制者 12-02 实测）。
- 新用例 `test_nothing_is_uploaded_when_the_image_treatment_fails`：`patch.object(online_ocr, "_strip_image_stream_metadata", side_effect=ValueError("图片处理失败"))`，照 `test_nothing_is_uploaded_when_the_annotation_treatment_fails` 的写法——端点一个请求都没收到、整份文档走本机、一条含 `ValueError` 的 ERROR 日志。

- [ ] **Step 4: 跑全套**（既有 230 条 + 新增），全绿。`annotated_pdf()` 多了一张图，若既有用例有变红的，按 Global Constraints 处理（如实报告，不改松断言）。

- [ ] **Step 5: 实现** `_strip_image_stream_metadata` 与取像素的辅助（算法见 Spec 第 5 节「我的裁定 1、4、5」）。要点：

- 逐个对象号扫到底：`range(1, sub.xref_length())`。**先判是不是流对象**（`sub.xref_is_stream(xref)`）——不是流的跳过，再读 `Subtype`，不是 `/Image` 的跳过。顺序不能反（见 Global Constraints 的「空号」）：先按键读，本机语料里 4 份文档会整份被打回本机。过了这两道闸之后读键出错（`Filter`、`DecodeParms`）就让异常上抛——上传用子 PDF 是刚建出来的，流对象读不出键不该发生；发生了就不上传。
- `/Filter` 的值里按 `/名字` 取出各道（名字或数组都这样取），缩写归一：`DCT*` 是 DCT、`JPX*` 是 JPX、`Fl`/`Flate*` 是 Flate。没有 DCT/JPX 的图片（Flate、CCITT、JBIG2 的原始数据）不动。图片编码不是最后一道、或它前面不是「没有」也不是「只有一道 Flate」→ `_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED`（消息里带原来的 `/Filter` 源码）。
- 编码字节：`xref_stream_raw`；有 Flate 包装就 `zlib.decompress`，抛 `zlib.error` 再按裸 deflate（`zlib.decompressobj(-15)`）试一次，还不行 → `_UPLOAD_IMAGE_UNREADABLE`。
- 在改写**之前**取 `/Filter`、`/DecodeParms` 两对 `(kind, value)`（`update_stream` 会删掉它们）。
- 少见结构的先解码取一份像素；`len(samples) > _UPLOAD_VERIFY_MAX_BYTES` → `_UPLOAD_IMAGE_TOO_LARGE`。
- `sub.update_stream(xref, new, compress=False)`；`sub.xref_set_key(xref, "Filter", "/DCTDecode")`（JPX 写 `/JPXDecode`）；`/DecodeParms` 按 Global Constraints 的规则写回（按位置取图片编码自己那一项：字典源码或 `null`；订正：不再取最后一项，以全局约束为准）。
- 少见结构的再解码一次，五项全同才放行；解码这一步的任何异常 → `_UPLOAD_IMAGE_UNDECODABLE`（`raise … from exc`）。解码写成 `pymupdf.Pixmap(sub, xref)`（经模块属性调用，不要 `from pymupdf import Pixmap`——用例靠替换 `pymupdf.Pixmap` 做探针与故障注入）；上限在解码**之前**判。
- `build_upload_pdf` 的文档串补一句：图片流里的附属信息也在这里去掉，读不出、核对不过同样上抛。

- [ ] **Step 6: 全套绿 + 变异自查**：

| 变异 | 应当变红 |
|---|---|
| `update_stream` 之后不写回 `/Filter` | 像素用例（`…keep_what_decoding_needs_and_their_pixels`）、`test_main` 的三条线上级用例 |
| `update_stream` 之后不写回 `/DecodeParms`（原来不是数组时有值的情况） | Flate 包装用例 |
| 包装层的判定放开（什么包装层都当作没有） | 不认识的包装层用例 |
| 少见结构也不解码核对 | 探针用例、像素变了用例、解不了用例、太大用例 |
| 常见结构也解码核对 | 探针用例（0 次那一条） |
| 核对时不比像素字节、只比宽高 | 像素变了用例 |
| 不扫 Form XObject 里的图（改成只扫页面直接引用的图） | Form 里那张的用例 |
| 把 `_UPLOAD_VERIFY_MAX_BYTES` 的判断挪到解码之后再去比较 | ——不红也没关系（内存已经付出去了）；挪到解码**之前**是对的，核对一下代码是这样 |
| 先读键、再判是不是流（或干脆不判是不是流） | 空号用例（`test_a_dangling_object_…`：读键抛错 → 构建抛错） |

- [ ] **Step 7: 提交**：`feat(ocr): 上传件图片流去附属信息接进 build_upload_pdf，少见结构改写后核对像素`
**订正（12-02 执行中的裁定，以这里为准）**

- `annotated_pdf()` 在 `test_online_ocr.py` 里（上面写在 `test_main.py` 是写错了）；图放 `Rect(430, 600, 530, 820)`
  （上面写的 `(430, 600, 580, 820)` 压着一条便签），并补一条布置自证用例（R-24）。
- 「两次构建的字节相同」改成「除文件标识 `/ID` 外逐字节相同」——MuPDF 每次保存都新生成 `/ID`（R-25）。
- 大小的上限两道都做（R-26）：Step 5 首条「先解码取一份像素」与末条「上限在解码之前判」互相打架，两样都做——解码之前
  先读图片头（`extract_image` 报的宽 × 高 × 分量数，不解码）判，超限不解码就抛；解码之后按实际 `len(samples)` 再核
  一遍；读图片头出异常按「解不了」抛 `_UPLOAD_IMAGE_UNDECODABLE`，分量数读不准（调色板色的图）不算出错。
- 两个纯函数抛的 `ValueError` 原样上抛、后面带对象号（消息里保留常量那句话）；返回 `None` 或字节相同的不写回、不计数、
  不核对；日志行只在至少改写了一张时打，`verified=` 是核对过像素的张数。JPEG 2000 容器只要被改写就核对像素
  （`_strip_jp2_metadata` 的返回值不带「是否少见」）。
- 包装层只认 zlib 头（R-28）；写回规则、`/DecodeParms` 按位置取、第六个消息常量 `_UPLOAD_STREAM_KIND_UNREADABLE`、
  不是图片的流 `/Filter` 读不出来跳过——见全局约束（R-29～R-33）。
- 探针不用 `patch.object(pymupdf, "Pixmap", wraps=…)`：PyMuPDF 的 `Pixmap.__init__` 拿模块里的名字做 `isinstance`，
  换成 MagicMock 后构造先抛——换进一个真子类计数。
- 「源码残缺的 `/DecodeParms` 数组」造不出来（MuPDF 在 `xref_set_key` 时就拒收），不做这一例。
- 边界（写进 `ARCHITECTURE.md`，不改代码）：`main._sub_pdf` 整段构建那条路在构建期间内存多占至多一份「改写后的图片
  字节总量」（合成 271 MB 文档实测多 221 MB，不是泄漏；分份路径每份 ≤ 40 MB 无碍），耗时约每 GB 0.4 秒；将被回收的
  无主图片也会被处理一遍，它要是坏了或属于少见结构而解不出来，会让整份落本机。


---

### 控制者自留（不派给实现者）

- 实现合进分支后，用实现本身在本机语料上重跑 Spec 第 4 节的普查（只出计数）：像素不一致 0、抛错 0、要核对的张数与预期相符。
- 文档：`online_ocr.py` 模块文档串的「不带」清单、`services/ocr/ARCHITECTURE.md` §3 的「上传的子 PDF 不带什么」、根 `CLAUDE.md` 的 OCR 段（经 Bash 脚本改）、上一份计划执行记录里的边界项。
- 合回主干、推送：问过用户再做。
