/**
 * The rotated stderr log as one verifiable chain.
 *
 * Rotation moves the live file's bytes into `<log>.1` and then appends a
 * `stderr_log_rotated` record to the live file naming that segment's byte count
 * and sha256. Each segment therefore carries the record of the segment before
 * it, so the live file can be followed back through `.1`, `.2`, … with each
 * link checked.
 */
export const STDERR_LOG_ROTATED = "stderr_log_rotated";

export function stderrLogRotationRecord(segment: { bytes: number; sha256: string }, time = new Date()): string {
  return `${JSON.stringify({
    level: "info",
    message: STDERR_LOG_ROTATED,
    event: STDERR_LOG_ROTATED,
    time: time.toISOString(),
    segment_bytes: segment.bytes,
    segment_sha256: segment.sha256,
  })}\n`;
}
