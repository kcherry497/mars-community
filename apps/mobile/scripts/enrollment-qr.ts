// Pipe a single code from deploy/enroll.ts to stdin. Output is a private PNG.
import { spawnSync } from "node:child_process";
import { serverOrigin } from "../src/lib/account-server";
import { readEnrollmentQr } from "../src/lib/enrollment-qr";

if (process.stdout.isTTY) throw Error("Redirect the private QR image to a file or viewer.");
const [server, username] = process.argv.slice(2);
const origin = serverOrigin(server ?? "");
const payload = JSON.stringify({type:"mars-enrollment-v1", origin, username, code:(await Bun.stdin.text()).trim()});
readEnrollmentQr(payload, origin);
const result = spawnSync("qrencode", ["-t","PNG","-s","9","-m","4","-o","-"], {input:payload});
if (result.status !== 0) throw Error("Could not generate the image. Install qrencode on the issuing machine.");
process.stdout.write(result.stdout);
