#!/usr/bin/env python3
"""页面朝向判定的单元测试：字行是横的还是竖的（投票）、哪头朝上（引擎自带的 0/180 分类器）。

引擎一律用替身；判不出、引擎不支持、出错都按「不用转」。
"""
import logging
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np
from PIL import Image

from ocr_engine import detect_page_rotation
from page_orientation import (
    MIN_TOTAL_WEIGHT,
    decide_axis,
    decide_flip,
    line_axis_vote,
    page_rotation,
    rotation_cw_to_upright,
)


def box(x, y, w, h):
    """文字框：图像坐标下的 左上、右上、右下、左下（引擎给的次序，与字行方向无关）。"""
    return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]


def horizontal_boxes():
    return [box(10, 10, 200, 30), box(10, 60, 180, 28), box(10, 110, 220, 30)]


def vertical_boxes():
    """同一页横着扫：字行在图上是竖的。"""
    return [box(10, 10, 30, 200), box(60, 10, 28, 180), box(110, 10, 30, 220)]


class LineAxisVoteTest(unittest.TestCase):
    def test_counts_the_long_edge_of_each_box_on_its_axis(self):
        self.assertEqual(line_axis_vote(horizontal_boxes()), (600.0, 0.0))
        self.assertEqual(line_axis_vote(vertical_boxes()), (0.0, 600.0))
        self.assertEqual(line_axis_vote(horizontal_boxes()[:1] + vertical_boxes()[:1]), (200.0, 200.0))

    def test_boxes_too_small_to_be_a_line_of_text_are_ignored(self):
        self.assertEqual(line_axis_vote([box(0, 0, 8, 4), box(0, 0, 100, 2)]), (0.0, 0.0))
        self.assertEqual(line_axis_vote([]), (0.0, 0.0))

    def test_boxes_given_as_floats_or_arrays_work(self):
        self.assertEqual(line_axis_vote([np.array(horizontal_boxes()[0], dtype=np.float32)]), (200.0, 0.0))


class DecideAxisTest(unittest.TestCase):
    def test_horizontal_wins_vertical_wins_or_neither(self):
        self.assertEqual(decide_axis(300, 50), 0)
        self.assertEqual(decide_axis(50, 300), 90)
        self.assertIsNone(decide_axis(100, 100))
        self.assertIsNone(decide_axis(300, 200))       # 60% 对 40%：说不清

    def test_too_little_text_to_tell(self):
        self.assertIsNone(decide_axis(20, 3))
        self.assertTrue(20 + 3 < MIN_TOTAL_WEIGHT)


class DecideFlipTest(unittest.TestCase):
    def test_labels_are_weighted_by_how_wide_the_line_is(self):
        self.assertFalse(decide_flip([("0", 0.99, 100), ("0", 0.99, 80), ("180", 0.95, 20)]))
        self.assertTrue(decide_flip([("180", 0.95, 180), ("0", 0.99, 100)]))

    def test_a_low_confidence_call_either_way_is_ignored(self):
        self.assertFalse(decide_flip([("180", 0.8, 100), ("180", 0.6, 100)]))
        self.assertFalse(decide_flip([("0", 0.3, 100)]))
        self.assertFalse(decide_flip([]))

    def test_labels_given_as_lists_or_arrays_work(self):
        self.assertTrue(decide_flip([np.array(["180", 0.99], dtype=object), ["180", 0.97]]))
        # 没给宽度：每行算一样宽
        self.assertTrue(decide_flip([["180", 0.99], ["180", 0.97], ["0", 0.99]]))


class CombineTest(unittest.TestCase):
    def test_axis_and_flip_add_up(self):
        self.assertEqual([rotation_cw_to_upright(0, False), rotation_cw_to_upright(0, True),
                          rotation_cw_to_upright(90, False), rotation_cw_to_upright(90, True)],
                         [0, 180, 90, 270])


class FakeRapid:
    """判朝向用到的引擎内部三样：找文字框、裁字行、判 0/180。竖长的图当成横着扫的页。"""

    def __init__(self, flip="0", fail=False, with_internals=True, boxes=None):
        self.flip = flip
        self.fail = fail
        self.with_internals = with_internals
        self.boxes = boxes        # 另给一套文字框（不给就按图的宽高判横竖）
        self.detected = []        # 每次找文字框时图的 (高, 宽)

    def __call__(self, arr, use_det=True, use_cls=False, use_rec=False):
        if self.fail:
            raise RuntimeError("engine down")
        assert (use_det, use_cls, use_rec) == (True, False, False), "只找文字框，不分类、不认字"
        self.detected.append(arr.shape[:2])
        if self.boxes is not None:
            return self.boxes, None, None
        return (vertical_boxes() if arr.shape[0] > arr.shape[1] else horizontal_boxes()), None, None

    def get_crop_img_list(self, arr, boxes):
        return [np.zeros((12, 40 * (i + 1), 3), dtype=np.uint8) for i in range(len(boxes))]

    def text_cls(self, crops):
        return crops, [[self.flip, 0.99] for _ in crops], 0.0


