// Each isolated backend gets a fresh random suffix. Recognize earlier leaked probes in existing attachments too.
export const markerPrefix = 'rt06_' + 'isolated_probe_';
export function countMarker(value) {
  return value.toString().split(markerPrefix).length - 1;
}
