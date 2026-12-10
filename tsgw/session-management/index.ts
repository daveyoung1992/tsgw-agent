/** Node-only public entry; no browser imports. */
export { createSessionManagementExtension, SESSION_MANAGEMENT_TOOL_NAMES } from "./extension";
export { projectSessions } from "./catalog";
export { withNotificationAdmission, type NotificationWrapper } from "./notification-admission";
export { archiveManagedSession, listManagedSessions, readManagedSession, renameManagedSession } from "./service";
