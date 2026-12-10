export function playbackPlaylistId(uri: unknown): string | null {
  return typeof uri === "string"
    ? /^spotify:(?:user:[^:]+:)?playlist:([A-Za-z0-9]{22})$/.exec(uri)?.[1] ?? null
    : null;
}

export function playbackLabel(playing: boolean, paused: boolean, playlistName?: string | null): string {
  const name = playlistName?.trim();
  if (playing) return name ? `Now playing: ${name}` : "Playback active · Playlist unavailable";
  if (paused) return name ? `Paused: ${name}` : "Paused · Playlist unavailable";
  return "No playlist playing";
}
