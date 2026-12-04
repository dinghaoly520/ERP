#!/usr/bin/env python3
"""镜像文件清单的守卫：服务启动时 import 到的每一个本地模块，都要在 Dockerfile 的 COPY 里。

Dockerfile 是逐个文件拷贝的（不是整目录）。2026-11-30 漏拷 online_ocr.py，容器启动即 ModuleNotFoundError；
2026-12-04 难页补救又加了四个模块。以后再加模块，这条用例会先红。
"""
import ast
import os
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


def copied_files() -> set:
    """Dockerfile 里 COPY 进镜像的源文件名（去掉行尾的续行符后逐条读）。"""
    text = open(DOCKERFILE, encoding="utf-8").read().replace("\\\n", " ")
    files = set()
    for line in text.splitlines():
        parts = line.strip().split()
        if parts and parts[0].upper() == "COPY":
            files.update(parts[1:-1])          # 最后一个是目的地
    return files


class DockerfileCopyTest(unittest.TestCase):
    def test_the_hard_page_modules_are_among_them(self):
        self.assertTrue({"page_image", "page_orientation", "region_rescue", "text_fusion"} <= service_modules())

    def test_every_module_the_service_imports_is_copied_into_the_image(self):
        missing = sorted(f"{module}.py" for module in service_modules() if f"{module}.py" not in copied_files())
        self.assertEqual(missing, [], "Dockerfile 是逐个文件 COPY 的，这些模块没写进去——镜像启动即 ModuleNotFoundError")


if __name__ == "__main__":
    unittest.main()
