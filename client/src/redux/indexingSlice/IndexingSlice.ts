import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type {
  IndexingLifecycleEvent,
  ProjectIndexingSnapshot,
} from "../../axios/indexing/indexingApi";
import type { RootState } from "../Store";

export type IndexingConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

export interface IndexingNotification {
  id: string;
  kind: "info" | "success" | "error";
  message: string;
  projectId: string;
  timestamp: number;
}

export interface ProjectIndexingEntry {
  snapshot: ProjectIndexingSnapshot;
  lastEventSequence: number;
  lastRevision: number;
  connectionStatus: IndexingConnectionStatus;
  notifiedInitialStart: boolean;
  notifiedInitialReady: boolean;
  lastFailureKey: string | null;
}

export interface IndexingState {
  selectedProjectId: string | null;
  projectsById: Record<string, ProjectIndexingEntry>;
  detailsOpen: boolean;
  notification: IndexingNotification | null;
}

const initialState: IndexingState = {
  selectedProjectId: null,
  projectsById: {},
  detailsOpen: false,
  notification: null,
};

function makeNotification(
  kind: IndexingNotification["kind"],
  message: string,
  projectId: string
): IndexingNotification {
  return {
    id: `${projectId}:${Date.now()}:${message}`,
    kind,
    message,
    projectId,
    timestamp: Date.now(),
  };
}

function updateNotificationsFromSnapshot(
  entry: ProjectIndexingEntry,
  snap: ProjectIndexingSnapshot
): IndexingNotification | null {
  if (
    snap.overallStatus === "indexing" &&
    snap.isInitialIndexing &&
    !entry.notifiedInitialStart
  ) {
    entry.notifiedInitialStart = true;
    return makeNotification("info", "Project indexing started", snap.projectId);
  }

  if (
    snap.overallStatus === "ready" &&
    snap.errors.length === 0 &&
    entry.notifiedInitialStart &&
    !entry.notifiedInitialReady
  ) {
    entry.notifiedInitialReady = true;
    return makeNotification("success", "Project indexed successfully", snap.projectId);
  }

  if (snap.overallStatus === "failed" && snap.errors.length > 0) {
    const key = `${snap.revision}:${snap.errors[0]?.stageId}:${snap.errors[0]?.message}`;
    if (entry.lastFailureKey !== key) {
      entry.lastFailureKey = key;
      return makeNotification("error", snap.errors[0]!.message, snap.projectId);
    }
  }

  return null;
}

