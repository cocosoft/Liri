import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeEditSessionApi } from "../../services/officeEditSession";
import { useOfficeStore } from "../../stores/officeStore";
import type {
  OfficeEditSession,
  OfficePdfOverlayInfo,
} from "../../types/office";
import {
  computeAlignPatches,
  computeGroupScalePatches,
  type OverlayAlignMode,
} from "./pdfOverlayBox";

/** 叠加对象方向键微调步长（普通 1pt，Shift 10pt；PDF y 轴向上）。 */
export function pdfOverlayNudgeDelta(
  key: string,
  shiftKey: boolean,
): { dx: number; dy: number } | null {
  const step = shiftKey ? 10 : 1;
  switch (key) {
    case "ArrowLeft":
      return { dx: -step, dy: 0 };
    case "ArrowRight":
      return { dx: step, dy: 0 };
    case "ArrowUp":
      return { dx: 0, dy: step };
    case "ArrowDown":
      return { dx: 0, dy: -step };
    default:
      return null;
  }
}

/** 将叠加对象元数据还原为创建操作（复制叠加对象时使用，默认偏移 12pt）。 */
export function overlayCreateOperation(
  overlay: OfficePdfOverlayInfo,
): Record<string, unknown> | null {
  const action = overlay.action.toLowerCase();
  const base = {
    page: overlay.page,
    x: Math.round((overlay.x ?? 72) + 12),
    y: Math.round((overlay.y ?? 72) - 12),
  };
  if (action === "text_overlay" || action === "text") {
    return {
      action: "text_overlay",
      ...base,
      text: overlay.text ?? "",
      ...(overlay.fontSize !== undefined
        ? { font_size: overlay.fontSize }
        : {}),
      ...(overlay.color ? { color: overlay.color } : {}),
      ...(overlay.opacity !== undefined ? { opacity: overlay.opacity } : {}),
      ...(overlay.rotation !== undefined
        ? { rotation: overlay.rotation }
        : {}),
      ...(overlay.fontPath ? { font_path: overlay.fontPath } : {}),
      ...(overlay.bold !== undefined ? { bold: overlay.bold } : {}),
      ...(overlay.textShadow !== undefined
        ? { text_shadow: overlay.textShadow }
        : {}),
      ...(overlay.textStroke !== undefined
        ? { text_stroke: overlay.textStroke }
        : {}),
      ...(overlay.textShadowColor
        ? { text_shadow_color: overlay.textShadowColor }
        : {}),
      ...(overlay.textShadowOffset !== undefined
        ? { text_shadow_offset: overlay.textShadowOffset }
        : {}),
      ...(overlay.textShadowAngle !== undefined
        ? { text_shadow_angle: overlay.textShadowAngle }
        : {}),
      ...(overlay.textStrokeColor
        ? { text_stroke_color: overlay.textStrokeColor }
        : {}),
      ...(overlay.textStrokeWidth !== undefined
        ? { text_stroke_width: overlay.textStrokeWidth }
        : {}),
      ...(overlay.gradientStartColor
        ? { gradient_start_color: overlay.gradientStartColor }
        : {}),
      ...(overlay.gradientEndColor
        ? { gradient_end_color: overlay.gradientEndColor }
        : {}),
    };
  }
  if (action === "stamp") {
    return {
      action: "stamp",
      ...base,
      text: overlay.text ?? "",
      ...(overlay.width !== undefined ? { width: overlay.width } : {}),
      ...(overlay.height !== undefined ? { height: overlay.height } : {}),
      ...(overlay.fontSize !== undefined
        ? { font_size: overlay.fontSize }
        : {}),
      ...(overlay.color ? { color: overlay.color } : {}),
      ...(overlay.opacity !== undefined ? { opacity: overlay.opacity } : {}),
      ...(overlay.rotation !== undefined
        ? { rotation: overlay.rotation }
        : {}),
      ...(overlay.fontPath ? { font_path: overlay.fontPath } : {}),
      ...(overlay.borderWidth !== undefined
        ? { border_width: overlay.borderWidth }
        : {}),
      ...(overlay.borderColor
        ? { border_color: overlay.borderColor }
        : {}),
      ...(overlay.borderRadius !== undefined
        ? { border_radius: overlay.borderRadius }
        : {}),
      ...(overlay.borderStyle
        ? { border_style: overlay.borderStyle }
        : {}),
      ...(overlay.fillColor ? { fill_color: overlay.fillColor } : {}),
      ...(overlay.bold !== undefined ? { bold: overlay.bold } : {}),
      ...(overlay.textAlign ? { text_align: overlay.textAlign } : {}),
      ...(overlay.textShadow !== undefined
        ? { text_shadow: overlay.textShadow }
        : {}),
      ...(overlay.textStroke !== undefined
        ? { text_stroke: overlay.textStroke }
        : {}),
      ...(overlay.textShadowColor
        ? { text_shadow_color: overlay.textShadowColor }
        : {}),
      ...(overlay.textShadowOffset !== undefined
        ? { text_shadow_offset: overlay.textShadowOffset }
        : {}),
      ...(overlay.textShadowAngle !== undefined
        ? { text_shadow_angle: overlay.textShadowAngle }
        : {}),
      ...(overlay.textStrokeColor
        ? { text_stroke_color: overlay.textStrokeColor }
        : {}),
      ...(overlay.textStrokeWidth !== undefined
        ? { text_stroke_width: overlay.textStrokeWidth }
        : {}),
      ...(overlay.gradientStartColor
        ? { gradient_start_color: overlay.gradientStartColor }
        : {}),
      ...(overlay.gradientEndColor
        ? { gradient_end_color: overlay.gradientEndColor }
        : {}),
    };
  }
  if (action === "image_overlay" || action === "image") {
    if (!overlay.imagePath) return null;
    return {
      action: "image_overlay",
      ...base,
      image_path: overlay.imagePath,
      ...(overlay.width !== undefined ? { width: overlay.width } : {}),
      ...(overlay.height !== undefined ? { height: overlay.height } : {}),
      ...(overlay.opacity !== undefined ? { opacity: overlay.opacity } : {}),
      ...(overlay.rotation !== undefined
        ? { rotation: overlay.rotation }
        : {}),
    };
  }
  if (action === "annotation" || action === "annotate") {
    return {
      action: "annotation",
      annotation_type: overlay.annotationType ?? "highlight",
      ...base,
      ...(overlay.width !== undefined ? { width: overlay.width } : {}),
      ...(overlay.height !== undefined ? { height: overlay.height } : {}),
      ...(overlay.text !== undefined ? { text: overlay.text } : {}),
      ...(overlay.color ? { color: overlay.color } : {}),
      ...(overlay.opacity !== undefined ? { opacity: overlay.opacity } : {}),
      ...(overlay.fontSize !== undefined
        ? { font_size: overlay.fontSize }
        : {}),
      ...(overlay.fontPath ? { font_path: overlay.fontPath } : {}),
      ...(overlay.bold !== undefined ? { bold: overlay.bold } : {}),
      ...(overlay.textShadow !== undefined
        ? { text_shadow: overlay.textShadow }
        : {}),
      ...(overlay.textStroke !== undefined
        ? { text_stroke: overlay.textStroke }
        : {}),
      ...(overlay.textShadowColor
        ? { text_shadow_color: overlay.textShadowColor }
        : {}),
      ...(overlay.textShadowOffset !== undefined
        ? { text_shadow_offset: overlay.textShadowOffset }
        : {}),
      ...(overlay.textShadowAngle !== undefined
        ? { text_shadow_angle: overlay.textShadowAngle }
        : {}),
      ...(overlay.textStrokeColor
        ? { text_stroke_color: overlay.textStrokeColor }
        : {}),
      ...(overlay.textStrokeWidth !== undefined
        ? { text_stroke_width: overlay.textStrokeWidth }
        : {}),
      ...(overlay.gradientStartColor
        ? { gradient_start_color: overlay.gradientStartColor }
        : {}),
      ...(overlay.gradientEndColor
        ? { gradient_end_color: overlay.gradientEndColor }
        : {}),
    };
  }
  return null;
}

