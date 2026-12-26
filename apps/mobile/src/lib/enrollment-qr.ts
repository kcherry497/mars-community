import { serverOrigin } from "./account-server";

export function readEnrollmentQr(raw: string, selectedServer: string) {
  const invalid = "Scan a MARS enrollment QR code.";
  if (raw.length > 1024) throw Error(invalid);
  let data;
  try { data = JSON.parse(raw); } catch { throw Error(invalid); }
  if (data?.type !== "mars-enrollment-v1" || typeof data.code !== "string" ||
      !/^[0-9a-f]{24}$/.test(data.code) || typeof data.username !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(data.username)) throw Error(invalid);
  if (data.origin !== serverOrigin(selectedServer)) throw Error("This code belongs to a different MARS server.");
  return {username: data.username as string, code: data.code as string};
}
