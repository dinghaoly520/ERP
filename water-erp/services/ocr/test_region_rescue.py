#!/usr/bin/env python3
"""在线补救「转正整页、上下两条」一步的单元测试：发几次、发什么形状的图、什么算救回。

端点与朝向判定都是替身；图是脚本自己画的白页。
"""
import asyncio
import io
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PIL import Image

from region_rescue import rescue_by_regions

TOP = "第一行\n第二行\n第三行\n第四行"
BOTTOM = "第四行\n第五行\n第六行"
MERGED = "第一行\n第二行\n第三行\n第四行\n第五行\n第六行"


def page(width=1000, height=2000):
    return Image.new("RGB", (width, height), (255, 255, 255))


class FakeResend:
    """按上传文件名给结果的重发替身：没预设的（结果 None）就是这一条复读或失败。记下每次收到的图。"""

    def __init__(self, **outcomes):
        self.outcomes = outcomes
        self.calls = []          # (文件名, 步骤名, 图的宽高, 颜色模式)

    async def __call__(self, filename, data, step):
        assert data.startswith(b"\x89PNG"), "发出去的必须是 PNG"
        with Image.open(io.BytesIO(data)) as img:
            assert not img.info, f"PNG 里不该带附加信息：{sorted(img.info)}"
            self.calls.append((filename, step, img.size, img.mode))
        return self.outcomes.get(filename)


async def sideways(_image):
    return 90


async def broken(_image):
    raise RuntimeError("detector down")


