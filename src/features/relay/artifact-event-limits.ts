import { byteSize } from "./budget.ts";

export const ARTIFACT_RELAY_CONTENT_BYTES = 256 * 1024;
export const ARTIFACT_MAX_FRAME_BYTES = 512 * 1024;
export const ARTIFACT_SAVE_LIMIT_ERROR =
  "This revision exceeds the community’s save limit.";

export function artifactFrameLimit(info: unknown) {
  const relay = info as { limitation?: { max_message_length?: unknown } };
  const advertised = relay?.limitation?.max_message_length;
  return typeof advertised === "number" &&
    Number.isSafeInteger(advertised) &&
    advertised > 0
    ? Math.min(advertised, ARTIFACT_MAX_FRAME_BYTES)
    : ARTIFACT_MAX_FRAME_BYTES;
}

export const artifactFrameFits = (
  event: unknown,
  limit = ARTIFACT_MAX_FRAME_BYTES,
) => byteSize(["EVENT", event]) <= limit;
