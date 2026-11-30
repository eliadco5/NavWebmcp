"use client";
// React UI of the bug reporter. Mount <BugReporter /> once, inside your
// signed-in layout, and call installCapture() as early as you can.
export { BugReporter, type BugReporterProps, type BugReporterContext } from "./BugReporter.js";
export { BugReportDialog, type BugReportDialogProps } from "./BugReportDialog.js";
export { InspectorOverlay } from "./InspectorOverlay.js";
export { RecordingPill } from "./RecordingPill.js";
export { ScenarioSteps } from "./ScenarioSteps.js";