class RescueByRegionsTest(unittest.TestCase):
    def rescue(self, resend, image=None, orient=None):
        """跑一步分条补救，返回 (结果, 发出去的调用)。"""
        result = asyncio.run(rescue_by_regions(resend, image or page(), "page-0007", 7, orient=orient))
        return result, getattr(resend, "calls", [])

    def test_an_upright_page_goes_out_as_two_overlapping_strips_and_comes_back_merged(self):
        resend = FakeResend(**{"page-0007-strip-top.png": TOP, "page-0007-strip-bot.png": BOTTOM})
        image = page()
        result, calls = self.rescue(resend, image=image)
        self.assertEqual(result, {"text": MERGED, "remediation": "strips", "rotation": 0, "partial": []})
        self.assertEqual(calls, [
            ("page-0007-strip-top.png", "strip-top", (1000, 1100), "RGB"),
            ("page-0007-strip-bot.png", "strip-bot", (1000, 1100), "RGB"),
        ])
        self.assertEqual(image.size, (1000, 2000), "调用方给的图不该被改动")

    def test_the_two_strips_are_sent_at_the_same_time(self):
        started, finished = [], []

        async def resend(filename, data, step):
            resend.calls.append(step)
            started.append((step, len(finished)))
            await asyncio.sleep(0.01)
            finished.append(step)
            return TOP if step == "strip-top" else BOTTOM

        resend.calls = []

        result, _calls = self.rescue(resend)
        self.assertEqual(result["remediation"], "strips")
        self.assertEqual(started, [("strip-top", 0), ("strip-bot", 0)], "第二条开始发的时候第一条还没回来")

    def test_a_looping_strip_is_resent_once_as_its_red_channel(self):
        resend = FakeResend(**{"page-0007-red-top.png": TOP, "page-0007-strip-bot.png": BOTTOM})
        result, calls = self.rescue(resend)
        self.assertEqual(result, {"text": MERGED, "remediation": "strips_red", "rotation": 0, "partial": []})
        self.assertEqual([step for _n, step, _s, _m in calls], ["strip-top", "strip-bot", "red-top"])

    def test_the_red_channel_strip_covers_the_same_part_of_the_page(self):
        resend = FakeResend(**{"page-0007-strip-top.png": TOP, "page-0007-red-bot.png": BOTTOM})
        _result, calls = self.rescue(resend)
        plain = next(call for call in calls if call[1] == "strip-bot")
        red = next(call for call in calls if call[1] == "red-bot")
        self.assertEqual(red[0], "page-0007-red-bot.png")
        self.assertEqual((red[2], red[3]), (plain[2], "L"))

    def test_when_both_strips_loop_nothing_is_rescued(self):
        resend = FakeResend()
        result, calls = self.rescue(resend)
        self.assertEqual(result, {"text": "", "remediation": None, "rotation": 0, "partial": []})
        self.assertEqual([step for _n, step, _s, _m in calls], ["strip-top", "strip-bot", "red-top", "red-bot"])

    def test_a_strip_that_came_back_is_handed_to_the_local_engine_as_one_more_reading(self):
        resend = FakeResend(**{"page-0007-strip-top.png": TOP})
        result, calls = self.rescue(resend)
        self.assertEqual(result, {"text": "", "remediation": None, "rotation": 0, "partial": [TOP]})
        self.assertEqual([step for _n, step, _s, _m in calls], ["strip-top", "strip-bot", "red-bot"])

    def test_a_sideways_page_is_turned_and_sent_whole_first(self):
        resend = FakeResend(**{"page-0007-upright.png": MERGED})
        result, calls = self.rescue(resend, orient=sideways)
        self.assertEqual(result, {"text": MERGED, "remediation": "upright", "rotation": 90, "partial": []})
        self.assertEqual(calls, [("page-0007-upright.png", "upright", (2000, 1000), "RGB")])

    def test_when_the_upright_page_still_loops_the_strips_are_cut_from_the_upright_page(self):
        resend = FakeResend(**{"page-0007-strip-top.png": TOP, "page-0007-strip-bot.png": BOTTOM})
        result, calls = self.rescue(resend, orient=sideways)
        self.assertEqual(result["remediation"], "strips")
        self.assertEqual(result["rotation"], 90)
        self.assertEqual([(step, size) for _n, step, size, _m in calls],
                         [("upright", (2000, 1000)), ("strip-top", (2000, 550)), ("strip-bot", (2000, 550))])

    def test_an_upside_down_page_is_turned_180(self):
        async def upside_down(_image):
            return 180

        resend = FakeResend(**{"page-0007-upright.png": MERGED})
        result, _calls = self.rescue(resend, orient=upside_down)
        self.assertEqual((result["remediation"], result["rotation"]), ("upright", 180))

    def test_an_orientation_failure_means_no_turn_and_a_warning(self):
        resend = FakeResend(**{"page-0007-strip-top.png": TOP, "page-0007-strip-bot.png": BOTTOM})
        with self.assertLogs("region_rescue", level="WARNING") as logs:
            result, _calls = self.rescue(resend, orient=broken)
        self.assertEqual((result["rotation"], result["remediation"]), (0, "strips"))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("RuntimeError", logs.output[0])

    def test_what_goes_out_after_the_turn_really_is_upright(self):
        """横着扫的页：字行在图上是竖的；转正后发出去的条里它是横的。"""
        image = page(400, 800)
        for y in range(60, 340, 1):            # 一条竖的黑杠 = 原页上的一行横字
            for x in range(300, 360, 3):
                image.putpixel((x, y), (0, 0, 0))
        seen = {}

        async def resend(filename, data, step):
            resend.calls.append(step)
            if step == "strip-bot":
                with Image.open(io.BytesIO(data)) as img:
                    seen[step] = img.copy()
                return BOTTOM
            return None

        resend.calls = []
        result, calls = self.rescue(resend, image=image, orient=sideways)
        self.assertEqual(result["partial"], [BOTTOM])
        bottom = seen["strip-bot"]
        self.assertEqual(bottom.size, (800, 220))
        black = [(x, y) for y in range(bottom.size[1]) for x in range(bottom.size[0])
                 if bottom.getpixel((x, y)) == (0, 0, 0)]
        xs, ys = [p[0] for p in black], [p[1] for p in black]
        self.assertGreater(max(xs) - min(xs), 200)      # 横着的一条
        self.assertLess(max(ys) - min(ys), 70)
        self.assertEqual(len(calls), 4)                 # 转正整页、两条、上条的红通道各发了一次


if __name__ == "__main__":
    unittest.main()