const indexingSlice = createSlice({
  name: "indexing",
  initialState,
  reducers: {
    setSelectedIndexingProject(state, action: PayloadAction<string | null>) {
      state.selectedProjectId = action.payload;
    },

    setIndexingConnectionStatus(
      state,
      action: PayloadAction<{ projectId: string; status: IndexingConnectionStatus }>
    ) {
      const entry = state.projectsById[action.payload.projectId];
      if (entry) {
        entry.connectionStatus = action.payload.status;
      }
    },

    setIndexingSnapshot(state, action: PayloadAction<ProjectIndexingSnapshot>) {
      const snap = action.payload;
      const existing = state.projectsById[snap.projectId];

      const entry: ProjectIndexingEntry = existing
        ? {
            ...existing,
            snapshot: snap,
            lastEventSequence: snap.eventSequence,
            lastRevision: snap.revision,
          }
        : {
            snapshot: snap,
            lastEventSequence: snap.eventSequence,
            lastRevision: snap.revision,
            connectionStatus: "connected",
            notifiedInitialStart: false,
            notifiedInitialReady: snap.overallStatus === "ready" && !snap.isInitialIndexing,
            lastFailureKey: null,
          };

      state.projectsById[snap.projectId] = entry;
      const notice = updateNotificationsFromSnapshot(entry, snap);
      if (notice && (!state.selectedProjectId || state.selectedProjectId === snap.projectId)) {
        state.notification = notice;
      }
    },

    applyIndexingEvent(state, action: PayloadAction<IndexingLifecycleEvent>) {
      const event = action.payload;
      if (event.type === "indexing_snapshot" && event.snapshot) {
        const snap = event.snapshot;
        const existing = state.projectsById[snap.projectId];
        const entry: ProjectIndexingEntry = existing
          ? {
              ...existing,
              snapshot: snap,
              lastEventSequence: snap.eventSequence,
              lastRevision: snap.revision,
            }
          : {
              snapshot: snap,
              lastEventSequence: snap.eventSequence,
              lastRevision: snap.revision,
              connectionStatus: "connected",
              notifiedInitialStart: false,
              notifiedInitialReady: snap.overallStatus === "ready" && !snap.isInitialIndexing,
              lastFailureKey: null,
            };
        state.projectsById[snap.projectId] = entry;
        const notice = updateNotificationsFromSnapshot(entry, snap);
        if (notice && (!state.selectedProjectId || state.selectedProjectId === snap.projectId)) {
          state.notification = notice;
        }
        return;
      }

      const entry = state.projectsById[event.projectId];
      if (!entry) return;

      // Ignore duplicate or out-of-order incremental events strictly by sequence & revision.
      if (event.revision < entry.lastRevision) {
        return;
      }
      if (event.revision === entry.lastRevision && event.eventSequence <= entry.lastEventSequence) {
        return;
      }

      entry.lastEventSequence = event.eventSequence;
      entry.lastRevision = event.revision;

      const snap = entry.snapshot;
      snap.overallStatus = event.overallStatus;
      snap.isInitialIndexing = event.isInitialIndexing;
      snap.completedStages = event.completedStages;
      snap.totalStages = event.totalStages;
      snap.currentStageId = event.currentStageId;
      snap.revision = event.revision;
      snap.eventSequence = event.eventSequence;
      snap.updatedAt = event.timestamp;
      if (event.overallStatus === "ready") {
        snap.readyAt = event.timestamp;
      }

      if (event.stage) {
        const idx = snap.stages.findIndex((s) => s.stageId === event.stage!.stageId);
        if (idx >= 0) {
          snap.stages[idx] = event.stage;
        } else {
          snap.stages.push(event.stage);
          snap.stages.sort((a, b) => a.order - b.order);
        }
      }

      if (event.type === "indexing_stopped") {
        snap.overallStatus = "stopped";
        entry.connectionStatus = "disconnected";
      }

      if (event.type === "indexing_ready" && snap.overallStatus === "ready") {
        snap.errors = [];
        if (entry.notifiedInitialStart && !entry.notifiedInitialReady) {
          entry.notifiedInitialReady = true;
          if (!state.selectedProjectId || state.selectedProjectId === snap.projectId) {
            state.notification = makeNotification(
              "success",
              "Project indexed successfully",
              snap.projectId
            );
          }
        }
      } else if (event.type === "indexing_started" && snap.isInitialIndexing && !entry.notifiedInitialStart) {
        entry.notifiedInitialStart = true;
        if (!state.selectedProjectId || state.selectedProjectId === snap.projectId) {
          state.notification = makeNotification("info", "Project indexing started", snap.projectId);
        }
      } else if (event.type === "indexing_failed" && event.stage?.errorSummary) {
        const msg = `${event.stage.displayName} failed: ${event.stage.errorSummary}`;
        snap.errors = [
          ...snap.errors.filter((e) => e.stageId !== event.stage!.stageId),
          { stageId: event.stage.stageId, message: msg, retryable: true },
        ];
        if (!state.selectedProjectId || state.selectedProjectId === snap.projectId) {
          state.notification = makeNotification("error", msg, snap.projectId);
        }
      }
    },

    setIndexingDetailsOpen(state, action: PayloadAction<boolean>) {
      state.detailsOpen = action.payload;
    },

    toggleIndexingDetailsOpen(state) {
      state.detailsOpen = !state.detailsOpen;
    },

    dismissIndexingNotification(state) {
      state.notification = null;
    },
  },
});

export const {
  setSelectedIndexingProject,
  setIndexingConnectionStatus,
  setIndexingSnapshot,
  applyIndexingEvent,
  setIndexingDetailsOpen,
  toggleIndexingDetailsOpen,
  dismissIndexingNotification,
} = indexingSlice.actions;

export const selectIndexingState = (state: RootState) => state.indexingReducer;
export const selectSelectedIndexingProjectId = (state: RootState) =>
  state.indexingReducer.selectedProjectId;
export const selectIndexingDetailsOpen = (state: RootState) => state.indexingReducer.detailsOpen;
export const selectIndexingNotification = (state: RootState) => state.indexingReducer.notification;

export const selectActiveIndexingEntry = createSelector(
  [selectIndexingState],
  (indexing) => {
    if (!indexing.selectedProjectId) return null;
    return indexing.projectsById[indexing.selectedProjectId] ?? null;
  }
);

export const selectActiveIndexingSnapshot = createSelector(
  [selectActiveIndexingEntry],
  (entry) => entry?.snapshot ?? null
);

export const selectActiveIndexingConnectionStatus = createSelector(
  [selectActiveIndexingEntry],
  (entry) => entry?.connectionStatus ?? "idle"
);

export default indexingSlice.reducer;
