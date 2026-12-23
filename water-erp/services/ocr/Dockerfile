# =============================================================================
# OCR 微服务镜像（FastAPI + RapidOCR）——生产线同构版（2026-11-05 对齐生产
# Dockerfile.ocr 结构：BASE_IMAGE/PIP_INDEX/DEB_MIRROR 可参数化 + OCR_GPU 变体）
#
# 标签就是版本号：main.py 里 app = FastAPI(title="OCR Service", version="x.y.z") 的 version。改了会进镜像的
# 文件（下面 COPY 的源文件、requirements-prod.txt、本文件），先升版本号再出包——发布脚本的预检见到「代码变了、
# 版本号没升」会停（water-erp/scripts/release/10-pack-preflight.sh）。
#
# 出包与上生产走发布脚本（water-erp/scripts/release/README.md）：第 1 步在本目录构建、冒烟、导出不带压缩的
# water-erp-ocr-<版本号>.tar，后端机第 C 步导入并换容器。手工构建（CPU 版，生产机 8 核无 GPU；GPU 变体
# 供有 CUDA 的机器，镜像约 +6GB）与手工搬运（生产无网）只在调试镜像时用：
#   docker build -t water-erp-ocr:1.4.2 .
#   docker build --build-arg OCR_GPU=1 -t water-erp-ocr:1.4.2-gpu .
#   docker save -o water-erp-ocr-1.4.2.tar water-erp-ocr:1.4.2
#
# v1.3.0 变更（相对生产 1.0.0）：
#   - 依赖走 requirements-prod.txt（drop pdf2image——v1.2 起代码改用 PyMuPDF，已死）
#   - 细粒度配置面：OCR_NUM_WORKERS/OCR_INTRA_THREADS 等（线程铁律 2×3≤核预算，
#     全量旋钮见 .env.example；compose -e 注入优先）
#   - 文字层快速路径 + 三护栏 / health 上报生效配置
# 2026-11-30：COPY 增加 online_ocr.py（在线识别客户端，main.py 顶层 import——漏拷则容器启动即
#   ModuleNotFoundError；依赖 httpx 已在 requirements-prod.txt）。早于该日期构建的镜像不含此文件。
# 2026-12-04：COPY 增加难页补救的四个模块 page_image.py / page_orientation.py / region_rescue.py /
#   text_fusion.py（去红章·分条·转正、朝向判定、多路合并——同样是顶层 import，漏拷即崩；没有新依赖，
#   用的是 Pillow 与 numpy）。早于该日期构建的镜像不含这四个文件。服务 import 到的本地模块有没有都写进
#   COPY，由 test_dockerfile.py 守着——再加模块时那条用例会先红。
# v1.4.0（2026-12-09）：标签改由 main.py 的版本号决定（见文件头）。相对现网的 1.3.0（2026-11-06 构建），镜像里
#   多出 2026-11-30 起的 online_ocr.py（在线识别）、2026-12-04 起的上面四个模块，以及这段时间识别代码的
#   改动（上传内容外发前的图片流与注释剥离、难页补救、逐页带来源）。
# v1.4.1（2026-12-11）：访问日志不记成功的健康探测（main.py 给 uvicorn.access 挂了一个过滤器）——生产日志被
#   容器健康检查与接口侧探测的 `GET /health … 200 OK` 刷屏；失败的探测、识别请求与其它请求的行照旧。
# v1.4.2（2026-12-11）：请求级日志（reqlog.py）——每个识别请求一行「识别开始」、一行「识别完成/失败」，
#   请求内所有行带同一请求号；httpx、逐页补救、本机进度与原汇总行降到 DEBUG（OCR_LOG_LEVEL=DEBUG 恢复）；
#   访问日志同时不记成功的 `POST /ocr`；COPY 增加 reqlog.py。
# =============================================================================
ARG BASE_IMAGE=python:3.10-slim
FROM ${BASE_IMAGE}

# 国内加速参数（内网/海外机器可置空回退官方源）
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG DEB_MIRROR=mirrors.aliyun.com

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# opencv（rapidocr 依赖）libgl/libglib + OpenMP libgomp + curl（compose 健康检查用）
RUN set -eux; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      [ -f "$f" ] && sed -i -e "s|deb.debian.org/debian|${DEB_MIRROR}/debian|g" \
                          -e "s|deb.debian.org/debian-security|${DEB_MIRROR}/debian-security|g" "$f" || true; \
    done; \
    apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libglib2.0-0 libxcb1 libgomp1 curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 依赖：rapid(ONNX/CPU) 为底座（requirements-prod.txt，PP-OCRv4 模型随 wheel 内置）；
# OCR_GPU=1 叠加 opendataloader-pdf[hybrid]（torch/cuda wheel，约 +6GB）
ARG OCR_GPU=0
COPY requirements-prod.txt .
RUN set -eux; \
    pip install --no-cache-dir --index-url ${PIP_INDEX_URL} -r requirements-prod.txt; \
    if [ "$OCR_GPU" = "1" ]; then \
        pip install --no-cache-dir --index-url ${PIP_INDEX_URL} "opendataloader-pdf[hybrid]"; \
    fi

COPY main.py ocr_engine.py online_ocr.py reqlog.py \
     page_image.py page_orientation.py region_rescue.py text_fusion.py seal_detect.py \
     config_gpu.yaml ./

# 镜像出厂默认 rapid/CPU + 8 核机 6 核预算预设；compose 覆盖层 env 优先级更高
ENV OCR_ENGINE=rapid \
    OCR_HOST=0.0.0.0 \
    OCR_PORT=8100 \
    OCR_MAX_SIDE=3000 \
    OCR_NUM_WORKERS=2 \
    OCR_INTRA_THREADS=3 \
    OCR_INTER_THREADS=1

EXPOSE 8100

# 容器级健康检查（compose 层的 curl 检查会覆盖此项；docker run 直用时兜底）
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -sf http://127.0.0.1:8100/health || exit 1

CMD ["sh", "-c", "exec uvicorn main:app --host \"${OCR_HOST:-0.0.0.0}\" --port \"${OCR_PORT:-8100}\" --workers 1 --timeout-keep-alive 300"]
