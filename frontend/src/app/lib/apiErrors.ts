export async function parseApiError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      const data = JSON.parse(text) as {
        detail?: string | { msg?: string; loc?: unknown[] }[];
        error?: string | { message?: string };
      };
      if (typeof data.detail === "string" && data.detail) return data.detail;
      if (Array.isArray(data.detail)) {
        const joined = data.detail.map((d) => d.msg || JSON.stringify(d)).join("; ");
        if (joined) return joined;
      }
      if (data.error) {
        if (typeof data.error === "object") {
          return data.error.message || JSON.stringify(data.error);
        }
        return data.error;
      }
    } catch {
      return text.slice(0, 400);
    }
    return text.slice(0, 400);
  }
  return res.statusText || `HTTP ${res.status}`;
}
