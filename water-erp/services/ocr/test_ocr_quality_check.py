#!/usr/bin/env python3
"""回归清单脚本的单元测试：合成样本是脚本自己画的（文字全是虚构的），识别引擎用替身。

真跑一遍引擎要半分钟、依赖识别模型——那是脚本自己的事（`python ocr_quality_check.py`），不进单元测试。
"""
import contextlib
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np
import pymupdf
from PIL import ImageFont

import ocr_quality_check as check

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLE_ORDER = [("seal", "红章压字"), ("turned", "横着扫"), ("upside", "倒着放"), ("grey", "叠灰字")]
_SAMPLES = None


def samples():
    """四个合成样本（只画一次，各条用例共用——按页对象认样本）。"""
    global _SAMPLES
    if _SAMPLES is None:
        _SAMPLES = check.synthetic_samples()
    return _SAMPLES


def sample_by(key):
    return [sample for sample in samples() if sample.key == key][0]


def red_pixels(page):
    """页图里明显偏红的像素数（与去红章用的同一个判据）。"""
    pix = page.get_pixmap(dpi=72)
    arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)[..., :3].astype(np.int32)
    return int(((arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])) > 40).sum())


def result_like(fields, **overrides):
    """五路都读全了的一份结果；可以改其中哪几路、判出的角度。"""
    full = "\n".join(value for _name, value in fields)
    result = check.PageResult(
        rotation=overrides.pop("rotation", 0),
        texts=overrides.pop("texts", [full] * 5),
        fused=overrides.pop("fused", full),
        added=overrides.pop("added", 0),
    )
    assert not overrides, f"没用上的参数：{sorted(overrides)}"
    return result


def without(fields, *names):
    return [(name, value) for name, value in fields if name not in names]


class FontTest(unittest.TestCase):
    def test_a_chinese_font_is_found_and_it_really_draws_chinese(self):
        try:
            path, index = check.find_cjk_font()
        except check.QualityCheckError as exc:
            self.skipTest(f"这台机器没有中文字体：{exc}")
        font = ImageFont.truetype(path, 40, index=index)
        box = font.getbbox("难页")
        self.assertGreater(box[2] - box[0], 40, "两个字画出来不该是空的")


class SyntheticSamplesTest(unittest.TestCase):
    def test_four_samples_in_a_fixed_order(self):
        self.assertEqual([(s.key, s.title) for s in samples()], SAMPLE_ORDER)

    def test_each_sample_says_how_it_should_be_turned(self):
        self.assertEqual([s.rotation for s in samples()], [0, 90, 180, 0])

    def test_fields_are_known_text_with_unique_names(self):
        for sample in samples():
            names = [name for name, _value in sample.fields]
            self.assertEqual(len(names), len(set(names)), sample.key)
            self.assertGreaterEqual(len(names), 10, sample.key)
            for _name, value in sample.fields:
                self.assertTrue(value.strip() and "\n" not in value, sample.key)
        # 叠灰字那一页另有三行小字
        self.assertEqual(len(sample_by("grey").fields), len(sample_by("seal").fields) + 3)

    def test_the_credit_code_on_the_sample_is_valid_and_clearly_fictitious(self):
        from text_fusion import uscc_check_digit_ok
        for sample in samples():
            for name, value in sample.fields:
                if name == "code":
                    code = value.split()[-1]
                    self.assertTrue(uscc_check_digit_ok(code), "样例里的统一社会信用代码校验位要对——合并规则认它")
                    self.assertTrue(code.startswith("91999999"), "登记机关与行政区划用 999999，不对应任何真实单位")

    def test_pages_are_a4_and_the_sideways_one_is_landscape(self):
        for sample in samples():
            wide, tall = (11.69, 8.27) if sample.rotation == 90 else (8.27, 11.69)
            self.assertAlmostEqual(sample.page.rect.width / 72, wide, places=1, msg=sample.key)
            self.assertAlmostEqual(sample.page.rect.height / 72, tall, places=1, msg=sample.key)

    def test_the_seal_samples_carry_red_and_the_grey_one_does_not(self):
        for key in ("seal", "turned", "upside"):
            self.assertGreater(red_pixels(sample_by(key).page), 500, key)
            self.assertTrue(sample_by(key).seal, key)
        self.assertEqual(red_pixels(sample_by("grey").page), 0)
        self.assertFalse(sample_by("grey").seal)

    def test_samples_are_drawn_the_same_way_every_time(self):
        def fingerprints():
            return [hashlib.sha256(s.page.get_pixmap(dpi=36).samples).hexdigest() for s in check.synthetic_samples()]
        self.assertEqual(fingerprints(), fingerprints())

    def test_baselines_are_pinned_per_pass_and_for_the_fused_text(self):
        for sample in samples():
            self.assertEqual(len(sample.passes_lost), 5, sample.key)
            self.assertGreaterEqual(sample.fused_lost, 0, sample.key)
        # 2026-12-04：压章的三页只认一遍会丢 1 个字段（章压着的那一行末尾一个字），去红章各路读全；叠灰字全读全
        for key in ("seal", "turned", "upside"):
            self.assertEqual((sample_by(key).passes_lost, sample_by(key).fused_lost), ((1, 0, 0, 0, 0), 1), key)
        self.assertEqual((sample_by("grey").passes_lost, sample_by("grey").fused_lost), ((0, 0, 0, 0, 0), 0))


