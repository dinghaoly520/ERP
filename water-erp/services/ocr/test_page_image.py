#!/usr/bin/env python3
"""页图预处理的单元测试：去红章、红通道、二值化、上下分条、转正、存成 PNG。

只用脚本自己画的像素，不含任何真实文件。
"""
import io
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PIL import Image

from page_image import (
    RED_DIFF_THRESHOLD,
    STRIP_OVERLAP,
    binarize,
    red_channel,
    remove_red,
    rotate_cw,
    split_strips,
    to_png,
)

RED = (220, 30, 30)          # 红章的颜色
INK = (20, 20, 20)           # 黑字
PAPER = (255, 255, 255)      # 白纸


def rgb(width, height, pixels):
    """pixels: {(x, y): (r, g, b)}，没写的位置是白纸。"""
    img = Image.new("RGB", (width, height), PAPER)
    for (x, y), color in pixels.items():
        img.putpixel((x, y), color)
    return img


class RemoveRedTest(unittest.TestCase):
    def test_red_pixels_turn_white_and_the_rest_keeps_its_brightness(self):
        img = rgb(4, 1, {(0, 0): RED, (1, 0): INK, (2, 0): (128, 128, 128), (3, 0): (30, 220, 30)})
        out = remove_red(img)
        self.assertEqual(out.mode, "L")
        self.assertEqual([out.getpixel((x, 0)) for x in range(4)], [255, 20, 128, 141])

    def test_dark_red_seal_strokes_are_removed_too(self):
        # 章画得厚的地方是暗红：按「偏红」判，不按亮度判
        out = remove_red(rgb(1, 1, {(0, 0): (120, 10, 10)}))
        self.assertEqual(out.getpixel((0, 0)), 255)

    def test_pinkish_paper_just_under_the_threshold_stays(self):
        at = RED_DIFF_THRESHOLD          # 刚好等于阈值：不算偏红
        under, over = (250, 250 - at, 250 - at), (250, 250 - at - 1, 250 - at - 1)
        out = remove_red(rgb(2, 1, {(0, 0): under, (1, 0): over}))
        self.assertNotEqual(out.getpixel((0, 0)), 255)
        self.assertEqual(out.getpixel((1, 0)), 255)

    def test_accepts_an_existing_grayscale_image(self):
        out = remove_red(Image.new("L", (2, 1), 77))
        self.assertEqual(out.mode, "L")
        self.assertEqual([out.getpixel((x, 0)) for x in range(2)], [77, 77])


class RedChannelTest(unittest.TestCase):
    def test_red_becomes_light_and_black_stays_dark(self):
        img = rgb(3, 1, {(0, 0): RED, (1, 0): INK, (2, 0): (30, 220, 30)})
        out = red_channel(img)
        self.assertEqual(out.mode, "L")
        self.assertEqual([out.getpixel((x, 0)) for x in range(3)], [220, 20, 30])


class BinarizeTest(unittest.TestCase):
    def test_a_middle_grey_goes_with_whichever_side_it_sits_closer_to_by_count(self):
        # 10 个暗点、30 个中间调、60 个亮点：中间调归到暗的那一边（两类之间的差距此时最大）
        img = Image.new("L", (100, 1), 230)
        for x in range(10):
            img.putpixel((x, 0), 60)
        for x in range(10, 40):
            img.putpixel((x, 0), 150)
        out = binarize(img)
        self.assertEqual((out.getpixel((0, 0)), out.getpixel((20, 0)), out.getpixel((50, 0))), (0, 0, 255))

    def test_output_is_black_and_white_with_text_dark_and_paper_light(self):
        img = Image.new("L", (60, 1), 245)
        for x in range(30):
            img.putpixel((x, 0), 40)
        img.putpixel((59, 0), 128)       # 灰的中间调归到两头
        out = binarize(img)
        self.assertEqual(out.mode, "L")
        values = {out.getpixel((x, 0)) for x in range(60)}
        self.assertEqual(values, {0, 255})
        self.assertEqual(out.getpixel((0, 0)), 0)
        self.assertEqual(out.getpixel((45, 0)), 255)


