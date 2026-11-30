// Fake-decoder orchestration boundary, not a real image codec or sandbox.
import { readSync } from "node:fs";
import { fixedImageError } from "./inbound-image-store.mjs";
const fail = (code) => {
  throw fixedImageError(code);
};
export function inspectImageHeaders(headers, limits) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers))
    fail("UNSUPPORTED_IMAGE");
  let contentType,
    selected = 0;
  const names = Object.keys(headers);
  if (names.length > 64 || names.some((k) => Buffer.byteLength(k) > 256))
    fail("UNSUPPORTED_IMAGE");
  for (const key of names)
    if (["content-type", "content-length"].includes(key.toLowerCase())) {
      const value = headers[key];
      if (typeof value !== "string" || Buffer.byteLength(value) > 1024)
        fail("UNSUPPORTED_IMAGE");
      selected += Buffer.byteLength(value);
      if (selected > 4096) fail("UNSUPPORTED_IMAGE");
      if (key.toLowerCase() === "content-type") {
        if (contentType !== undefined) fail("UNSUPPORTED_IMAGE");
        contentType = value.toLowerCase().split(";")[0].trim();
      }
      if (
        key.toLowerCase() === "content-length" &&
        (!/^\d+$/.test(value) || Number(value) > limits.maxImageBytes)
      )
        fail("CAPACITY_EXCEEDED");
    }
  if (
    contentType &&
    !["application/octet-stream", "image/png", "image/jpeg"].includes(
      contentType,
    )
  )
    fail("UNSUPPORTED_IMAGE");
  return contentType;
}
export async function validateInboundImage({
  headers,
  inputFd,
  outputFd,
  byteCount,
  decoder,
  checkCurrent,
  runOperation,
  limits,
  signal,
  mode = "image",
}) {
  if (
    !decoder ||
    typeof decoder.normalize !== "function" ||
    typeof runOperation !== "function"
  )
    fail("CAPABILITY_UNAVAILABLE");
  const contentType = inspectImageHeaders(headers, limits);
  checkCurrent();
  const prefix = Buffer.alloc(Math.min(16, byteCount));
  readSync(inputFd, prefix, 0, prefix.length, 0);
  const format = prefix
    .subarray(0, 8)
    .equals(Buffer.from("89504e470d0a1a0a", "hex"))
    ? "png"
    : prefix[0] === 255 && prefix[1] === 216 && prefix[2] === 255
      ? "jpeg"
      : null;
  if (!format) fail("UNSUPPORTED_IMAGE");
  const mimeType = format === "png" ? "image/png" : "image/jpeg";
  if (
    contentType &&
    contentType !== "application/octet-stream" &&
    contentType !== mimeType
  )
    fail("UNSUPPORTED_IMAGE");
  const output = await runOperation(
    "decoder",
    () =>
      decoder.normalize({
        inputFd,
        outputFd,
        expectedFormat: format,
        mode,
        maxWidth: limits.maxDimension,
        maxHeight: limits.maxDimension,
        maxPixels: limits.maxPixels,
        maxOutputBytes:
          mode === "tool" ? limits.maxToolBytes : limits.maxImageBytes,
        toolMaxEdge: limits.maxToolEdge,
        toolMaxBytes: limits.maxToolBytes,
        deadlineMs: limits.decodeMs,
        signal,
      }),
    limits.decodeMs,
  );
  checkCurrent();
  if (
    !output ||
    output.inputFormat !== format ||
    output.format !== format ||
    output.mimeType !== mimeType ||
    output.frames !== 1 ||
    !Number.isSafeInteger(output.width) ||
    !Number.isSafeInteger(output.height) ||
    output.width < 1 ||
    output.height < 1 ||
    output.width > limits.maxDimension ||
    output.height > limits.maxDimension ||
    output.width * output.height > limits.maxPixels ||
    (mode === "tool" &&
      Math.max(output.width, output.height) > limits.maxToolEdge) ||
    !Number.isSafeInteger(output.bytes) ||
    output.bytes < 1 ||
    output.bytes >
      (mode === "tool" ? limits.maxToolBytes : limits.maxImageBytes) ||
    [
      "complete",
      "decoded",
      "metadataStripped",
      "orientationApplied",
      "noTrailingData",
      "encoderDerived",
    ].some((k) => output[k] !== true) ||
    output.transformVersion !== "fixture-v1"
  )
    fail("DECODE_FAILED");
  const actual = Buffer.alloc(8);
  readSync(outputFd, actual, 0, actual.length, 0);
  if (
    format === "png"
      ? !actual.equals(Buffer.from("89504e470d0a1a0a", "hex"))
      : !(actual[0] === 255 && actual[1] === 216 && actual[2] === 255)
  )
    fail("DECODE_FAILED");
  return {
    mimeType,
    width: output.width,
    height: output.height,
    bytes: output.bytes,
    transformVersion: output.transformVersion,
  };
}