class FieldMatchTest(unittest.TestCase):
    def test_plain_text_is_matched_ignoring_spaces_line_breaks_width_and_case(self):
        self.assertTrue(check.field_found("名称 示例测试科技\n有限公司", "name", "示例测试科技有限公司"))
        self.assertTrue(check.field_found("住所示例省示例市示例区测试路一百号", "addr", "住所 示例省示例市示例区测试路一百号"))
        self.assertTrue(check.field_found("标准 ＡＢＣ／１２３", "std", "abc/123"))
        self.assertFalse(check.field_found("名称示例测试科技有限公另", "name", "示例测试科技有限公司"))

    def test_the_credit_code_is_matched_as_one_unbroken_run_of_letters_and_digits(self):
        code = "91999999MA6DEMU00P"
        self.assertTrue(check.field_found("统一社会信用代码 9199 9999\nMA6DEMU00P", "code", code))
        self.assertTrue(check.field_found("（91999999MA6DEMU00P）", "code", code))
        self.assertFalse(check.field_found("91999999MA6DEMU00Q", "code", code))
        self.assertFalse(check.field_found("91999999MA6DEMU00", "code", code))

    def test_dates_match_across_writings_with_or_without_leading_zeros(self):
        self.assertTrue(check.field_found("成立日期2021-01-21", "date_found", "2021年01月21日"))
        self.assertTrue(check.field_found("成立于2021.1.21", "date_found", "2021-01-21"))
        self.assertTrue(check.field_found("2021年1月21日", "date_found", "2021年01月21日"))
        self.assertFalse(check.field_found("2021年01月22日", "date_found", "2021年01月21日"))
        self.assertFalse(check.field_found("2021年11月21日", "date_found", "2021年01月21日"))
        # 21 日不能误配参考值 2 日（日后不得再紧跟数字）
        self.assertFalse(check.field_found("成立日期 2021年01月21日", "date_found", "2021-01-02"))

    def test_a_date_field_without_a_full_date_in_the_reference_is_an_error(self):
        with self.assertRaises(check.QualityCheckError):
            check.field_found("2021年01月21日", "date_found", "2021年")

    def test_missing_fields_lists_names_in_order(self):
        fields = [("name", "示例测试科技有限公司"), ("addr", "示例省示例市测试路"), ("code", "91999999MA6DEMU00P")]
        self.assertEqual(check.missing_fields("名称示例测试科技有限公司\n代码91999999MA6DEMU00P", fields), ["addr"])
        self.assertEqual(check.missing_fields("", fields), ["name", "addr", "code"])


