// Published protocol opt-in. Absent means off; never enabled by a participant URL.
export function validAtlasPilot(value) {
  return value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 2 && value.version === 'atlas_pilot.v1'
    && ['compute', 'record'].includes(value.mode));
}
export function atlasPilotMode(definition) {
  const value = definition?.settings?.atlasPilot;
  return value && validAtlasPilot(value) ? value.mode : 'off';
}
