// Runs in a short-lived Bun process so large iPhone photos cannot block the gateway event loop.
import { decodeImage, encodeImage, fitLongSide, readImageFile } from "./images.ts";
const { mime, bytes } = await readImageFile(process.argv[2]!);
const image = await decodeImage(mime, bytes);
fitLongSide(image, 1600);
await Bun.write(Bun.stdout, await encodeImage(image, "jpeg", 88));
