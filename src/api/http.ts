export interface HttpClient {
  request(input: {
    method: "GET" | "POST";
    url: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

export const API_ORIGIN = "https://api.flowus.cn";

export function buildApiUrl(path: string, query?: Record<string, string | number | undefined | null>): string {
  const url = new URL(path, API_ORIGIN);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}