class RunPageTest(unittest.TestCase):
    def setUp(self):
        self.doc = pymupdf.open()
        self.page = self.doc.new_page(width=8.27 * 72, height=11.69 * 72)

    def tearDown(self):
        self.doc.close()

    def test_the_turn_found_by_the_detector_is_applied_before_the_five_passes(self):
        seen = {}

        def recognize(images):
            seen["sizes"] = [image.size for image in images]
            return ["注册资本人民币壹仟万元整", "经营范围技术服务技术开发", "经营范围技术服务技术开发", "", ""]

        result = check.run_page(self.page, detect=lambda _image: 90, recognize=recognize)
        self.assertEqual(result.rotation, 90)
        self.assertEqual(len(seen["sizes"]), 5, "五路各一张图")
        self.assertTrue(all(width > height for width, height in seen["sizes"]), "判出横着扫的页，五张图都先转正")
        self.assertEqual(result.texts[0], "注册资本人民币壹仟万元整")
        self.assertEqual(result.fused, "注册资本人民币壹仟万元整\n经营范围技术服务技术开发", "两路读数一致的那一行添进来")
        self.assertEqual(result.added, 1)

    def test_without_injections_it_uses_the_service_functions(self):
        with patch.object(check, "detect_page_rotation", Mock(return_value=0)) as detect, \
                patch.object(check, "ocr_images", Mock(return_value=["甲乙丙丁"] * 5)) as recognize:
            result = check.run_page(self.page)
        detect.assert_called_once()
        recognize.assert_called_once()
        self.assertEqual((result.rotation, result.fused), (0, "甲乙丙丁"))

    def test_an_engine_failure_is_reported_as_an_environment_error(self):
        with patch.object(check, "detect_page_rotation", lambda _image: 0), \
                patch.object(check, "ocr_images", side_effect=RuntimeError("model missing")):
            with self.assertRaises(check.QualityCheckError) as caught:
                check.run_page(self.page)
        self.assertIn("本机识别", str(caught.exception))
        self.assertNotIn("model missing", str(caught.exception), "原始报错不进提示")

    def test_dropped_primary_lines_are_told_apart(self):
        fields = [("name", "示例测试科技有限公司")]
        self.assertEqual(check.dropped_primary_lines(result_like(fields)), [])
        broken = check.PageResult(0, ["名称示例测试科技有限公司\n统一社会信用代码91999999MA6DEMU00P", "", "", "", ""],
                                  "名称示例测试科技有限公司", 0)
        self.assertEqual(check.dropped_primary_lines(broken), ["统一社会信用代码91999999MA6DEMU00P"])


SEAL_LINE = "未例测试专用章"          # 引擎把章名读成这样（差一个字）


