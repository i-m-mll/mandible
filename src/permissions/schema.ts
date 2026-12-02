export const GLOBAL_CAPABILITIES = [
  "approve_auth", "spawn_console", "change_settings", "backup", "open_path", "ask.create",
] as const;
export type GlobalCapability = typeof GLOBAL_CAPABILITIES[number];
