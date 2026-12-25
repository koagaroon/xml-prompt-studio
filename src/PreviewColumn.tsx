import { useEffect, useRef } from "react";
import { cx, splitLongPreviewText, splitPreviewLineLead } from "./helpers";
import type { PreviewLine } from "./types";

type PreviewColumnProps = {
  xmlPreview: string;
  previewLines: PreviewLine[];
  previewFailed: boolean;
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  followSelection: boolean;
  activeNodeId: string;
  previewPending: boolean;
  copyToken: number;
};

function renderText(text: string) {
  const chunks = splitLongPreviewText(text);
  return typeof chunks === "string"
    ? chunks
    : chunks.map((chunk, index) => <span key={index}>{chunk}</span>);
}

export function PreviewColumn({
  xmlPreview,
  previewLines,
  previewFailed,
  page,
  pageCount,
  onPageChange,
  followSelection,
  activeNodeId,
  previewPending,
  copyToken,
}: PreviewColumnProps) {
  const selectedRow = useRef<HTMLDivElement>(null);
  const selectedIndex = previewLines.findIndex(
    (line) => line.primary && line.nodeId === activeNodeId
  );
  useEffect(() => {
    const row = selectedRow.current;
    if (followSelection && row) {
      const tallerThanView = row.parentElement && row.clientHeight > row.parentElement.clientHeight;
      row.scrollIntoView({ block: tallerThanView ? "start" : "nearest", inline: "nearest" });
    }
  }, [followSelection, activeNodeId, selectedIndex, page]);

  return (
    <section className="column preview">
      <h2 className="column-title">Preview</h2>
      <div className="preview-pane" aria-busy={previewPending}>
        {pageCount > 1 && (
          <label className="preview-pages">
            Page {page + 1} of {pageCount} · Copy XML includes all pages
            <input
              type="range"
              aria-label="Preview page"
              min={1}
              max={pageCount}
              value={page + 1}
              onChange={(event) => onPageChange(event.currentTarget.valueAsNumber - 1)}
            />
          </label>
        )}
        <div className="preview-scroll" key={`page-${page}`}>
          {xmlPreview ? (
            previewLines.map((line) => {
              const isActive = line.kind !== "separator" && line.nodeId === activeNodeId;
              const split = splitPreviewLineLead(line.text);
              return (
                <div
                  key={`${line.nodeId}-${line.kind}`}
                  ref={isActive && line.primary ? selectedRow : null}
                  className={cx("preview-line", isActive && "is-active")}
                >
                  <span className="preview-indicator" aria-hidden="true">
                    {isActive && line.primary ? ">" : ""}
                  </span>
                  <span>
                    {split ? (
                      <>
                        <span className="preview-lead">{renderText(split.lead)}</span>
                        {renderText(split.rest)}
                      </>
                    ) : (
                      renderText(line.text)
                    )}
                  </span>
                </div>
              );
            })
          ) : (
            <div className="preview-empty" role="status">
              {previewFailed
                ? "Preview unavailable. Reduce the document size to resume preview and copying."
                : "Fix validation issues to see the preview."}
            </div>
          )}
        </div>
        {previewPending && (
          <div className="preview-updating-note" role="status">
            Preview updating...
          </div>
        )}
        {copyToken > 0 && (
          <div key={`copy-${copyToken}`} className="bloom-overlay" aria-hidden="true" />
        )}
      </div>
    </section>
  );
}