class JudgeSyntheticTest(unittest.TestCase):
    def setUp(self):
        self.sample = sample_by("seal")
        self.fields = self.sample.fields

    def at_baseline(self, primary_extra=SEAL_LINE):
        """基线上的结果：原样那一路丢了 addr、末尾多读出一行章名；去红章各路读全、没有章名。"""
        plain = "\n".join(v for _n, v in without(self.fields, "addr")) + ("\n" + primary_extra if primary_extra else "")
        texts = [plain] + ["\n".join(v for _n, v in self.fields)] * 4
        return check.PageResult(self.sample.rotation, texts, texts[0], 0)

    def test_the_seal_name_read_by_the_plain_pass_must_be_gone_after_seal_removal(self):
        for index, name in ((1, "去红章"), (3, "去红章（高清）"), (4, "二值化")):
            with self.subTest(name):
                result = self.at_baseline()
                texts = list(result.texts)
                texts[index] = texts[index] + "\n" + SEAL_LINE
                problems = check.judge_synthetic(self.sample, check.PageResult(0, texts, texts[0], 0))
                self.assertEqual(problems, [f"「{name}」这一路还读得出章名——红章没去掉"])

    def test_the_red_channel_pass_is_not_held_to_that_rule(self):
        result = self.at_baseline()
        texts = list(result.texts)
        texts[2] = texts[2] + "\n" + SEAL_LINE          # 红通道本来就留着淡淡的章上的红字
        self.assertEqual(check.judge_synthetic(self.sample, check.PageResult(0, texts, texts[0], 0)), [])

    def test_when_the_plain_pass_cannot_read_the_seal_name_the_check_says_it_stopped_testing_anything(self):
        problems = check.judge_synthetic(self.sample, self.at_baseline(primary_extra=None))
        self.assertEqual(len(problems), 1)
        self.assertIn("读不出章名", problems[0])
        self.assertIn("失效", problems[0])

    def test_a_line_that_is_not_the_seal_name_does_not_count(self):
        result = self.at_baseline()
        texts = list(result.texts)
        texts[1] = texts[1] + "\n示例市示例区市场管理局"       # 页上本来就有的字，不是章名
        self.assertEqual(check.judge_synthetic(self.sample, check.PageResult(0, texts, texts[0], 0)), [])

    def test_a_result_at_the_baseline_has_no_problems(self):
        self.assertEqual(check.judge_synthetic(self.sample, self.at_baseline()), [])

    def test_reading_more_than_before_is_fine(self):
        result = self.at_baseline()
        texts = ["\n".join(v for _n, v in self.fields) + "\n" + SEAL_LINE] + ["\n".join(v for _n, v in self.fields)] * 4
        self.assertEqual(check.judge_synthetic(self.sample, check.PageResult(0, texts, texts[0], 0)), [])
        self.assertEqual(check.judge_synthetic(self.sample, result), [])

    def test_a_wrong_turn_is_a_problem(self):
        problems = check.judge_synthetic(self.sample, check.PageResult(90, self.at_baseline().texts, self.at_baseline().texts[0], 0))
        self.assertEqual(len(problems), 1)
        self.assertIn("90°", problems[0])
        self.assertIn("0°", problems[0])

    def test_a_pass_losing_more_fields_than_before_is_a_problem_and_names_them(self):
        texts = ["\n".join(v for _n, v in without(self.fields, "addr")) + "\n" + SEAL_LINE] + \
                ["\n".join(v for _n, v in without(self.fields, "addr", "found"))] + ["\n".join(v for _n, v in self.fields)] * 3
        problems = check.judge_synthetic(self.sample, check.PageResult(0, texts, texts[0], 0))
        self.assertEqual(len(problems), 1)
        self.assertIn("去红章", problems[0])
        self.assertIn("found", problems[0])
        self.assertNotIn("示例", problems[0], "提示里只说字段名，不带样本文字")

    def test_the_fused_text_losing_more_than_before_is_its_own_problem(self):
        short = "\n".join(v for _n, v in without(self.fields, "addr", "term")) + "\n" + SEAL_LINE
        texts = [short] + ["\n".join(v for _n, v in self.fields)] * 4
        problems = check.judge_synthetic(self.sample, check.PageResult(0, texts, short, 0))
        self.assertEqual(len(problems), 2, problems)          # 「原样」那一路丢多了、合并后也丢多了
        self.assertIn("「原样」", problems[0])
        self.assertIn("合并后", problems[1])
        self.assertIn("term", problems[1])
        self.assertNotIn("示例", " ".join(problems), "提示里只说字段名，不带样本文字")

    def test_the_fused_text_dropping_a_primary_line_is_a_problem(self):
        texts = ["\n".join(v for _n, v in self.fields) + "\n" + SEAL_LINE] + ["\n".join(v for _n, v in self.fields)] * 4
        dropped_line = dict(self.fields)["found"]
        result = check.PageResult(0, texts, "\n".join(line for line in texts[0].split("\n") if line != dropped_line), 0)
        problems = check.judge_synthetic(self.sample, result)
        self.assertEqual(len(problems), 1)
        self.assertIn("底稿", problems[0])


class ManifestTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.path = os.path.join(self.folder, "manifest.json")

    def write(self, pages, raw=None, make_files=True):
        if raw is not None:
            with open(self.path, "w", encoding="utf-8") as fh:
                fh.write(raw)
            return
        with open(self.path, "w", encoding="utf-8") as fh:
            json.dump({"note": "x", "pages": pages}, fh, ensure_ascii=False)
        if make_files:
            for page in pages:
                with open(os.path.join(self.folder, page["file"]), "wb") as fh:
                    fh.write(b"%PDF-1.4")

    def entry(self, **overrides):
        entry = {"key": "乙-10", "file": "yi-10.pdf", "rotation": 0,
                 "fields": {"code": "91999999MA6DEMU00P", "addr": "示例省示例市测试路", "date_found": "2021-01-21"},
                 "baseline": {"single": 2, "fused": 3}}
        entry.update(overrides)
        return entry

    def test_pages_come_back_with_baselines_turned_into_how_many_fields_may_be_missed(self):
        self.write([self.entry(rotation=90), self.entry(key="丙-14", file="bing-14.pdf", baseline={"single": 1, "fused": 2})])
        first, second = check.load_manifest(self.path)
        self.assertEqual((first.key, first.rotation, first.path), ("乙-10", 90, os.path.join(self.folder, "yi-10.pdf")))
        self.assertEqual((len(first.fields), first.single_lost, first.fused_lost), (3, 1, 0))
        self.assertEqual((second.single_lost, second.fused_lost), (2, 1))

    def test_a_manifest_inside_the_repository_is_refused(self):
        inside = os.path.join(HERE, "no-such-manifest.json")
        with self.assertRaises(check.QualityCheckError) as caught:
            check.load_manifest(inside)
        self.assertIn("仓库", str(caught.exception))

    def test_a_broken_manifest_is_reported_as_an_error_not_a_regression(self):
        bad = [
            ("not json", lambda: self.write([], raw="{")),
            ("no pages", lambda: self.write([])),
            ("a page without fields", lambda: self.write([{"key": "a", "file": "a.pdf"}])),
            ("an impossible turn", lambda: self.write([self.entry(rotation=45)])),
            ("a baseline above the field count", lambda: self.write([self.entry(baseline={"single": 3, "fused": 4})])),
            ("a fused baseline below the single-pass one", lambda: self.write([self.entry(baseline={"single": 3, "fused": 2})])),
            ("a page file somewhere else", lambda: self.write([self.entry(file="../yi-10.pdf")])),
            ("a missing page file", lambda: self.write([self.entry(file="gone.pdf")], make_files=False)),
        ]
        for label, build in bad:
            with self.subTest(label):
                build()
                with self.assertRaises(check.QualityCheckError) as caught:
                    check.load_manifest(self.path)
                self.assertNotIn("仓库", str(caught.exception))


class JudgeManifestTest(unittest.TestCase):
    def setUp(self):
        self.fields = [("code", "91999999MA6DEMU00P"), ("addr", "示例省示例市测试路"), ("date_found", "2021-01-21")]
        self.entry = check.ManifestPage("乙-10", "/elsewhere/yi-10.pdf", 0, self.fields, single_lost=1, fused_lost=0)

    def test_at_the_baseline_is_fine_and_better_is_fine(self):
        single = "\n".join(v for _n, v in without(self.fields, "addr"))
        full = "\n".join(v for _n, v in self.fields)
        self.assertEqual(check.judge_manifest_page(self.entry, check.PageResult(0, [single, "", "", "", ""], full, 1)), [])
        self.assertEqual(check.judge_manifest_page(self.entry, result_like(self.fields)), [])

    def test_each_kind_of_regression_is_its_own_problem(self):
        problems = check.judge_manifest_page(self.entry, check.PageResult(0, ["", "", "", "", ""], "", 0))
        self.assertEqual(len(problems), 2, problems)
        self.assertIn("只认一遍认出 0/3，上一版 2/3", problems[0])
        self.assertIn("合并后认出 0/3，上一版 3/3", problems[1])
        turned = check.judge_manifest_page(self.entry, result_like(self.fields, rotation=270))
        self.assertEqual(len(turned), 1)
        self.assertIn("270°", turned[0])


