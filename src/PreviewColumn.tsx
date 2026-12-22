import { cx, splitPreviewLineLead } from "./helpers";
import type { PreviewLine } from "./types";

type PreviewColumnProps = {
  xmlPreview: string;
  previewLines: PreviewLine[];
  previewFailed: boolean;
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  activeNodeId: string;
  previewPending: boolean;
  copyToken: number;
};

export function PreviewColumn({
  xmlPreview,
  previewLines,
  previewFailed,
  page,
  pageCount,
  onPageChange,
  activeNodeId,
  previewPending,
  copyToken,
}: PreviewColumnProps) {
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
        <div className="preview-scroll" key={page}>
          {xmlPreview ? (
            previewLines.map((line) => {
              const isActive = line.kind !== "separator" && line.nodeId === activeNodeId;
              const split = splitPreviewLineLead(line.text);
              return (
                <div
                  key={`${line.nodeId}-${line.kind}`}
                  className={cx("preview-line", isActive && "is-active")}
                >
                  <span className="preview-indicator" aria-hidden="true">
                    {isActive && line.primary ? ">" : ""}
                  </span>
                  <span>
                    {split ? (
                      <>
                        <span className="preview-lead">{split.lead}</span>
                        {split.rest}
                      </>
                    ) : (
                      line.text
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
        {copyToken > 0 && <div key={copyToken} className="bloom-overlay" aria-hidden="true" />}
      </div>
    </section>
  );
}
