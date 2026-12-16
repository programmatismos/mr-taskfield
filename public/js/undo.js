import { api, taskOf } from './store.js';
import { toast, toastAction } from './ui.js';

/** After a task delete: offer a short Undo that restores the exact record. */
export function offerTaskUndo(id, dependsOn, onRestored) {
  toastAction('Task deleted', 'Undo', async () => {
    await api.restoreTask(id, dependsOn);
    if (onRestored) onRestored();
  });
}

/** After a field delete: offer Undo that restores the field, its tasks and dependencies. */
export function offerFieldUndo(id, depsByTask, onRestored) {
  toastAction('Field deleted', 'Undo', async () => {
    await api.restoreField(id);
    for (const t of depsByTask) await api.restoreTask(t.id, t.deps);
    if (onRestored) onRestored();
  });
}

/** After a priority mix change in Edit field: offer Undo that puts the old share back. */
export function offerFieldMixUndo(fieldId, before, onRestored) {
  toastAction('Priority mix changed', 'Undo', async () => {
    try {
      await api.updateField(fieldId, { priorityUrgency: before ?? null });
      if (onRestored) onRestored();
    } catch (err) {
      toast(`Could not undo — ${err.message}`);
    }
  });
}

/**
 * What Undo needs after a completion or a move: the values each row had before.
 * The rows the action adds are named by the server, so Undo removes exactly those
 * and never a row that came from somewhere else.
 */
export function captureTasks(ids) {
  return {
    tasks: [...ids].map(taskOf).filter(Boolean).map((t) => ({
      id: t.id,
      fieldId: t.fieldId,
      completedAt: t.completedAt || null,
      skippedAt: t.skippedAt || null,
      resumeDueAt: t.resumeDueAt || null,
    })),
  };
}

/** Puts those values back, then removes the rows the action created. */
export function offerStateUndo(message, snapshot, created, onRestored) {
  toastAction(message, 'Undo', async () => {
    try {
      for (const id of created || []) {
        try { await api.deleteTask(id); } catch { /* already gone */ }
      }
      for (const before of snapshot?.tasks || []) {
        const now = taskOf(before.id);
        if (!now) continue; // deleted on purpose since: leave it alone
        if (now.fieldId !== before.fieldId) {
          await api.moveTask(before.id, { fieldId: before.fieldId });
        }
        if (now.completedAt !== before.completedAt || now.skippedAt !== before.skippedAt
          || now.resumeDueAt !== before.resumeDueAt) {
          await api.restoreTaskState(before.id, {
            completedAt: before.completedAt,
            skippedAt: before.skippedAt,
            resumeDueAt: before.resumeDueAt,
          });
        }
      }
      if (onRestored) onRestored();
    } catch (err) {
      toast(`Could not undo — ${err.message}`);
    }
  });
}

/** After a bulk delete: offer Undo that restores every row it removed. */
export function offerBulkDeleteUndo(snapshot, onRestored) {
  toastAction('Tasks deleted', 'Undo', async () => {
    try {
      // A restored row goes back with the links it had, in the order it was found.
      for (const t of snapshot) {
        try { await api.restoreTask(t.id, t.deps); } catch { /* pass the next one */ }
      }
      if (onRestored) onRestored();
    } catch (err) {
      toast(`Could not undo — ${err.message}`);
    }
  });
}
