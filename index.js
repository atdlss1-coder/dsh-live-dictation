/**
 * Host half of the live dictation bundle.
 *
 * The feature lives entirely in the browser client: it records short phrases
 * and calls the existing `speech` Remote, so the host row only carries the
 * package into the profile and lets the client module load.
 */
export function apply() {}
