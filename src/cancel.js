// Stopping a job part way (the web page's Cancel button) without leaving a mess: whatever is
// running registers how to stop it, and its own clean-up (quit CS2, delete raw takes) still runs.
const stops = new Set();
let cancelled = false;

export const isCancelled = () => cancelled;

export function checkCancelled() {
  if (cancelled) throw new Error('cancelled');
}

/** Registers how to stop what's running now. Returns a function that takes it off again. */
export function onCancel(fn) {
  stops.add(fn);
  return () => stops.delete(fn);
}

/** Stops everything registered. False when nothing was: the process can just exit. */
export function cancel() {
  cancelled = true;
  for (const fn of [...stops]) fn();
  return stops.size > 0;
}