def wrapper(fake):
    engine = types.SimpleNamespace()
    if fake.with_internals:
        engine._engine = fake
    return engine


def page(height, width):
    return Image.new("RGB", (width, height), (255, 255, 255))


class PageRotationTest(unittest.TestCase):
    """纯逻辑：找文字框与判 0/180 由外面传进来。"""

    def test_an_upright_page_needs_no_turn_and_classifies_once(self):
        calls = []

        def detect(arr):
            calls.append(arr.shape[:2])
            return horizontal_boxes()

        arr = np.zeros((200, 300, 3), dtype=np.uint8)
        self.assertEqual(page_rotation(arr, detect, lambda a, boxes: [("0", 0.99, 100)]), 0)
        self.assertEqual(calls, [(200, 300)])

    def test_a_sideways_page_is_turned_clockwise_before_the_flip_check(self):
        shapes, flat_shapes = [], []

        def detect(arr):
            shapes.append(arr.shape[:2])
            return vertical_boxes() if arr.shape[0] > arr.shape[1] else horizontal_boxes()

        def classify(arr, boxes):
            flat_shapes.append(arr.shape[:2])
            return [("0", 0.99, 100)]

        arr = np.zeros((300, 200, 3), dtype=np.uint8)
        self.assertEqual(page_rotation(arr, detect, classify), 90)
        self.assertEqual(shapes, [(300, 200), (200, 300)])
        self.assertEqual(flat_shapes, [(200, 300)])

    def test_a_sideways_page_the_other_way_round(self):
        detect = _in_turn([vertical_boxes(), horizontal_boxes()])
        arr = np.zeros((300, 200, 3), dtype=np.uint8)
        self.assertEqual(page_rotation(arr, detect, lambda a, boxes: [("180", 0.99, 100)]), 270)

    def test_an_upside_down_page(self):
        self.assertEqual(page_rotation(np.zeros((200, 300, 3), np.uint8), lambda arr: horizontal_boxes(),
                                      lambda a, boxes: [("180", 0.99, 100)]), 180)

    def test_too_little_text_means_no_turn_and_no_flip_check(self):
        def forbid(*_args):
            raise AssertionError("字太少时不该再判哪头朝上")

        arr = np.zeros((200, 300, 3), np.uint8)
        self.assertEqual(page_rotation(arr, lambda arr: [box(0, 0, 20, 6)], forbid), 0)

    def test_nothing_found_after_turning_still_reports_the_turn(self):
        arr = np.zeros((300, 200, 3), np.uint8)
        self.assertEqual(page_rotation(arr, _in_turn([vertical_boxes(), []]), forbid_flip), 90)


def forbid_flip(*_args):
    raise AssertionError("放平后没找到字，不该判哪头朝上")


def _in_turn(results: list):
    """按调用次序给结果的假「找文字框」。"""
    steps = iter(results)
    return lambda _arr: next(steps)


class DetectPageRotationTest(unittest.TestCase):
    """引擎接线：只用到 RapidOCR 包装对象里的原始引擎；不加载真模型。"""

    def test_four_orientations(self):
        self.assertEqual(detect_page_rotation(page(200, 300), wrapper(FakeRapid("0"))), 0)
        self.assertEqual(detect_page_rotation(page(200, 300), wrapper(FakeRapid("180"))), 180)
        self.assertEqual(detect_page_rotation(page(300, 200), wrapper(FakeRapid("0"))), 90)
        self.assertEqual(detect_page_rotation(page(300, 200), wrapper(FakeRapid("180"))), 270)

    def test_a_numpy_array_or_a_grayscale_image_works_too(self):
        self.assertEqual(detect_page_rotation(np.zeros((200, 300), np.uint8), wrapper(FakeRapid("0"))), 0)
        self.assertEqual(detect_page_rotation(Image.new("L", (300, 200), 255), wrapper(FakeRapid("0"))), 0)

    def test_an_engine_failure_means_no_turn_and_a_warning(self):
        with self.assertLogs("ocr_engine", level="WARNING") as logs:
            self.assertEqual(detect_page_rotation(page(300, 200), wrapper(FakeRapid(fail=True))), 0)
        self.assertEqual(len(logs.output), 1)
        self.assertIn("朝向", logs.output[0])
        self.assertIn("RuntimeError", logs.output[0])

    def test_an_engine_without_the_needed_internals_means_no_turn(self):
        with self.assertLogs("ocr_engine", level="WARNING"):
            self.assertEqual(detect_page_rotation(page(300, 200), wrapper(FakeRapid(with_internals=False))), 0)

    def test_a_page_with_too_little_text_does_not_reach_the_flip_check(self):
        fake = FakeRapid("180", boxes=[box(0, 0, 20, 6)])
        self.assertEqual(detect_page_rotation(page(300, 200), wrapper(fake)), 0)
        self.assertEqual(len(fake.detected), 1)


if __name__ == "__main__":
    unittest.main()
