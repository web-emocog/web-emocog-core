// Use the runtime's module instance, not a second instance with a guessed cache tag.
export function loadedParticipantModuleUrl(relativePath: string): string {
  const expected = new URL(relativePath, window.location.href);
  const urls = new Set(performance.getEntriesByType('resource').map(entry => entry.name).filter(name => {
    const url = new URL(name);
    return url.origin === expected.origin && url.pathname === expected.pathname;
  }));
  if (urls.size !== 1) throw new Error(`Expected one runtime module for ${expected.pathname}, found ${urls.size}`);
  return [...urls][0];
}
