"""在线补救的一步：整页重发两回都复读的页，先转正、再切开分开发。

同一个端点、同两个字段，换输入形态就不容易复读（2026-12-04 在五份真实难页上的实验，数据记在
ARCHITECTURE.md「难页补救」一节）：
- 横着扫的页：转正后整页发一次，每次都正常结束；
- 不转正的整页三十次里只有七次正常；上下两条切开各发一次，十条里六条正常，复读的那条换成红通道再发一次就十条里七条；
- 四块虽然几乎都正常，但会把跨中线的行切断，认得还没有上下两条准——所以只切一刀。

这一步不碰端点客户端：`resend` 由调用方给（限流、失败语义都在它那里），这里只管发什么、什么算救回。
"""
import asyncio
import logging

from page_image import red_channel, rotate_cw, split_strips, to_png
from text_fusion import merge_strip_texts

logger = logging.getLogger(__name__)


async def _orientation(orient, page_image, page_no: int) -> int:
    """页面顺时针转多少度就正。没给判朝向的、判不出的、判的时候出错的：都是 0。"""
    if orient is None:
        return 0
    try:
        return int(await orient(page_image)) % 360
    except Exception as exc:  # 判朝向只是锦上添花：出错不当转（CancelledError 不是 Exception，照常上抛）
        logger.warning("remediate page=%s: orientation detection raised %s; page sent as is",
                       page_no, type(exc).__name__)
        return 0


async def rescue_by_regions(resend, page_image, stem: str, page_no: int, orient=None) -> dict:
    """转正 → 转正后的整页发一次（只在判出转了的时候）→ 上下两条同时发 → 还复读的那条换红通道再发一次。

    `resend(filename, png_bytes, step)` 是异步的，返回可见文字；None 表示这一条复读或没发成。
    → {"text": 救回的整页文本（没救回是空串）,
       "remediation": "upright" / "strips" / "strips_red"，没救回是 None,
       "rotation": 这一页转了多少度,
       "partial": 在线正常结束、但另一条没认出来的那几条——留给本机多路当一路读数}
    """
    rotation = await _orientation(orient, page_image, page_no)
    upright = rotate_cw(page_image, rotation) if rotation else page_image
    if rotation:
        whole = await resend(f"{stem}-upright.png", to_png(upright), "upright")
        if whole is not None:
            return {"text": whole, "remediation": "upright", "rotation": rotation, "partial": []}
    (_name, _box, top), (_name, _box, bottom) = split_strips(upright)
    top_text, bottom_text = await asyncio.gather(
        resend(f"{stem}-strip-top.png", to_png(top), "strip-top"),
        resend(f"{stem}-strip-bot.png", to_png(bottom), "strip-bot"),
    )
    used_red = False
    if top_text is None:
        top_text = await resend(f"{stem}-red-top.png", to_png(red_channel(top)), "red-top")
        used_red = top_text is not None
    if bottom_text is None:
        bottom_text = await resend(f"{stem}-red-bot.png", to_png(red_channel(bottom)), "red-bot")
        used_red = used_red or bottom_text is not None
    partial = [text for text in (top_text, bottom_text) if text is not None]
    if len(partial) < 2:
        return {"text": "", "remediation": None, "rotation": rotation, "partial": partial}
    return {
        "text": merge_strip_texts(top_text, bottom_text),
        "remediation": "strips_red" if used_red else "strips",
        "rotation": rotation,
        "partial": [],
    }
