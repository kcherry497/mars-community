import type { ApiError, UploadResponse } from "@ia/shared";
import type { AuthorizedTarget } from "./api";
import { ApiHttpError } from "./errors";

/** Multipart field the gateway reads (docs/API.md: one file, field "file"). */
export const UPLOAD_FIELD = "file";

export interface UploadPlan {
  url: string;
  headers: Record<string, string>;
  fieldName: typeof UPLOAD_FIELD;
  fileName: string;
  mimeType: string;
}

/** Everything a transport needs to send one file; the token is only in `headers`. */
export function planUpload(target: AuthorizedTarget, file: { name: string; mime: string }): UploadPlan {
  return { url: target.url, headers: { ...target.headers }, fieldName: UPLOAD_FIELD, fileName: file.name, mimeType: file.mime };
}

/** Interprets a transport's raw result (status + body text) as UploadResponse or an ApiHttpError. */
export function parseUploadResult(status: number, body: string): UploadResponse {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // non-JSON body
  }
  if (status >= 200 && status < 300) {
    const att = (parsed as Partial<UploadResponse> | null)?.attachment;
    if (att && typeof att.id === "string") return { attachment: att };
    throw new ApiHttpError(status, "bad_response", "The server's upload answer was not understood.");
  }
  const err = (parsed as Partial<ApiError> | null)?.error;
  throw new ApiHttpError(status, err?.code ?? `http_${status}`, err?.message ?? `Upload failed (HTTP ${status})`);
}

/** Builds the multipart body with web-standard FormData + Blob (Bun, tests; expo/fetch accepts the same). */
export function buildUploadForm(bytes: Uint8Array, file: { name: string; mime: string }): FormData {
  const form = new FormData();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  form.append(UPLOAD_FIELD, new Blob([copy.buffer], { type: file.mime }), file.name);
  return form;
}
