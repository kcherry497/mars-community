/** An error whose message is safe and useful to show to the model. */
export class ToolError extends Error {
  override name = "ToolError";
}

export interface TextResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export function ok(text: string): TextResult {
  return { content: [{ type: "text", text }] };
}

/** Run a tool body, turning any failure into an isError result without stack traces. */
export async function guard(tool: string, body: () => Promise<string>): Promise<TextResult> {
  try {
    return ok(await body());
  } catch (err) {
    const message = err instanceof ToolError ? err.message : `${tool} failed: ${errorMessage(err)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.split("\n")[0] ?? "unknown error";
  return String(err).slice(0, 200);
}
