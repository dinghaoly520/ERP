#!/usr/bin/env python3
"""多路识别结果合并的单元测试：底稿的行一行不动、其余各路只添有旁证的行；上下两条拼回一页。

代码与文字都是编的，不含任何真实单位的代码。
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from text_fusion import (
    NEAR,
    WEAK,
    fuse_lines,
    line_is_plausible,
    line_similarity,
    merge_strip_texts,
    normalize_line,
    uscc_check_digit_ok,
    valid_uscc_in,
)

# 编出来的代码：按 GB 32100 的校验位算过（9 开头＝工商登记，接着 6 位行政区划，再是 9 位组织机构代码）
CODE_A = "91510100MA6CDEFG7T"
CODE_B = "91110000MA01ABCD2Q"
assert uscc_check_digit_ok(CODE_A) and uscc_check_digit_ok(CODE_B)


class UsccCheckDigitTest(unittest.TestCase):
    def test_accepts_a_well_formed_code(self):
        self.assertTrue(uscc_check_digit_ok(CODE_A))
        self.assertTrue(uscc_check_digit_ok(CODE_B))

    def test_rejects_a_changed_character_in_any_position(self):
        for position in range(18):
            wrong = list(CODE_A)
            wrong[position] = "X" if wrong[position] != "X" else "Y"
            self.assertFalse(uscc_check_digit_ok("".join(wrong)), f"第 {position + 1} 位改了还通过")

    def test_rejects_wrong_length_or_characters_outside_the_alphabet(self):
        self.assertFalse(uscc_check_digit_ok(CODE_A[:17]))
        self.assertFalse(uscc_check_digit_ok(CODE_A + "0"))
        self.assertFalse(uscc_check_digit_ok(CODE_A[:-1] + "I"))   # 统一社会信用代码里没有 I
        self.assertFalse(uscc_check_digit_ok(CODE_A.lower()))
        self.assertFalse(uscc_check_digit_ok(""))


class NormalizeTest(unittest.TestCase):
    def test_drops_whitespace_folds_wide_forms_and_uppercases(self):
        self.assertEqual(normalize_line("９１５１ ０１００ Ａｂｃ：／－\t\n"), "91510100ABC:/-")
        self.assertEqual(normalize_line("注册资木 ａｂｃ　１２"), "注册资木ABC12")     # 全角小写、全角空格

    def test_leaves_ordinary_chinese_alone(self):
        self.assertEqual(normalize_line("注册资本 壹仟万元整"), "注册资本壹仟万元整")


class PlausibleLineTest(unittest.TestCase):
    def test_needs_two_chinese_characters_or_six_letters_and_digits(self):
        self.assertFalse(line_is_plausible(""))
        self.assertFalse(line_is_plausible("注"))
        self.assertFalse(line_is_plausible("。"))
        self.assertFalse(line_is_plausible("12-08"))
        self.assertFalse(line_is_plausible("中文"))       # 不足 4 个字符
        self.assertTrue(line_is_plausible("中文一行"))
        self.assertTrue(line_is_plausible("abcdef"))
        self.assertFalse(line_is_plausible("abcde-"))     # 字母数字只有 5 个


class SimilarityTest(unittest.TestCase):
    def test_identical_is_one_and_unrelated_is_zero(self):
        self.assertEqual(line_similarity("注册资本壹仟万元", "注册资本壹仟万元"), 1.0)
        self.assertEqual(line_similarity("注册资本壹仟万元", "法定代表人某某某"), 0.0)

    def test_one_character_off_costs_one_tenth_of_ten(self):
        self.assertAlmostEqual(line_similarity("注册资本为壹仟万元整", "注册资本木壹仟万元整"), 0.9)

    def test_leading_character_insert_or_delete_does_not_cost_an_extra_edit(self):
        # 队首多出一个噪字同时中间有几处差字：真实编辑距离 4/17（相似度 13/17 ≈ 0.765），带状算法首列不归零会误判为 0
        self.assertAlmostEqual(
            line_similarity("ED6有期类用0日名59公统日6本", "D6有代类用0日名9公型日6本"),
            13 / 17,
        )

    def test_a_longer_line_containing_the_other_counts_the_extra_characters(self):
        self.assertAlmostEqual(line_similarity("投标人名称", "投标人名称加盖公章"), 1 - 4 / 9)

    def test_empty_lines(self):
        self.assertEqual(line_similarity("", ""), 1.0)
        self.assertEqual(line_similarity("", "abc"), 0.0)


class ValidUsccInTest(unittest.TestCase):
    def test_finds_the_code_in_a_line(self):
        self.assertEqual(valid_uscc_in(normalize_line("统一社会信用代码：91510100ma6cdefg7t")), CODE_A)

    def test_a_run_longer_than_eighteen_is_not_a_code(self):
        self.assertIsNone(valid_uscc_in("代码" + CODE_A + "0"))

    def test_a_wrong_check_digit_or_wrong_shape_is_not_a_code(self):
        self.assertIsNone(valid_uscc_in("代码" + CODE_A[:-1] + "X"))
        self.assertIsNone(valid_uscc_in("31510100MA6CDEFG7" + CODE_A[-1]))   # 登记管理部门代码只有 1、5、9、Y
        self.assertIsNone(valid_uscc_in("9151010AMA6CDEFG7" + CODE_A[-1]))   # 行政区划那 6 位得是数字
        self.assertIsNone(valid_uscc_in("没有代码的一行文字"))


class FuseLinesTest(unittest.TestCase):
    def test_primary_text_comes_back_verbatim_when_there_is_nothing_to_add(self):
        primary = "第一条 投标人名称\n\n注册资本  壹仟万元整  \n"
        self.assertEqual(fuse_lines(primary, []), (primary, 0))
        self.assertEqual(fuse_lines(primary, ["第一条 投标人名称"]), (primary, 0))

    def test_an_empty_primary_takes_the_lines_two_sources_agree_on(self):
        # 底稿一个字也没认出：另外两路读数一致的行照添
        sources = ["第一条 投标人名称\n第九条 争议解决办法"] * 2
        self.assertEqual(fuse_lines("", sources), ("第一条 投标人名称\n第九条 争议解决办法", 2))

    def test_adds_a_line_that_two_sources_read_the_same_way(self):
        primary = "第一条 投标人名称"
        source_a = "第一条 投标人名称\n注册资本 壹仟万元整"
        source_b = "第一条 投标人名称\n注册资木 壹仟万元整"       # 差一个字：也算认出了同一行
        self.assertEqual(fuse_lines(primary, [source_a, source_b]), ("第一条 投标人名称\n注册资本 壹仟万元整", 1))

    def test_a_line_only_one_source_has_is_not_added(self):
        primary = "第一条 投标人名称"
        self.assertEqual(fuse_lines(primary, ["第一条 投标人名称\n注册资本 壹仟万元整", "第一条 投标人名称"]),
                         (primary, 0))

    def test_noise_fragments_two_sources_share_are_not_added(self):
        primary = "第一条 投标人名称"
        self.assertEqual(fuse_lines(primary, ["第一条 投标人名称\n。", "第一条 投标人名称\n1"]), (primary, 0))

    def test_a_near_copy_of_a_primary_line_is_not_added_again(self):
        primary = "第一条 投标人名称"
        self.assertEqual(fuse_lines(primary, ["第一条 投标人名祢", "第一条 投标人名祢"]), (primary, 0))

    def test_a_fragment_of_a_primary_line_is_not_added(self):
        primary = "第一条 投标人名称"
        self.assertEqual(fuse_lines(primary, ["第一条 投标人名称\n投标人名称", "投标人名称\n第一条 投标人名称"]), (primary, 0))

    def test_an_added_line_is_not_repeated_when_a_third_source_read_it_too(self):
        primary = "第一条 投标人名称"
        sources = ["第一条 投标人名称\n注册资本 壹仟万元整"] * 3
        self.assertEqual(fuse_lines(primary, sources), ("第一条 投标人名称\n注册资本 壹仟万元整", 1))

    def test_when_two_readings_tie_the_one_seen_first_is_added(self):
        primary = "第一条 投标人名称"
        source_a = "第一条 投标人名称\n注册资木 壹仟万元整"
        source_b = "第一条 投标人名称\n注册资本 壹仟万元整"
        self.assertEqual(fuse_lines(primary, [source_a, source_b]), ("第一条 投标人名称\n注册资木 壹仟万元整", 1))

    def test_the_writing_most_sources_agree_on_is_the_one_added_whatever_the_order(self):
        # 三路都认出了这一行、写法两种：两种写法各有几路读出来一致的，取多的那种——和这几路谁先谁后没关系
        odd = "第一条 投标人名称\n注册资本 壹仟万元整"
        agreed = "第一条 投标人名称\n注册资本 壹仟万圆整"
        for sources in ([odd, agreed, agreed], [agreed, odd, agreed], [agreed, agreed, odd]):
            with self.subTest(order=sources):
                self.assertEqual(fuse_lines("第一条 投标人名称", sources), ("第一条 投标人名称\n注册资本 壹仟万圆整", 1))

    def test_an_added_line_goes_right_after_the_line_it_is_most_like(self):
        primary = "住所 成都市某区\n开户行 某银行某支行"
        extra = "住所 成都市某区某路某号"
        sources = [primary.replace("\n", "\n" + extra + "\n")] * 2
        self.assertEqual(fuse_lines(primary, sources), ("住所 成都市某区\n" + extra + "\n开户行 某银行某支行", 1))

    def test_an_added_line_that_is_like_nothing_goes_at_the_end(self):
        primary = "第一条 投标人名称\n第二条 质量保证期"
        sources = [primary + "\n第九条 争议解决办法"] * 2
        self.assertEqual(fuse_lines(primary, sources), (primary + "\n第九条 争议解决办法", 1))

    def test_an_online_reading_needs_a_local_reading_to_agree(self):
        primary = "第一条 投标人名称"
        online_only = "第一条 投标人名称\n注册资本 壹仟万元整"
        # 只有在线读到、本机哪一路都没有：不添
        self.assertEqual(fuse_lines(primary, [online_only]), (primary, 0))
        # 在线读到的和一路本机读数一致（差一个字也算）：添，取先到的那一路的写法
        local = "第一条 投标人名称\n注册资木 壹仟万元整"
        self.assertEqual(fuse_lines(primary, [local, online_only]), ("第一条 投标人名称\n注册资木 壹仟万元整", 1))

    def test_a_line_with_a_valid_code_missing_from_the_primary_is_added_on_one_source(self):
        primary = "投标人名称 某某工程有限公司"
        source = primary + "\n统一社会信用代码 " + CODE_A
        self.assertEqual(fuse_lines(primary, [source]), (source, 1))

    def test_a_line_with_a_code_the_primary_already_has_is_not_added(self):
        primary = "代码 " + CODE_A
        self.assertEqual(fuse_lines(primary, ["统一社会信用代码 " + CODE_A]), (primary, 0))

    def test_a_line_with_a_code_that_fails_its_check_digit_needs_two_sources(self):
        primary = "投标人名称 某某工程有限公司"
        wrong = "统一社会信用代码 " + CODE_A[:-1] + "X"
        self.assertEqual(fuse_lines(primary, [wrong]), (primary, 0))
        self.assertEqual(fuse_lines(primary, [wrong, wrong]), (primary + "\n" + wrong, 1))

    def test_blank_lines_in_the_primary_stay_and_the_added_line_goes_last(self):
        primary = "第一条 投标人名称\n\n第二条 质量保证期\n"
        extra = "第一条 投标人名称\n成立日期 二〇一〇年五月"
        # 添的行与哪一行都不像：接在末尾（底稿最后的空行还在它前面）
        self.assertEqual(fuse_lines(primary, [extra, extra]), (primary + "\n成立日期 二〇一〇年五月", 1))

    def test_ignores_sources_that_are_not_text(self):
        self.assertEqual(fuse_lines("第一条 投标人名称", [None, "", "第一条 投标人名称"]), ("第一条 投标人名称", 0))


class MergeStripTextsTest(unittest.TestCase):
    TOP = "第一行\n第二行\n第三行\n第四行\n第五行"
    BOTTOM = "第四行\n第五行\n第六行\n第七行"

    def test_a_line_that_is_in_both_strips_is_kept_once(self):
        self.assertEqual(merge_strip_texts(self.TOP, self.BOTTOM), "第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行")

    def test_a_long_line_read_a_little_differently_is_still_one_line(self):
        top = self.TOP.replace("第五行", "第五行在这两条里被认得稍微有一点点不同甲")
        bottom = "第四行\n第五行在这两条里被认得稍微有一点点不同乙\n第六行"
        self.assertEqual(merge_strip_texts(top, bottom),
                         "第一行\n第二行\n第三行\n第四行\n第五行在这两条里被认得稍微有一点点不同甲\n第六行")

    def test_short_lines_that_differ_by_one_character_are_both_kept(self):
        # 重叠带里去重只认「一模一样」或「够长且几乎一样」的读数：差一个字的短行是两行不同的字，不能当同一行去掉
        for top, bottom in (("第一行\n上半页结果", "下半页结果\n第二行"),
                            ("第一行\n注册资本壹仟万元整", "注册资本贰仟万元整\n第二行")):
            with self.subTest(top=top):
                self.assertEqual(merge_strip_texts(top, bottom), top + "\n" + bottom)

    def test_a_line_cut_by_the_strip_edge_gives_way_to_the_whole_line(self):
        top = "第一行\n第二行\n第三行前半截被切"
        bottom = "第三行前半截被切开了所以这条里是整行\n第四行"
        self.assertEqual(merge_strip_texts(top, bottom), "第一行\n第二行\n第三行前半截被切开了所以这条里是整行\n第四行")

    def test_a_short_line_contained_in_a_longer_one_in_the_other_strip_is_dropped(self):
        self.assertEqual(merge_strip_texts("第一行\n小计人民币壹拾万元整", "小计人民币\n第二行"), "第一行\n小计人民币壹拾万元整\n第二行")

    def test_the_same_words_appearing_again_further_down_are_kept(self):
        # 重叠带只是每条的两头：底条靠后的行与顶条靠前的行相同，是页面上本来就有两处
        top = "合计\n" + "\n".join(f"第{i}行" for i in range(2, 20))
        bottom = "\n".join(f"底{i}行" for i in range(1, 15)) + "\n合计"
        self.assertEqual(merge_strip_texts(top, bottom), top + "\n" + bottom)

    def test_empty_sides(self):
        self.assertEqual(merge_strip_texts("", "第一行"), "第一行")
        self.assertEqual(merge_strip_texts("第一行", ""), "第一行")
        self.assertEqual(merge_strip_texts("", ""), "")


if __name__ == "__main__":
    unittest.main()
