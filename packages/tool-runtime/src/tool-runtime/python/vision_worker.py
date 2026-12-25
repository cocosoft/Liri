"""
vision_worker.py — Liri 视觉分析常驻进程
通过 StdIO (stdin/stdout) 接收 JSON-RPC 请求，每行一个 JSON 消息
协议：换行分隔，`write(json + '\\n')` 发送，`readline()` 读取

用法：python vision_worker.py

支持的模型（按需导入，首次使用时自动 pip install）：
  - colorthief: 主色调提取 (pip install colorthief)
  - Pillow: 图片元数据读取 (pip install Pillow)
  - EasyOCR: 光学字符识别 (pip install easyocr)
  - ultralytics: YOLOv8 目标检测 (pip install ultralytics)
  - CLIP: 图片语义匹配 (pip install open-clip-torch)

消息协议：
  请求：{"id":"req_1","method":"analyze_colors","params":{"image_path":"/path/to/img.png"}}
  响应：{"id":"req_1","success":true,"result":{...}}
  错误：{"id":"req_1","success":false,"error":{"code":"MODEL_ERROR","message":"..."}}
"""

import sys
import json
import traceback
import os
import importlib
import importlib.util
import shutil

# 确保 stdout 使用 UTF-8 编码（Windows 兼容）
if sys.platform == "win32":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

# ---- 模型注册表 ----
# 每个模型定义：check() 检测可用性，ensure() 确保安装
MODELS = {}


def register_model(name, check_fn, install_hint):
    """注册一个可选模型"""
    MODELS[name] = {"check": check_fn, "install_hint": install_hint, "loaded": False}


class ModelNotInstalledError(RuntimeError):
    """可选模型未安装（**环境层**事实，不是模型/工具错误）。

    2026-11-28：单独成类 ⇒ 响应带 `code='MODEL_NOT_INSTALLED'`，TS 侧据此把失败归为
    `env_unavailable`（不计入 invalid turn / circuit_breaker），而不是通用 `MODEL_ERROR`。
    """


def ensure_model(name):
    """确保模型已导入，失败则抛出"""
    model = MODELS.get(name)
    if not model:
        raise RuntimeError(f"Unknown model: {name}")
    if model["loaded"]:
        return
    try:
        model["check"]()
        model["loaded"] = True
    except ImportError as e:
        raise ModelNotInstalledError(
            f"Model '{name}' is not installed. Install it: {model['install_hint']}"
        ) from e


# ---- 模型: colorthief (主色调提取) ----
def _check_colorthief():
    import colorthief  # noqa: F401


register_model("colorthief", _check_colorthief, "pip install colorthief")

# ---- 模型: Pillow (图片元数据) ----
def _check_pillow():
    from PIL import Image  # noqa: F401


register_model("pillow", _check_pillow, "pip install Pillow")

# ---- 模型: EasyOCR (文字识别) ----
def _check_easyocr():
    import easyocr  # noqa: F401


register_model("easyocr", _check_easyocr, "pip install easyocr")

# ---- 模型: ultralytics/YOLO (目标检测) ----
def _check_ultralytics():
    import ultralytics  # noqa: F401


register_model("ultralytics", _check_ultralytics, "pip install ultralytics")

# ---- 模型: open_clip (语义匹配) ----
def _check_clip():
    import open_clip  # noqa: F401


register_model("open_clip", _check_clip, "pip install open-clip-torch")


# ---- 可选依赖检查（环境层：缺失 ⇒ MODEL_NOT_INSTALLED） ----
def _check_module(module_name, install_hint):
    """导入可选依赖；缺失 ⇒ ModelNotInstalledError（TS 侧归 env_unavailable）。"""
    try:
        return importlib.import_module(module_name)
    except ImportError as e:
        raise ModelNotInstalledError(
            f"Model '{module_name}' is not installed. Install it: {install_hint}"
        ) from e


def _check_cv2():
    import cv2  # noqa: F401


register_model("cv2", _check_cv2, "pip install opencv-python")


def _check_torch():
    import torch  # noqa: F401


register_model("torch", _check_torch, "pip install torch")


