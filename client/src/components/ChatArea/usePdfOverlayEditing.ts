import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeEditSessionApi } from "../../services/officeEditSession";
import { useOfficeStore } from "../../stores/officeStore";
import type {
  OfficeEditSession,
  OfficePdfOverlayInfo,
} from "../../types/office";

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
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!enabled || !activeSession) {
      setOverlays([]);
      return;
    }
    void officeEditSessionApi
      .overlays(activeSession.id)
      .then((res) => {
        if (cancelled || !res.ok) return;
        setOverlays(res.overlays);
        setSelectedRevision((prev) =>
          prev !== null && res.overlays.some((item) => item.revision === prev)
            ? prev
            : null,
        );
      })
      .catch(() => {
        // @ignore-catch — 叠加对象列表失败不影响普通预览
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, activeSession?.id, activeSession?.revision]);

  useEffect(() => {
    setSelectedRevision(null);
  }, [selectedFile?.id, activeSession?.id]);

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

  const deleteOverlay = useCallback(
    async (revision: number) => {
      if (!selectedFile) return;
      const result = await useOfficeStore
        .getState()
        .applyDraftOperation(selectedFile.id, {
          action: "delete_overlay",
          target_revision: revision,
        });
      if (!result.ok) {
        onError(result.error ?? t("office.pdfOverlayDeleteFailed", "删除叠加对象失败"));
        return;
      }
      setSelectedRevision(null);
      onError(null);
    },
    [selectedFile, onError, t],
  );

  useEffect(() => {
    if (selectedRevision === null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedRevision(null);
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
      void deleteOverlay(selectedRevision);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedRevision, deleteOverlay]);

  return {
    overlays,
    selectedRevision,
    selectOverlay: setSelectedRevision,
    moveOverlay,
    resizeOverlay,
    deleteOverlay,
  };
}