class SplitStripsTest(unittest.TestCase):
    def test_two_strips_overlap_in_the_middle_so_no_line_is_cut(self):
        height, width = 2000, 1000
        strips = split_strips(Image.new("RGB", (width, height), PAPER))
        self.assertEqual([name for name, _box, _img in strips], ["top", "bot"])
        boxes = [box for _name, box, _img in strips]
        overlap = boxes[0][3] - boxes[1][1]
        self.assertAlmostEqual(overlap / height, STRIP_OVERLAP, places=2)
        self.assertEqual((boxes[0][0], boxes[0][1]), (0, 0))
        self.assertEqual((boxes[1][2], boxes[1][3]), (width, height))
        # 一行字的高度不超过重叠带：不管落在页面的什么位置，都完整地在某一条里
        line_height = int(overlap * 0.75)
        for top in range(0, height - line_height, 3):
            self.assertTrue(
                any(box[1] <= top and top + line_height <= box[3] for box in boxes),
                f"一行字落在第 {top} 行时被切断",
            )

    def test_returned_images_match_their_boxes(self):
        img = rgb(100, 400, {(x, y): (x % 256, y % 256, 0) for x in range(100) for y in range(400)})
        for _name, box, strip in split_strips(img):
            self.assertEqual(strip.size, (box[2] - box[0], box[3] - box[1]))
            self.assertEqual(strip.getpixel((0, strip.size[1] - 1)), img.getpixel((0, box[3] - 1)))

    def test_a_very_short_page_still_gives_two_non_empty_strips_covering_everything(self):
        strips = split_strips(Image.new("RGB", (10, 3), PAPER))
        self.assertEqual(len(strips), 2)
        self.assertTrue(all(strip.size[1] >= 1 for _n, _b, strip in strips))
        self.assertEqual(min(box[1] for _n, box, _i in strips), 0)
        self.assertEqual(max(box[3] for _n, box, _i in strips), 3)


class RotateTest(unittest.TestCase):
    def test_90_degrees_moves_the_left_edge_to_the_top(self):
        img = rgb(2, 1, {(0, 0): INK})
        out = rotate_cw(img, 90)
        self.assertEqual(out.size, (1, 2))
        self.assertEqual([out.getpixel((0, y)) for y in range(2)], [INK, PAPER])

    def test_180_and_270(self):
        img = rgb(2, 1, {(0, 0): INK})
        self.assertEqual(rotate_cw(img, 180).getpixel((1, 0)), INK)
        self.assertEqual(rotate_cw(img, 270).getpixel((0, 1)), INK)

    def test_0_degrees_returns_the_same_pixels(self):
        img = rgb(2, 1, {(0, 0): INK})
        out = rotate_cw(img, 0)
        self.assertEqual(out.size, (2, 1))
        self.assertEqual([out.getpixel((x, 0)) for x in range(2)], [INK, PAPER])

    def test_turning_four_times_comes_back(self):
        img = rgb(3, 2, {(1, 0): RED, (2, 1): INK})
        out = img
        for _ in range(4):
            out = rotate_cw(out, 90)
        self.assertEqual(out.size, img.size)
        self.assertEqual((out.size, out.mode, out.tobytes()), (img.size, img.mode, img.tobytes()))


class ToPngTest(unittest.TestCase):
    def test_grayscale_survives_the_round_trip(self):
        img = Image.new("L", (4, 2), 200)
        data = to_png(img)
        self.assertTrue(data.startswith(b"\x89PNG"))
        back = Image.open(io.BytesIO(data))
        self.assertEqual(back.mode, "L")
        self.assertEqual((back.size, back.tobytes()), (img.size, img.tobytes()))

    def test_information_on_the_source_image_is_not_carried_along(self):
        img = Image.new("RGB", (3, 2), (10, 20, 30))
        img.info.update(dpi=(200, 200), icc_profile=b"fake-profile", Description="某某招标文件")
        back = Image.open(io.BytesIO(to_png(img)))
        self.assertEqual(back.info, {})
        self.assertEqual((back.size, back.tobytes()), (img.size, img.tobytes()))


if __name__ == "__main__":
    unittest.main()
