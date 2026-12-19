import { apiFetch } from "./api";

// Manual saves, background saves and resets mutate overlapping settings.
// Preserve the order of user actions even if one request takes several seconds.
let pending = Promise.resolve();

export function writeSettings(path: string, init: RequestInit): Promise<Response> {
  const request = pending.then(() => apiFetch(path, init));
  pending = request.then(() => undefined, () => undefined);
  return request;
}
