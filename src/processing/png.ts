import { PNG } from "pngjs";
import { errorMessage, InvalidResponseError } from "../errors.ts";

const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const COLOUR_TYPE_RGBA = 6;

/** Decodes a rendered crop and returns the fraction of pixels that have data, from 0 to 1. */
export function measureCoverage(bytes: Buffer, sizePx: number): number {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new InvalidResponseError("The response is not a PNG image");
  }
  // Check the header first, so that an unexpected size is never decoded.
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== sizePx || height !== sizePx) {
    throw new InvalidResponseError(
      `The image has ${width}x${height} pixels, not ${sizePx}x${sizePx}`,
    );
  }
  if (bytes.readUInt8(25) !== COLOUR_TYPE_RGBA) {
    throw new InvalidResponseError("The image has no transparency channel");
  }
  let data: Buffer;
  try {
    data = PNG.sync.read(bytes).data;
  } catch (error) {
    throw new InvalidResponseError(
      `The image is damaged: ${errorMessage(error)}`,
    );
  }
  let valid = 0;
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] !== 0) valid += 1;
  }
  return valid / (width * height);
}