def _check_sam():
    _check_module("segment_anything", "pip install segment-anything")


register_model("sam", _check_sam, "pip install segment-anything")


def _check_timm():
    _check_module("timm", "pip install timm")


register_model("timm", _check_timm, "pip install timm")


# ---------------------------------------------------------------------------
#  命令处理器
# ---------------------------------------------------------------------------

def handle_analyze_colors(params):
    """
    提取图片主色调
    返回：{"palette": [{"r":255,"g":0,"b":0}, ...], "dominant": {"r":255,"g":0,"b":0}}
    """
    # 先校验输入再加载模型（与其它 handler 同口径）
    image_path = params.get("image_path")
    if not image_path:
        return _error("MISSING_PARAM", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    ensure_model("colorthief")
    from colorthief import ColorThief

    try:
        count = int(params.get("count", 5))
    except (TypeError, ValueError):
        count = 5
    count = max(2, min(20, count))
    ct = ColorThief(image_path)

    # 主色调
    dominant = ct.get_color(quality=1)
    # 调色板
    palette = ct.get_palette(color_count=count, quality=1 if count <= 5 else 10)

    return {
        "palette": [_rgb_dict(c) for c in palette],
        "dominant": _rgb_dict(dominant),
    }


def handle_analyze_metadata(params):
    """
    读取图片元数据
    返回：{"width": 1920, "height": 1080, "format": "JPEG", "file_size": 123456}
    """
    image_path = params.get("image_path")
    if not image_path:
        return _error("MISSING_PARAM", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    file_size = os.path.getsize(image_path)
    result = {"file_size": file_size}

    try:
        ensure_model("pillow")
        from PIL import Image
        with Image.open(image_path) as img:
            result["width"] = img.width
            result["height"] = img.height
            result["format"] = img.format
            result["mode"] = img.mode
    except Exception:
        # Pillow 失败不影响文件大小信息返回
        result["pillow_available"] = False

    return result


def handle_ocr(params):
    """
    OCR 文字识别
    返回：{"text": "...", "confidence": 0.95, "blocks": [...]}
    """
    # 先校验输入再加载模型：缺文件/参数错误不应先触发重量级依赖加载
    image_path = params.get("image_path")
    if not image_path:
        return _error("MISSING_PARAM", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    raw_languages = params.get("languages")
    languages = (
        [lang for lang in raw_languages if isinstance(lang, str) and lang.strip()]
        if isinstance(raw_languages, list)
        else []
    )
    if not languages:
        languages = ["ch_sim", "en"]

    ensure_model("easyocr")
    import easyocr
    # EasyOCR Reader 是重量级对象，缓存起来复用
    lang_key = "+".join(sorted(languages))
    reader = _get_cached_easyocr_reader(lang_key, languages)

    results = reader.readtext(image_path)

    blocks = []
    full_text_parts = []
    total_confidence = 0
    for (bbox, text, confidence) in results:
        blocks.append({
            "text": text,
            "confidence": round(float(confidence), 4),
            "bbox": [[int(p[0]), int(p[1])] for p in bbox],
        })
        full_text_parts.append(text)
        total_confidence += confidence

    avg_confidence = (total_confidence / len(results)) if results else 0

    return {
        "text": "\n".join(full_text_parts),
        "confidence": round(float(avg_confidence), 4),
        "blocks": blocks,
        "language": lang_key,
    }


# EasyOCR Reader 缓存
_easyocr_readers = {}

def _get_cached_easyocr_reader(lang_key, languages):
    """获取或创建 EasyOCR Reader（带缓存）"""
    import easyocr
    if lang_key not in _easyocr_readers:
        _easyocr_readers[lang_key] = easyocr.Reader(languages, gpu=False)
    return _easyocr_readers[lang_key]


def handle_object_detection(params):
    """
    YOLO 目标检测
    返回：{"objects": [{"label": "person", "confidence": 0.92, "bbox": [x,y,w,h]}, ...]}
    """
    image_path = params.get("image_path")
    if not image_path:
        return _error("MISSING_PARAM", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    ensure_model("ultralytics")
    from ultralytics import YOLO

    model_name = params.get("model", "yolov8n")
    # YOLO 模型也缓存复用
    model = _get_cached_yolo_model(model_name)

    results = model(image_path)
    objects = []
    for result in results:
        boxes = result.boxes
        if boxes is None:
            continue
        for box in boxes:
            cls_id = int(box.cls[0].item())
            label = result.names.get(cls_id, f"class_{cls_id}")
            confidence = float(box.conf[0].item())
            xywh = box.xywh[0].tolist()
            objects.append({
                "label": label,
                "confidence": round(confidence, 4),
                "bbox": {
                    "x": round(xywh[0], 2),
                    "y": round(xywh[1], 2),
                    "width": round(xywh[2], 2),
                    "height": round(xywh[3], 2),
                },
            })

    return {
        "objects": objects,
        "count": len(objects),
        "model": model_name,
    }


_yolo_models = {}


def _media_models_dir():
    """受管模型目录（与 SAM checkpoint 默认位置同源：~/.pyapp/models）。"""
    return os.path.join(os.path.expanduser("~"), ".pyapp", "models")


def _get_cached_yolo_model(model_name):
    """获取或创建 YOLO 模型（带缓存；权重落受管模型目录，不污染当前工作目录）"""
    from ultralytics import YOLO
    raw_name = str(model_name or "").strip()
    name = raw_name[:-3] if raw_name.endswith(".pt") else raw_name
    if (
        not name
        or "/" in name
        or "\\" in name
        or ".." in name
        or any(ch.isspace() for ch in name)
    ):
        raise RuntimeError(f"Invalid YOLO model name: {raw_name!r}")
    if name not in _yolo_models:
        models_dir = _media_models_dir()
        os.makedirs(models_dir, exist_ok=True)
        # 传完整路径：ultralytics 将权重下载/缓存到受管模型目录（而非 cwd）
        _yolo_models[name] = YOLO(os.path.join(models_dir, f"{name}.pt"))
    return _yolo_models[name]


def handle_image_similarity(params):
    """
    CLIP 图片语义匹配
    返回：{"similarity": 0.85, "label": "best_match_label"}
    支持两种模式：
      - image vs text：计算图片与文本描述的匹配度
      - image vs image：计算两张图片的语义相似度
    """
    # 先校验输入再加载模型：缺文件/缺参数不应先触发重量级依赖加载
    image_path = params.get("image_path")
    if not image_path:
        return _error("MISSING_PARAM", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    labels = params.get("labels")
    compare_path = params.get("compare_path")
    if not labels and not compare_path and not params.get("text"):
        return _error(
            "MISSING_PARAM",
            "Requires 'labels', 'compare_path', or 'text' parameter",
        )
    if compare_path and not os.path.isfile(compare_path):
        return _error("FILE_NOT_FOUND", f"Compare image not found: {compare_path}")

    ensure_model("open_clip")
    import open_clip
    import torch
    from PIL import Image

    # 加载 CLIP 模型（缓存）
    model, preprocess, tokenizer = _get_cached_clip_model()

    pil_image = Image.open(image_path).convert("RGB")
    image_input = preprocess(pil_image).unsqueeze(0)

    with torch.no_grad():
        image_features = model.encode_image(image_input)
        image_features /= image_features.norm(dim=-1, keepdim=True)

    # 模式 1: 图片 vs 文本标签列表
    if labels:
        text_tokens = tokenizer(labels)
        with torch.no_grad():
            text_features = model.encode_text(text_tokens)
            text_features /= text_features.norm(dim=-1, keepdim=True)

        similarity = (image_features @ text_features.T).squeeze(0)
        best_idx = int(similarity.argmax().item())

        return {
            "similarity": round(float(similarity.max().item()), 4),
            "label": labels[best_idx],
            "allScores": {label: round(float(score.item()), 4) for label, score in zip(labels, similarity)},
            "mode": "image_vs_text",
        }

    # 模式 2: 图片 vs 图片
    compare_path = params.get("compare_path")
    if compare_path:
        if not os.path.isfile(compare_path):
            return _error("FILE_NOT_FOUND", f"Compare image not found: {compare_path}")

        compare_image = Image.open(compare_path).convert("RGB")
        compare_input = preprocess(compare_image).unsqueeze(0)

        with torch.no_grad():
            compare_features = model.encode_image(compare_input)
            compare_features /= compare_features.norm(dim=-1, keepdim=True)

        sim = float((image_features @ compare_features.T).item())
        return {
            "similarity": round(sim, 4),
            "mode": "image_vs_image",
        }

    # 模式 3: 图片 vs 单个文本
    text = params.get("text")
    if text:
        text_tokens = tokenizer([text])
        with torch.no_grad():
            text_features = model.encode_text(text_tokens)
            text_features /= text_features.norm(dim=-1, keepdim=True)

        sim = float((image_features @ text_features.T).item())
        return {
            "similarity": round(sim, 4),
            "text": text,
            "mode": "image_vs_text",
        }

    return _error("MISSING_PARAM", "Requires 'labels', 'compare_path', or 'text' parameter")


_clip_model_cache = None

def _get_cached_clip_model():
    """获取或创建 CLIP 模型（全局单例缓存）"""
    global _clip_model_cache
    import open_clip
    if _clip_model_cache is None:
        # 使用 ViT-B-32 作为默认模型（轻量、快速）
        model, _, preprocess = open_clip.create_model_and_transforms(
            "ViT-B-32", pretrained="laion2b_s34b_b79k"
        )
        tokenizer = open_clip.get_tokenizer("ViT-B-32")
        _clip_model_cache = (model, preprocess, tokenizer)
    return _clip_model_cache


def handle_health(_params):
    """健康检查"""
    return {
        "status": "ok",
        "python_version": sys.version,
        "models": list(MODELS.keys()),
        "loaded_models": [name for name, m in MODELS.items() if m["loaded"]],
    }


# 可选模型的 import 模块名（capabilities 用 find_spec 探测，避免导入重量级依赖）
_MODEL_MODULES = {
    "colorthief": "colorthief",
    "pillow": "PIL",
    "easyocr": "easyocr",
    "ultralytics": "ultralytics",
    "open_clip": "open_clip",
    "cv2": "cv2",
    "torch": "torch",
    "sam": "segment_anything",
    "timm": "timm",
}


def handle_capabilities(_params):
    """视觉能力探测（轻量：find_spec 不导入模块；供 diagnostics/安装引导）"""
    models = {}
    for name, meta in MODELS.items():
        module = _MODEL_MODULES.get(name)
        try:
            installed = bool(
                module and importlib.util.find_spec(module) is not None
            )
        except (ImportError, ValueError, ModuleNotFoundError):
            installed = False
        models[name] = {
            "installed": installed,
            "install_hint": meta["install_hint"],
        }
    return {
        "python_version": sys.version,
        "models": models,
        "ffmpeg": shutil.which("ffmpeg") is not None,
        "ffprobe": shutil.which("ffprobe") is not None,
        "sam_checkpoint": _resolve_sam_checkpoint(),
    }


# ---------------------------------------------------------------------------
#  SAM 分割 & Depth 估计 (P1-7: 高级视觉扩展)
# ---------------------------------------------------------------------------

_sam_predictor = None


def _resolve_sam_checkpoint():
    """定位 SAM ViT-B 权重：LIRI_SAM_CHECKPOINT 或 ~/.pyapp/models/ 下默认文件名。"""
    env_path = os.environ.get("LIRI_SAM_CHECKPOINT")
    candidates = [env_path] if env_path else []
    models_dir = _media_models_dir()
    candidates.extend([
        os.path.join(models_dir, "sam_vit_b_01ec64.pth"),
        os.path.join(models_dir, "sam_vit_b.pth"),
    ])
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def _get_sam_predictor():
    """懒加载 SAM (Segment Anything Model) 预测器"""
    global _sam_predictor
    if _sam_predictor is None:
        ensure_model("sam")
        ensure_model("torch")
        from segment_anything import sam_model_registry, SamPredictor
        import torch

        checkpoint = _resolve_sam_checkpoint()
        if not checkpoint:
            raise ModelNotInstalledError(
                "SAM checkpoint not found. Set LIRI_SAM_CHECKPOINT or place "
                "sam_vit_b_01ec64.pth under ~/.pyapp/models/"
            )
        device = "cuda" if torch.cuda.is_available() else "cpu"
        # 使用轻量级 ViT-B 模型
        model = sam_model_registry["vit_b"](checkpoint=checkpoint)
        model.to(device)
        _sam_predictor = SamPredictor(model)
    return _sam_predictor


def handle_sam_segment(params):
    """
    SAM 图像分割
    参数: image_path (str), points (可选 [(x,y), ...]), labels (可选 [1/-1, ...])
    返回: 分割 mask 的 base64 编码
    """
    image_path = params.get("image_path")
    if not image_path:
        return _error("INVALID_PARAMS", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    try:
        ensure_model("cv2")
        ensure_model("sam")
        ensure_model("torch")
        import cv2
        import base64
        import numpy as np

        image = cv2.imread(image_path)
        if image is None:
            return _error("IMAGE_ERROR", f"Cannot read image: {image_path}")

        image = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
        predictor = _get_sam_predictor()
        predictor.set_image(image)

        # 如果有用户提供的点，使用点提示；否则以图像中心点作为前景提示
        # （SAM 必须有 point/box/mask 之一作为 prompt，不能无提示调用）
        points = params.get("points")
        if points:
            input_points = np.array(points)
            input_labels = np.array(params.get("labels", [1] * len(points)))
        else:
            h, w = image.shape[:2]
            input_points = np.array([[w / 2.0, h / 2.0]])
            input_labels = np.array([1])
        masks, scores, _ = predictor.predict(
            point_coords=input_points,
            point_labels=input_labels,
            multimask_output=True,
        )

        if masks is None or len(masks) == 0:
            return _error("SEGMENT_FAILED", "No masks generated")

        # 取最高置信度的 mask，编码为 PNG base64；scores 与 masks 同长度（只返回选中的那个）
        has_scores = scores is not None and len(scores) > 0
        best_idx = int(scores.argmax()) if has_scores else 0
        best_mask = masks[best_idx]
        best_score = float(scores[best_idx]) if has_scores else 1.0
        mask_image = (best_mask * 255).astype("uint8")
        _, buffer = cv2.imencode(".png", mask_image)
        mask_b64 = base64.b64encode(buffer).decode("utf-8")

        return {
            "masks": [mask_b64],
            "scores": [round(best_score, 4)],
        }
    except ModelNotInstalledError:
        raise
    except Exception as e:
        return _error("SAM_ERROR", str(e))


_midas_model = None
_midas_transform = None


def _get_midas():
    """懒加载 MiDaS 深度估计模型"""
    global _midas_model, _midas_transform
    if _midas_model is None:
        import torch

        ensure_model("timm")
        # MiDaS_small 的 backbone 在 hubconf 内部还会 torch.hub.load(
        # "rwightman/gen-efficientnet-pytorch", ...)，而嵌套调用默认 trust_repo="check"：
        # 非交互环境（worker stdin/stdout 被 RPC 占用）下会因仓库未缓存而报
        # "Untrusted repository."（真机 2026-12-25 实测）。预先把官方依赖仓库拉入缓存并信任。
        try:
            torch.hub.load(
                "rwightman/gen-efficientnet-pytorch",
                "tf_efficientnet_lite3",
                pretrained=False,
                trust_repo=True,
            )
        except TypeError:
            # 旧版 torch 无 trust_repo 参数（亦无信任闸）
            try:
                torch.hub.load(
                    "rwightman/gen-efficientnet-pytorch",
                    "tf_efficientnet_lite3",
                    pretrained=False,
                )
            except Exception:
                pass
        except Exception:
            # 预取失败（网络等）交给主加载路径如实报错
            pass

        try:
            _midas_model = torch.hub.load(
                "intel-isl/MiDaS", "MiDaS_small", trust_repo=True
            )
            _midas_transform = torch.hub.load(
                "intel-isl/MiDaS", "transforms", trust_repo=True
            ).small_transform
        except TypeError:
            # 旧版 torch 无 trust_repo 参数
            _midas_model = torch.hub.load("intel-isl/MiDaS", "MiDaS_small")
            _midas_transform = torch.hub.load(
                "intel-isl/MiDaS", "transforms"
            ).small_transform

        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        _midas_model.to(device)
        _midas_model.eval()

    return _midas_model, _midas_transform


def handle_depth_estimate(params):
    """
    MiDaS 单图深度估计
    参数: image_path (str)
    返回: 深度灰度图的 base64 编码
    """
    image_path = params.get("image_path")
    if not image_path:
        return _error("INVALID_PARAMS", "image_path is required")
    if not os.path.isfile(image_path):
        return _error("FILE_NOT_FOUND", f"Image not found: {image_path}")

    try:
        ensure_model("cv2")
        ensure_model("torch")
        import cv2
        import torch
        import numpy as np
        import base64

        img_bgr = cv2.imread(image_path)
        if img_bgr is None:
            return _error("IMAGE_ERROR", f"Cannot read image: {image_path}")
        # MiDaS transforms 期望 RGB；cv2.imread 返回 BGR
        img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)

        model, transform = _get_midas()
        device = next(model.parameters()).device

        input_batch = transform(img_rgb).to(device)

        with torch.no_grad():
            prediction = model(input_batch)
            prediction = torch.nn.functional.interpolate(
                prediction.unsqueeze(1),
                size=img_bgr.shape[:2],
                mode="bicubic",
                align_corners=False,
            ).squeeze()

        depth = prediction.cpu().numpy()

        # 归一化到 0-255
        depth_min = depth.min()
        depth_max = depth.max()
        if depth_max - depth_min > 0:
            depth_normalized = ((depth - depth_min) / (depth_max - depth_min)) * 255
        else:
            depth_normalized = np.zeros_like(depth)

        depth_uint8 = depth_normalized.astype("uint8")
        _, buffer = cv2.imencode(".png", depth_uint8)
        depth_b64 = base64.b64encode(buffer).decode("utf-8")

        return {
            "depth_image": depth_b64,
            "min_depth": float(depth_min),
            "max_depth": float(depth_max),
        }
    except ModelNotInstalledError:
        raise
    except Exception as e:
        return _error("DEPTH_ERROR", str(e))


def handle_extract_frames(params):
    """
    使用 ffmpeg 提取视频关键帧 (P1-3)
    参数: video_path (str), max_frames (int, 默认10), output_dir (str)
    返回: frames 文件路径列表
    """
    import subprocess
    import os
    import tempfile

    video_path = params.get("video_path")
    if not video_path or not os.path.isfile(video_path):
        return _error("INVALID_PARAMS", "video_path is required and must exist")

    try:
        max_frames = int(params.get("max_frames", 10))
    except (TypeError, ValueError):
        max_frames = 10
    max_frames = max(1, min(20, max_frames))
    output_dir = params.get("output_dir") or tempfile.mkdtemp(prefix="video_frames_")
    os.makedirs(output_dir, exist_ok=True)

    output_pattern = os.path.join(output_dir, "frame-%04d.jpg")

    try:
        # FFmpeg >= 5.1 用 -fps_mode vfr（FFmpeg 9 已移除 -vsync），旧版回退 -vsync vfr
        sync_args = ["-vsync", "vfr"]
        try:
            probe_sync = subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "quiet",
                 "-fps_mode", "vfr", "-version"],
                capture_output=True, text=True, timeout=5,
            )
            if probe_sync.returncode == 0:
                sync_args = ["-fps_mode", "vfr"]
        except Exception:
            pass

        # 优先使用 scene 检测，失败则均匀间隔
        cmd = [
            "ffmpeg", "-y", "-i", video_path,
            "-vf", "select='gt(scene,0.3)',scale=1024:-1",
            *sync_args,
            "-frames:v", str(max_frames),
            output_pattern,
        ]
        def _collect_frames():
            return sorted([
                os.path.join(output_dir, f)
                for f in os.listdir(output_dir)
                if f.startswith("frame-") and f.endswith(".jpg")
            ])

        result = subprocess.run(cmd, capture_output=True, text=True, timeout=180)

        # 退出码 0 但 0 帧（静态画面无场景切换）同样需要回退均匀采样
        if result.returncode != 0 or len(_collect_frames()) == 0:
            # 回退: 均匀间隔抽取
            fps_cmd = ["ffprobe", "-v", "quiet", "-print_format", "json",
                       "-show_format", video_path]
            probe = subprocess.run(fps_cmd, capture_output=True, text=True, timeout=10)
            duration = 60
            if probe.returncode == 0:
                import json as _json
                info = _json.loads(probe.stdout)
                duration = float(info.get("format", {}).get("duration", 60))

            interval = max(1, duration / max_frames)
            cmd2 = [
                "ffmpeg", "-y", "-i", video_path,
                "-vf", f"fps=1/{interval},scale=1024:-1",
                *sync_args,
                "-frames:v", str(max_frames),
                output_pattern,
            ]
            subprocess.run(cmd2, capture_output=True, text=True, timeout=180)

        # 收集输出帧
        frames = _collect_frames()

        return {
            "frames": frames,
            "frame_count": len(frames),
            "output_dir": output_dir,
        }
    except FileNotFoundError:
        return _error("FFMPEG_NOT_FOUND", "ffmpeg 不可用，请安装 ffmpeg")
    except Exception as e:
        return _error("EXTRACT_ERROR", str(e))


# ---------------------------------------------------------------------------
#  消息分发
# ---------------------------------------------------------------------------

HANDLERS = {
    "analyze_colors": handle_analyze_colors,
    "analyze_metadata": handle_analyze_metadata,
    "ocr": handle_ocr,
    "object_detection": handle_object_detection,
    "image_similarity": handle_image_similarity,
    "health": handle_health,
    "capabilities": handle_capabilities,
    "sam_segment": handle_sam_segment,
    "depth_estimate": handle_depth_estimate,
    "extract_frames": handle_extract_frames,
}


def _rgb_dict(rgb_tuple):
    return {"r": rgb_tuple[0], "g": rgb_tuple[1], "b": rgb_tuple[2]}


def _error(code, message):
    return {"__error__": True, "code": code, "message": message}


def process_request(msg):
    """处理单个 JSON-RPC 请求，返回响应 dict"""
    req_id = msg.get("id", "unknown")
    method = msg.get("method", "")
    params = msg.get("params", {})

    if method not in HANDLERS:
        return {
            "id": req_id,
            "success": False,
            "error": {"code": "UNKNOWN_METHOD", "message": f"Unknown method: {method}"},
        }

    try:
        result = HANDLERS[method](params)
        if isinstance(result, dict) and result.get("__error__"):
            return {
                "id": req_id,
                "success": False,
                "error": {"code": result["code"], "message": result["message"]},
            }
        return {"id": req_id, "success": True, "result": result}
    except ModelNotInstalledError as e:
        # 环境层事实：本机没装该可选模型（TS 侧据此判 env_unavailable，不计 invalid turn）
        return {
            "id": req_id,
            "success": False,
            "error": {"code": "MODEL_NOT_INSTALLED", "message": str(e)},
        }
    except RuntimeError as e:
        return {
            "id": req_id,
            "success": False,
            "error": {"code": "MODEL_ERROR", "message": str(e)},
        }
    except Exception as e:
        return {
            "id": req_id,
            "success": False,
            "error": {"code": "INTERNAL_ERROR", "message": str(e)},
        }


# ---------------------------------------------------------------------------
#  主循环
# ---------------------------------------------------------------------------

def main():
    """StdIO JSON-RPC 主循环：读一行 → 处理 → 写一行 → 刷新"""
    # 启动信号
    startup_msg = json.dumps({
        "type": "startup",
        "pid": os.getpid(),
        "models": list(MODELS.keys()),
    })
    sys.stdout.write(startup_msg + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        # 处理关闭信号
        if line == "__SHUTDOWN__":
            break

        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            resp = json.dumps({
                "id": "unknown",
                "success": False,
                "error": {"code": "INVALID_JSON", "message": "Failed to parse JSON"},
            })
            sys.stdout.write(resp + "\n")
            sys.stdout.flush()
            continue

        response = process_request(msg)
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