/** PDF 草稿会话叠加对象列表与移动/删除操作。 */
export function usePdfOverlayEditing({
  selectedFile,
  activeSession,
  enabled,
  onError,
}: {
  selectedFile: { id: string; name: string; path?: string } | null | undefined;
  activeSession: Pick<OfficeEditSession, "id" | "revision"> | null | undefined;
  enabled: boolean;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const [overlays, setOverlays] = useState<OfficePdfOverlayInfo[]>([]);
  const [selectedRevisions, setSelectedRevisions] = useState<number[]>([]);
  const [legacyOverlayIncompatible, setLegacyOverlayIncompatible] =
    useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!enabled || !activeSession) {
      setOverlays([]);
      setLegacyOverlayIncompatible(false);
      return;
    }
    void officeEditSessionApi
      .overlays(activeSession.id)
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          if (res.code === "LEGACY_OVERLAYS_UNSUPPORTED") {
            setLegacyOverlayIncompatible(true);
            onError(
              res.error ??
                t("office.pdfOverlayListFailed", "读取叠加对象失败"),
            );
          } else if (res.code === "EDIT_FAILED") {
            onError(
              res.error ??
                t("office.pdfOverlayListFailed", "读取叠加对象失败"),
            );
          }
          return;
        }
        setLegacyOverlayIncompatible(false);
        setOverlays(res.overlays);
        setSelectedRevisions((prev) =>
          prev.filter((revision) =>
            res.overlays.some((item) => item.revision === revision),
          ),
        );
      })
      .catch(() => {
        // @ignore-catch — 叠加对象列表失败不影响普通预览
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, activeSession?.id, activeSession?.revision, onError, t]);

  useEffect(() => {
    setSelectedRevisions([]);
  }, [selectedFile?.id, activeSession?.id]);

  const selectOverlay = useCallback(
    (revision: number, additive = false) => {
      setSelectedRevisions((prev) => {
        if (!additive) return [revision];
        return prev.includes(revision)
          ? prev.filter((item) => item !== revision)
          : [...prev, revision];
      });
    },
    [],
  );

  const moveOverlay = useCallback(
    async (revision: number, x: number, y: number) => {
      if (!selectedFile) return;
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, {
          action: "update_overlay",
          target_revision: revision,
          x,
          y,
        });
      if (!result.ok) {
        onError(result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"));
        return;
      }
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const resizeOverlay = useCallback(
    async (revision: number, width: number, height: number) => {
      if (!selectedFile) return;
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, {
          action: "update_overlay",
          target_revision: revision,
          width,
          height,
        });
      if (!result.ok) {
        onError(result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"));
        return;
      }
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const updateOverlay = useCallback(
    async (revision: number, patch: Record<string, unknown>) => {
      if (!selectedFile) return;
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, {
          action: "update_overlay",
          target_revision: revision,
          ...patch,
        });
      if (!result.ok) {
        onError(result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"));
        return;
      }
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const rotateOverlaysBy = useCallback(
    async (revisions: number[], delta: number) => {
      if (!selectedFile || revisions.length === 0) return;
      for (const revision of revisions) {
        const overlay = overlays.find(
          (item) => item.revision === revision,
        );
        if (!overlay) continue;
        const next = (((overlay.rotation ?? 0) + delta) % 360 + 360) % 360;
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            rotation: next,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const scaleOverlaysBy = useCallback(
    async (revisions: number[], factor: number) => {
      if (
        !selectedFile ||
        revisions.length === 0 ||
        !Number.isFinite(factor) ||
        factor <= 0
      ) {
        return;
      }
      for (const revision of revisions) {
        const overlay = overlays.find(
          (item) => item.revision === revision,
        );
        if (!overlay) continue;
        const patch: Record<string, unknown> = {};
        if (overlay.width !== undefined) {
          patch.width = Math.max(
            8,
            Math.round(overlay.width * factor * 100) / 100,
          );
        }
        if (overlay.height !== undefined) {
          patch.height = Math.max(
            8,
            Math.round(overlay.height * factor * 100) / 100,
          );
        }
        if (overlay.fontSize !== undefined) {
          patch.font_size = Math.min(
            200,
            Math.max(4, Math.round(overlay.fontSize * factor * 100) / 100),
          );
        }
        if (Object.keys(patch).length === 0) continue;
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            ...patch,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const scaleOverlaysAroundCenter = useCallback(
    async (revisions: number[], factor: number) => {
      if (!selectedFile || revisions.length === 0) return;
      const selected = overlays.filter((overlay) =>
        revisions.includes(overlay.revision),
      );
      const patches = computeGroupScalePatches(selected, factor);
      for (const { revision, patch } of patches) {
        if (Object.keys(patch).length === 0) continue;
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            ...patch,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const alignOverlays = useCallback(
    async (revisions: number[], mode: OverlayAlignMode) => {
      if (!selectedFile || revisions.length === 0) return;
      const selected = overlays.filter((overlay) =>
        revisions.includes(overlay.revision),
      );
      const patches = computeAlignPatches(selected, mode);
      for (const { revision, patch } of patches) {
        if (Object.keys(patch).length === 0) continue;
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            ...patch,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const updateOverlays = useCallback(
    async (revisions: number[], patch: Record<string, unknown>) => {
      if (!selectedFile || revisions.length === 0) return;
      for (const revision of revisions) {
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            ...patch,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const rotateOverlay = useCallback(
    async (revision: number, rotation: number) => {
      if (!selectedFile) return;
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, {
          action: "update_overlay",
          target_revision: revision,
          rotation,
        });
      if (!result.ok) {
        onError(result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"));
        return;
      }
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const nudgeOverlays = useCallback(
    async (revisions: number[], dx: number, dy: number) => {
      if (!selectedFile || revisions.length === 0) return;
      for (const revision of revisions) {
        const overlay = overlays.find(
          (item) => item.revision === revision,
        );
        if (!overlay) continue;
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "update_overlay",
            target_revision: revision,
            x: Math.round((overlay.x ?? 72) + dx),
            y: Math.round((overlay.y ?? 72) + dy),
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayUpdateFailed", "更新叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const moveOverlaysBy = useCallback(
    (revisions: number[], dx: number, dy: number) =>
      nudgeOverlays(revisions, dx, dy),
    [nudgeOverlays],
  );

  const duplicateOverlay = useCallback(
    async (revision: number) => {
      if (!selectedFile) return;
      const overlay = overlays.find(
        (item) => item.revision === revision,
      );
      if (!overlay) return;
      const operation = overlayCreateOperation(overlay);
      if (!operation) {
        onError(
          t(
            "office.pdfOverlayDuplicateUnsupported",
            "该类型叠加对象暂不支持复制",
          ),
        );
        return;
      }
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, operation);
      if (!result.ok) {
        onError(
          result.error ??
            t("office.pdfOverlayDuplicateFailed", "复制叠加对象失败"),
        );
        return;
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const duplicateOverlays = useCallback(
    async (revisions: number[]) => {
      if (!selectedFile || revisions.length === 0) return;
      for (const revision of revisions) {
        const overlay = overlays.find(
          (item) => item.revision === revision,
        );
        if (!overlay) continue;
        const operation = overlayCreateOperation(overlay);
        if (!operation) {
          onError(
            t(
              "office.pdfOverlayDuplicateUnsupported",
              "该类型叠加对象暂不支持复制",
            ),
          );
          return;
        }
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, operation);
        if (!result.ok) {
          onError(
            result.error ??
              t("office.pdfOverlayDuplicateFailed", "复制叠加对象失败"),
          );
          return;
        }
      }
      onError(null);
    },
    [selectedFile, overlays, onError, t],
  );

  const recoverLegacyOverlaySession = useCallback(async () => {
    if (!selectedFile) return;
    const result = await useOfficeStore
      .getState()
      .rebaseEditSession(selectedFile.id);
    if (!result.ok) {
      onError(
        result.error ??
          t("office.pdfOverlayRebaseFailed", "重建编辑会话失败"),
      );
      return;
    }
    setLegacyOverlayIncompatible(false);
    setOverlays([]);
    setSelectedRevisions([]);
    onError(null);
  }, [selectedFile, onError, t]);

  const deleteOverlays = useCallback(
    async (revisions: number[]) => {
      if (!selectedFile || revisions.length === 0) return;
      for (const revision of revisions) {
        const result = await useOfficeStore
          .getState()
          .applyDraftOperation(selectedFile.id, {
            action: "delete_overlay",
            target_revision: revision,
          });
        if (!result.ok) {
          onError(
            result.error ?? t("office.pdfOverlayDeleteFailed", "删除叠加对象失败"),
          );
          return;
        }
      }
      setSelectedRevisions([]);
      onError(null);
    },
    [selectedFile, onError, t],
  );

  const deleteOverlay = useCallback(
    async (revision: number) => {
      await deleteOverlays([revision]);
    },
    [deleteOverlays],
  );

  useEffect(() => {
    if (selectedRevisions.length === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedRevisions([]);
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "d"
      ) {
        const dupTarget = event.target as HTMLElement | null;
        if (
          dupTarget &&
          (dupTarget.tagName === "INPUT" ||
            dupTarget.tagName === "TEXTAREA" ||
            dupTarget.tagName === "SELECT" ||
            dupTarget.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        void duplicateOverlays(selectedRevisions);
        return;
      }
      const nudge = pdfOverlayNudgeDelta(event.key, event.shiftKey);
      if (nudge) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        if (selectedRevisions.length === 0) return;
        event.preventDefault();
        void nudgeOverlays(selectedRevisions, nudge.dx, nudge.dy);
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      void deleteOverlays(selectedRevisions);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedRevisions, nudgeOverlays, deleteOverlays, duplicateOverlays]);

  return {
    overlays,
    selectedRevisions,
    selectOverlay,
    moveOverlay,
    moveOverlaysBy,
    resizeOverlay,
    rotateOverlay,
    rotateOverlaysBy,
    scaleOverlaysBy,
    scaleOverlaysAroundCenter,
    alignOverlays,
    updateOverlay,
    updateOverlays,
    duplicateOverlay,
    duplicateOverlays,
    deleteOverlay,
    deleteOverlays,
    legacyOverlayIncompatible,
    recoverLegacyOverlaySession,
  };
}
