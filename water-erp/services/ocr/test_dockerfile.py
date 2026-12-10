#!/usr/bin/env python3
"""镜像文件清单的守卫：服务启动时 import 到的每一个本地模块，都要在 Dockerfile 的 COPY 里。

Dockerfile 是逐个文件拷贝的（不是整目录）。2026-11-30 漏拷 online_ocr.py，容器启动即 ModuleNotFoundError；
2026-12-04 难页补救又加了四个模块。以后再加模块，这条用例会先红。
"""
import ast
import os
import re
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
DOCKERFILE = os.path.join(HERE, "Dockerfile")


def modules_imported_by(name: str) -> set:
    """`name`.py 里 import 到的本地模块名（只认同目录下有 .py 文件的）。"""
    tree = ast.parse(open(os.path.join(HERE, name + ".py"), encoding="utf-8").read(), name + ".py")
    found = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            found.add(node.module.split(".")[0])
    return {module for module in found if os.path.isfile(os.path.join(HERE, module + ".py"))}


def service_modules() -> set:
    """入口 main.py 连同它一路 import 进来的本地模块。"""
    seen, pending = set(), ["main"]
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        pending.extend(modules_imported_by(name) - seen)
    return seen


def copied_files(path: str = DOCKERFILE) -> set:
    """Dockerfile 里 COPY 进镜像的源文件名（去掉行尾的续行符后逐条读；--chown 之类参数不算，最后一个是目的地）。

    与发布脚本 _lib.sh 的 ocr_image_sources 同一口径（那边自测里拿本函数对照）。"""
    text = open(path, encoding="utf-8").read().replace("\\\n", " ")
    files = set()
    for line in text.splitlines():
        parts = line.strip().split()
        if parts and parts[0].upper() == "COPY":
            files.update(p for p in parts[1:-1] if not p.startswith("--"))
    return files


def image_tags(path: str) -> set:
    """这个文件里写着的 water-erp-ocr:<标签>（只认 x.y.z 形状的标签，1.4.0-gpu 里的 1.4.0 也算）。"""
    text = open(os.path.join(HERE, path), encoding="utf-8").read()
    return set(re.findall(r"water-erp-ocr:(\d+(?:\.\d+)+)", text))


def service_version() -> str:
    """main.py 里 FastAPI(version=…) 的版本号——它就是镜像标签（出包脚本的默认标签取自这里）。"""
    text = open(os.path.join(HERE, "main.py"), encoding="utf-8").read()
    m = re.search(r'^app = FastAPI\(.*version="([^"]+)"', text, re.M)
    return m.group(1) if m else ""


class ImageVersionTest(unittest.TestCase):
    def test_default_tags_match_the_service_version(self):
        """版本号只在 main.py 定义一处；两份编排的默认标签、Dockerfile 头注释里的构建命令都要跟它一致。"""
        version = service_version()
        self.assertRegex(version, r"^\d+\.\d+\.\d+$")
        for path in ("docker-compose.yml", "docker-compose.ocr.yml", "Dockerfile"):
            with self.subTest(path=path):
                self.assertEqual(image_tags(path), {version},
                                 f"{path} 里写着的识别镜像标签应当只有 {version}——改了版本号要一并改")


class DockerfileCopyTest(unittest.TestCase):
    def test_the_hard_page_modules_are_among_them(self):
        self.assertTrue({"page_image", "page_orientation", "region_rescue", "text_fusion"} <= service_modules())

    def test_every_module_the_service_imports_is_copied_into_the_image(self):
        missing = sorted(f"{module}.py" for module in service_modules() if f"{module}.py" not in copied_files())
        self.assertEqual(missing, [], "Dockerfile 是逐个文件 COPY 的，这些模块没写进去——镜像启动即 ModuleNotFoundError")

    def test_parsing_flags_and_destination(self):
        """COPY 的参数（--chown 之类）不算文件，最后一个是目的地；发布脚本的 ocr_image_sources 同口径。"""
        with tempfile.NamedTemporaryFile("w", suffix=".Dockerfile", delete=False) as f:
            f.write("FROM x\nCOPY --chown=1000:1000 a.txt /app/\nCOPY b.txt \\\n    c.txt /app/\n# COPY d.txt /app/\n")
            path = f.name
        try:
            self.assertEqual(copied_files(path), {"a.txt", "b.txt", "c.txt"})
        finally:
            os.unlink(path)


if __name__ == "__main__":
    unittest.main()
