/**
 * Command lines for cua-driver and readers for its answers, shared by the
 * host, the local probe and the guest receiver.
 *
 * `cua-driver call` prints the tool's structured JSON by default in every
 * release the relay supports: 0.12.6 also accepts a redundant `--json`, while
 * 0.73 rejects it as an unknown option. Calls therefore never pass `--json`.
 * `cua-driver permissions status` prints text by default and JSON with
 * `--json` in both releases.
 */

/** `cua-driver call <tool> <json-args>`, which prints the tool's JSON answer. */
export function cuaCall(driver: string, tool: string, args: Record<string, unknown> = {}): string[] {
  return [driver, 'call', tool, JSON.stringify(args)];
}

/** `cua-driver permissions status --json`, which reports the daemon's grants as JSON. */
export function cuaPermissionStatus(driver: string): string[] {
  return [driver, 'permissions', 'status', '--json'];
}

/**
 * `get_desktop_state` writing its PNG to `outFile`. With `fullSize`, it also
 * passes `max_image_dimension: 0`, which cua-driver 0.73 needs to return the
 * native-resolution capture instead of one capped at its configured default.
 * Releases that predate the field reject it (see {@link rejectsField}).
 */
export function cuaDesktopCapture(driver: string, outFile: string, fullSize: boolean): string[] {
  return cuaCall(driver, 'get_desktop_state', fullSize ? { screenshot_out_file: outFile, max_image_dimension: 0 } : { screenshot_out_file: outFile });
}

/**
 * Whether a `cua-driver call` answer is its `invalid_arguments` refusal of
 * `field`. cua-driver 0.12.6 answers an unknown field this way with exit
 * status 0, so the exit status alone cannot tell.
 */
export function rejectsField(stdout: string | undefined, field: string): boolean {
  try {
    const answer = JSON.parse(stdout ?? '') as { code?: unknown; detail?: unknown };
    return answer.code === 'invalid_arguments' && typeof answer.detail === 'string' && answer.detail.includes(field);
  } catch {
    return false;
  }
}
