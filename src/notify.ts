// OS notifications for Tabs you're not looking at (ticket 04), and for Reminders as they come due.
// The shell shows them natively; clicking one emits `show-session` with the session to open, or
// `show-dashboard` for a reminder.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SessionId } from "./core";

export function notify(sessionId: SessionId, title: string, body: string) {
  return invoke<void>("notify_session", { sessionId, title, body });
}

export function notifyReminder(title: string, body: string) {
  return invoke<void>("notify_reminder", { title, body });
}

/** Called when a reminder's notification was clicked. */
export function onReminderNotificationClicked(handler: () => void): Promise<UnlistenFn> {
  return listen("show-dashboard", () => handler());
}

/** Called with the session whose notification was clicked. */
export function onNotificationClicked(handler: (sessionId: SessionId) => void): Promise<UnlistenFn> {
  return listen<SessionId>("show-session", (e) => handler(e.payload));
}
