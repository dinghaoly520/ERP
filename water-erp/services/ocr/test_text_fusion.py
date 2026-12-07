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

# 编出来的身份证号：按 GB 11643 的校验位（ISO 7064 MOD 11-2）算。地区码 519901 没有分配给任何地方，
# 出生日期与顺序号也是编的——只借它的形状（前 17 位全是数字、第 7–14 位是出生日期）
ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
ID_CHECKS = "10X98765432"


def id_number(seq: int) -> str:
    body = f"51990119900101{seq:03d}"
    return body + ID_CHECKS[sum(int(c) * w for c, w in zip(body, ID_WEIGHTS)) % 11]


def id_number_that_passes_the_code_check() -> str:
    """一个恰好也能过统一社会信用代码校验位的身份证号（两种校验位算法不同，碰上的才算）。"""
    for seq in range(1000):
        if uscc_check_digit_ok(id_number(seq)):
            return id_number(seq)
    raise AssertionError("一千个里也没碰上一个：换一段出生日期再找")


def table_rows(first: int, last: int) -> list:
    """资格审查表的第 first..last 行，每行三格：项目名（各不相同）、信誉情况、备注（后两格每行一样）。"""
    lines = []
    for number in range(first, last + 1):
        lines += [f"第{number}项 施工机械设备配置情况", "信誉良好", "备注：无"]
    return lines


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

    def test_an_id_number_is_not_taken_for_a_code(self):
        # 18 位身份证号与统一社会信用代码的校验位算法不同，约 3% 的身份证号恰好能过后者的校验位。
        # 这样的串单独出现在一行里（法定代表人身份证明、授权委托书），不能凭它当旁证
        number = id_number_that_passes_the_code_check()
        self.assertEqual(len(number), 18)
        self.assertTrue(number[:17].isdigit())
        self.assertTrue(uscc_check_digit_ok(number), "前提：这个身份证号能过信用代码的校验位")
        self.assertIsNone(valid_uscc_in("被授权人身份证号码 " + number))
        self.assertEqual(valid_uscc_in("被授权人身份证号码 " + number + " " + CODE_A), CODE_A,
                         "同一行里另有一个真的信用代码：照常认它")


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

    def test_a_line_carrying_an_id_number_still_needs_two_sources(self):
        # 校验位能过的身份证号不是信用代码：这一行只有一个来源读到时不添；两路读到才添
        line = "被授权人身份证号码 " + id_number_that_passes_the_code_check()
        primary = "授权委托书 某某工程有限公司"
        self.assertEqual(fuse_lines(primary, [primary + "\n" + line]), (primary, 0))
        self.assertEqual(fuse_lines(primary, [primary + "\n" + line] * 2), (primary + "\n" + line, 1))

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

    def test_repeated_table_rows_beyond_the_overlap_band_are_kept(self):
        # 表格里连续多行「响应：满足」。整页 25 行、重叠带约占整页高的 10%（两三行）——
        # 按窗口逐行比对时，底条开头的 9 行都被当成顶条末尾那 10 行的又一次读数去掉了
        head = ["第一条 投标人须知前附表", "第二条 资格审查标准", "第三条 评标办法说明"]
        tail = ["第四条 开标程序", "第五条 中标通知书", "第六条 合同签订"]
        top = "\n".join(head + ["响应：满足"] * 10)
        bottom = "\n".join(["响应：满足"] * 9 + tail)
        merged = merge_strip_texts(top, bottom).split("\n")
        self.assertEqual(merged[:3], head)
        self.assertEqual(merged[-3:], tail)
        # 重叠带里那两行只留一次；其余 17 行各留各的
        self.assertEqual(merged[3:-3], ["响应：满足"] * 17)

    def test_repeated_cells_of_the_row_after_the_overlap_are_kept(self):
        # 重叠带里是两行表格（六格），紧跟着的第三行与前两行有两格一模一样：那一格是这一行自己的内容
        top = ["资格审查表"] + table_rows(1, 8)            # 25 行
        bottom = table_rows(7, 14)                           # 24 行；第 7、8 行在两条里都有
        merged = merge_strip_texts("\n".join(top), "\n".join(bottom)).split("\n")
        self.assertEqual(merged, top + table_rows(9, 14), "重叠的第 7、8 行只留一次，第 9 行起一格不少")
        self.assertEqual(len(merged), 25 + 18)

    def test_without_a_line_that_occurs_once_the_overlap_is_no_wider_than_the_band(self):
        # 接缝两边只有每行都一样的格子、没有哪一行是独一份的：对不齐，只能按重叠带的行数估计去重
        top = ["资格审查表"] + table_rows(1, 6) + ["信誉良好", "备注：无"] * 3      # 第 7、8 行没有项目名
        bottom = ["信誉良好", "备注：无"] * 5 + table_rows(11, 14)                 # 前两行与顶条重叠，第三行起是新的
        merged = merge_strip_texts("\n".join(top), "\n".join(bottom)).split("\n")
        self.assertEqual(merged, top + ["信誉良好", "备注：无"] * 3 + table_rows(11, 14))

    def test_unique_lines_locate_an_overlap_wider_than_the_band(self):
        # 重叠带里的行密：六行，比按条带的行数估出来的多。行行都是独一份的长句时对得上，按对上的算
        overlap = [f"第{i}条 这一行的内容与别的哪一行都不一样所以认得出它只出现了一次" for i in range(1, 7)]
        top = [f"上半页第{i}行" for i in range(1, 15)] + overlap
        bottom = overlap + [f"下半页第{i}行" for i in range(1, 15)]
        self.assertEqual(merge_strip_texts("\n".join(top), "\n".join(bottom)).split("\n"), top + bottom[6:])

    def test_a_line_cut_at_the_seam_is_matched_under_the_same_alignment(self):
        # 重叠两行，顶条那边的第二行被切掉一截：按同一个错位对上的，去掉顶条的半行、底条的第一行
        top = "上半页第一行\n上半页第二行\n这一行两条里都有\n这一行在顶条里被切掉了后半截"
        bottom = "这一行两条里都有\n这一行在顶条里被切掉了后半截但是在底条里是完整的\n下半页第一行"
        self.assertEqual(merge_strip_texts(top, bottom),
                         "上半页第一行\n上半页第二行\n这一行两条里都有\n"
                         "这一行在顶条里被切掉了后半截但是在底条里是完整的\n下半页第一行")

    def test_interleaved_blank_lines_do_not_break_seam_dedupe(self):
        # 在线识别的文本常在每行之间带空行：空行不能把接缝处的重叠打断
        top = "\n\n".join(["上半页第一行", "上半页第二行", "重叠第一行", "重叠第二行", "重叠第三行"])
        bottom = "\n\n".join(["重叠第一行", "重叠第二行", "重叠第三行", "下半页第一行", "下半页第二行"])
        merged = [line for line in merge_strip_texts(top, bottom).split("\n") if line.strip()]
        self.assertEqual(merged, ["上半页第一行", "上半页第二行", "重叠第一行", "重叠第二行", "重叠第三行", "下半页第一行", "下半页第二行"])

    def test_a_stray_short_line_at_the_strip_edge_does_not_break_seam_dedupe(self):
        # 顶条底边切出单个残字时，它前面的重叠行仍能对上并去重
        top = "\n\n".join(["上半页第一行", "重叠第一行 质量管理体系认证", "重叠第二行 覆盖范围说明", "四"])
        bottom = "\n\n".join(["重叠第一行 质量管理体系认证", "重叠第二行 覆盖范围说明", "下半页第一行"])
        merged = [line for line in merge_strip_texts(top, bottom).split("\n") if line.strip()]
        self.assertEqual(merged, ["上半页第一行", "重叠第一行 质量管理体系认证", "重叠第二行 覆盖范围说明", "四", "下半页第一行"])

    def test_a_line_missed_by_one_strip_in_the_overlap_band_does_not_break_seam_dedupe(self):
        # 重叠带里有一行只被一条认出、另一条漏了：前后两行仍能对上，漏掉的那行从顶条保留
        top = "\n".join(["上半页第一行", "重叠第一行 证书编号", "只在顶条认出的中间行", "重叠第二行 有效期限", "重叠第三行 发证机关"])
        bottom = "\n".join(["重叠第一行 证书编号", "重叠第二行 有效期限", "重叠第三行 发证机关", "下半页第一行"])
        self.assertEqual(
            merge_strip_texts(top, bottom).split("\n"),
            ["上半页第一行", "重叠第一行 证书编号", "只在顶条认出的中间行", "重叠第二行 有效期限", "重叠第三行 发证机关", "下半页第一行"],
        )

    def test_extra_leading_lines_in_bottom_strip_do_not_break_pinned_seam_dedupe(self):
        # 底条最开头多认出两三行顶条没认到的字时，后面独一份的重叠行仍能对上并去重
        top = "\n".join([f"上半页第{i}行" for i in range(1, 10)] + ["独一份重叠第一行 证书编号", "独一份重叠第二行 有效期限"])
        bottom = "\n".join(["底条多认出的第一行", "底条多认出的第二行", "独一份重叠第一行 证书编号", "独一份重叠第二行 有效期限"]
                           + [f"下半页第{i}行" for i in range(1, 10)])
        merged = merge_strip_texts(top, bottom).split("\n")
        self.assertEqual(merged.count("独一份重叠第一行 证书编号"), 1)
        self.assertEqual(merged.count("独一份重叠第二行 有效期限"), 1)
        self.assertIn("底条多认出的第一行", merged)
        self.assertIn("底条多认出的第二行", merged)

    def test_empty_sides(self):
        self.assertEqual(merge_strip_texts("", "第一行"), "第一行")
        self.assertEqual(merge_strip_texts("第一行", ""), "第一行")
        self.assertEqual(merge_strip_texts("", ""), "")


if __name__ == "__main__":
    unittest.main()
