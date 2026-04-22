import React from 'react';

const STAGE_LABELS = {
  session: "Session",
  courses: "Courses",
  prepare: "Prepare",
  catalog: "Scan",
  download: "Download",
  retry: "Retry",
  pause: "Paused",
  zip: "Pack",
  save: "Ready",
  work: "Moodle"
};

function getCounterText(status) {
  if (Number.isFinite(status?.current) && Number.isFinite(status?.total) && status.total > 0) {
    return `${status.current}/${status.total}`;
  }

  if (Number.isFinite(status?.fileCount)) {
    return `${status.fileCount} file${status.fileCount === 1 ? "" : "s"}`;
  }

  return null;
}

function ActivityOverlay({ status }) {
  const percent = Number.isFinite(status?.percent) ? Math.round(status.percent) : null;
  const counterText = getCounterText(status);
  const stage = STAGE_LABELS[status?.stage] || STAGE_LABELS.work;
  const title = status?.title || "Working";
  const detail = status?.detail || "Please keep this tab open";
  const actions = status?.actions || {};
  const isPaused = Boolean(status?.paused);
  const canPause = typeof actions.onPause === "function";
  const canResume = typeof actions.onResume === "function";
  const canCancel = typeof actions.onCancel === "function";

  return (
    <div className="activity-overlay" role="status" aria-live="polite" aria-busy="true">
      <div className="activity-panel">
        <div className="activity-mark" aria-hidden="true">
          <span />
        </div>
        <div className="activity-copy">
          <div className="activity-kicker">{stage}</div>
          <div className="activity-title">{title}</div>
          <div className="activity-detail">{detail}</div>
        </div>
        {counterText && <div className="activity-count">{counterText}</div>}
        {(canPause || canResume || canCancel) && (
          <div className="activity-actions">
            {isPaused && canResume ? (
              <button type="button" onClick={actions.onResume}>Resume</button>
            ) : canPause ? (
              <button type="button" onClick={actions.onPause}>Pause</button>
            ) : null}
            {canCancel && <button type="button" onClick={actions.onCancel}>Cancel</button>}
          </div>
        )}
        {percent !== null && (
          <div
            className="activity-progress"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
        )}
      </div>
    </div>
  );
}

export function LoadingModal({ status }) {
  return <ActivityOverlay status={status} />;
}

export function LoginModal() {
  return (
    <ActivityOverlay
      status={{
        stage: "session",
        title: "Signing in",
        detail: "Opening a Moodle session",
        percent: null
      }}
    />
  );
}

export function DownloadPreviewModal({
  show,
  previewTree,
  filters,
  filterOptions,
  zipMode,
  onFilterToggle,
  onZipModeChange,
  onStart,
  onClose,
  selectedCourseCount,
  totalFileCount,
  filteredFileCount
}) {
  if (!show) {
    return null;
  }

  return (
    <div className="preview-overlay" role="dialog" aria-modal="true" aria-labelledby="download-preview-title">
      <div className="preview-panel">
        <div className="preview-header">
          <div>
            <div className="preview-kicker">Archive Preview</div>
            <h2 id="download-preview-title">Review before download</h2>
            <p>{selectedCourseCount} course{selectedCourseCount === 1 ? "" : "s"} selected, {filteredFileCount}/{totalFileCount} files included</p>
          </div>
          <button type="button" className="preview-close" onClick={onClose} aria-label="Close preview">x</button>
        </div>

        <div className="preview-options">
          <div className="preview-option-group">
            <div className="preview-label">ZIP mode</div>
            <div className="segmented-control" role="group" aria-label="ZIP mode">
              <button type="button" className={zipMode === "single" ? "active" : ""} onClick={() => onZipModeChange("single")}>One ZIP</button>
              <button type="button" className={zipMode === "separate" ? "active" : ""} onClick={() => onZipModeChange("separate")}>Separate ZIPs</button>
            </div>
          </div>

          <div className="preview-option-group">
            <div className="preview-label">File filters</div>
            <div className="filter-pills">
              {filterOptions.map(option => (
                <button
                  key={option.key}
                  type="button"
                  className={filters[option.key] ? "active" : ""}
                  onClick={() => onFilterToggle(option.key)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="preview-tree">
          {previewTree.map(course => (
            <details key={course.course} open={previewTree.length <= 3}>
              <summary>
                <span>{course.course}</span>
                <strong>{course.fileCount} file{course.fileCount === 1 ? "" : "s"}</strong>
              </summary>
              {course.sections.map(section => (
                <div className="preview-section" key={`${course.course}-${section.name}`}>
                  <div className="preview-section-title">
                    <span>{section.name}</span>
                    <small>{section.files.length}</small>
                  </div>
                  {section.files.slice(0, 8).map(file => (
                    <div className="preview-file" key={`${course.course}-${section.name}-${file.filepath}-${file.filename}`}>
                      <span>{file.filename}</span>
                      <small>{file.sourceType === "assignment" ? "Assignment" : "File"}</small>
                    </div>
                  ))}
                  {section.files.length > 8 && (
                    <div className="preview-more">+{section.files.length - 8} more</div>
                  )}
                </div>
              ))}
            </details>
          ))}
          {filteredFileCount === 0 && (
            <div className="preview-empty">No files match the selected filters.</div>
          )}
        </div>

        <div className="preview-footer">
          <button type="button" className="preview-secondary" onClick={onClose}>Back</button>
          <button type="button" className="preview-primary" disabled={filteredFileCount === 0} onClick={onStart}>
            Download {zipMode === "single" ? "one ZIP" : "separate ZIPs"}
          </button>
        </div>
      </div>
    </div>
  );
}