class MainTest(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(check, "synthetic_samples", samples)
        patcher.start()
        self.addCleanup(patcher.stop)
        quiet = io.StringIO()
        redirector = contextlib.redirect_stdout(quiet)
        redirector.__enter__()
        self.addCleanup(redirector.__exit__, None, None, None)
        self.printed = quiet

    def answer_from(self, answers_by_key):
        """按样本给出结果的替身：只认一遍丢了 addr、其余各路读全（即压章样例的基线），除非另有指定。"""
        def run_page(page, **_kwargs):
            sample = [s for s in samples() if s.page is page][0]
            if sample.key in answers_by_key:
                return answers_by_key[sample.key](sample)
            fields = sample.fields
            if sample.key == "grey":
                return result_like(fields, rotation=sample.rotation)
            texts = ["\n".join(v for _n, v in without(fields, "addr")) + "\n" + SEAL_LINE] + ["\n".join(v for _n, v in fields)] * 4
            return check.PageResult(sample.rotation, texts, texts[0], 0)
        return run_page

    def test_synthetic_run_at_the_baseline_has_no_problems_and_prints_no_sample_text(self):
        lines = []
        with patch.object(check, "run_page", self.answer_from({})):
            problems = check.check_synthetic(out=lines.append)
        self.assertEqual(problems, [])
        joined = "\n".join(lines)
        for _key, title in SAMPLE_ORDER:
            self.assertIn(title, joined)
        self.assertIn("90°", joined)
        self.assertIn("180°", joined)
        self.assertNotIn("示例测试科技", joined, "屏幕上不打印识别出的内容")
        self.assertNotIn("91999999", joined)

    def test_main_without_a_manifest_runs_the_synthetic_samples_and_exits_zero(self):
        with patch.object(check, "run_page", self.answer_from({})), patch.object(check, "check_manifest") as real:
            code = check.main([])
        self.assertEqual(code, 0)
        real.assert_not_called()

    def test_a_regression_in_synthetic_samples_exits_one(self):
        answers = {"turned": lambda sample: result_like(sample.fields, rotation=0)}      # 横着扫的那页没判出来
        with patch.object(check, "run_page", self.answer_from(answers)):
            code = check.main([])
        self.assertEqual(code, 1)

    def test_a_manifest_is_checked_after_the_synthetic_samples(self):
        seen = []
        with patch.object(check, "check_synthetic", Mock(return_value=[])) as synth, \
                patch.object(check, "check_manifest", Mock(side_effect=lambda path, out=None: seen.append(path) or [])) as real:
            code = check.main(["--manifest", "/elsewhere/manifest.json"])
        self.assertEqual(code, 0)
        synth.assert_called_once()
        real.assert_called_once()
        self.assertEqual(seen, ["/elsewhere/manifest.json"])

    def test_a_real_page_below_its_baseline_exits_one(self):
        fields = [("code", "91999999MA6DEMU00P"), ("addr", "示例省示例市测试路")]
        entry = check.ManifestPage("乙-10", "/elsewhere/yi-10.pdf", 0, fields, single_lost=1, fused_lost=0)
        opened, lines = [], []

        def open_document(path):
            opened.append(path)
            return contextlib.nullcontext("page")

        with patch.object(check, "load_manifest", lambda _path: [entry]), \
                patch.object(check, "_open_document", open_document), \
                patch.object(check, "run_page", lambda page, **_kwargs: check.PageResult(0, ["", "", "", "", ""], "", 0)):
            problems = check.check_manifest("/elsewhere/manifest.json", out=lines.append)
        self.assertEqual(opened, [entry.path])
        self.assertEqual(len(problems), 2)
        joined = "\n".join(lines)
        self.assertIn("乙-10", joined)
        self.assertIn("0/2", joined)
        self.assertNotIn("91999999", joined, "屏幕上不打印参考值")

    def test_a_broken_manifest_exits_two(self):
        with patch.object(check, "run_page", self.answer_from({})), patch("sys.stdout") as stdout:
            code = check.main(["--manifest", "/elsewhere/no-such-manifest.json"])
        self.assertEqual(code, 2)
        self.assertIn("错误", "".join(call.args[0] for call in stdout.write.call_args_list))

    def test_an_unknown_option_exits_two(self):
        with patch("sys.stderr") as stderr:
            with self.assertRaises(SystemExit) as caught:
                check.main(["--no-such-option"])
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("no-such-option", "".join(call.args[0] for call in stderr.write.call_args_list))

    def test_an_engine_failure_exits_two(self):
        with patch.object(check, "detect_page_rotation", lambda _image: 0), \
                patch.object(check, "ocr_images", side_effect=RuntimeError("model missing")), patch("sys.stdout") as stdout:
            code = check.main([])
        self.assertEqual(code, 2)
        printed = "".join(call.args[0] for call in stdout.write.call_args_list)
        self.assertIn("本机识别", printed)
        self.assertNotIn("model missing", printed)


if __name__ == "__main__":
    unittest.main()
