export interface FlowUsSyncSettings {
  token: string;
  destFolder: string;
  perRecordNotes: boolean;
  /** When false, sync writes Markdown only and leaves files already in the vault alone. */
  downloadAttachments: boolean;
  intervalMinutes: number;
  extraRootIds: string;
}

export const DEFAULT_SETTINGS: FlowUsSyncSettings = {
  token: "",
  destFolder: "FlowUs",
  perRecordNotes: true,
  downloadAttachments: true,
  intervalMinutes: 0,
  extraRootIds: "",
};

export const INTERVAL_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: "关闭" },
  { value: 15, label: "每 15 分钟" },
  { value: 30, label: "每 30 分钟" },
  { value: 60, label: "每 60 分钟" },
  { value: 180, label: "每 3 小时" },
  { value: 360, label: "每 6 小时" },
];

export function normalizeSettings(raw: unknown): FlowUsSyncSettings {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const nested =
    source.settings && typeof source.settings === "object" ? (source.settings as Record<string, unknown>) : source;
  const minutes = Number(nested.intervalMinutes);
  const allowed = new Set(INTERVAL_OPTIONS.map((option) => option.value));
  return {
    token: typeof nested.token === "string" ? nested.token : "",
    destFolder:
      typeof nested.destFolder === "string" && nested.destFolder.trim() ? nested.destFolder : DEFAULT_SETTINGS.destFolder,
    perRecordNotes: nested.perRecordNotes !== false,
    downloadAttachments: nested.downloadAttachments !== false,
    intervalMinutes: allowed.has(minutes) ? minutes : 0,
    extraRootIds: typeof nested.extraRootIds === "string" ? nested.extraRootIds : "",
  };
}
