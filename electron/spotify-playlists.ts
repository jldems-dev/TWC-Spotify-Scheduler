export type StoredPlaylist = {
  id: string;
  uri: string;
  name: string;
  description: string;
  tracks: number;
  image: string | null;
};

const imageHosts = ["scdn.co", "spotifycdn.com"];
export const spotifyImageSources = imageHosts.map(host => `https://${host} https://*.${host}`).join(" ");

function validImage(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      imageHosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function playlistId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return;
  return /^(?:spotify:(?:user:[^:]+:)?playlist:)?([A-Za-z0-9_-]{1,256})$/.exec(value)?.[1];
}

export function normalizePlaylists(values: unknown[], source: "save" | "spotify" | "disk"): StoredPlaylist[] {
  const playlists = new Map<string, StoredPlaylist>();
  for (const [index, value] of values.entries()) {
    const normalize = () => {
      const invalid = (field: string, expected: string): never => {
        throw new Error(`Invalid Spotify playlist data at entry ${index + 1} (${field}). Expected ${expected}.`);
      };
      const input = record(value) ?? invalid("playlist", "an object");
      const id = playlistId(input.id ?? input.uri) ?? invalid("id", "a Spotify playlist ID");
      if (source !== "disk" && input.uri != null && input.uri !== "" && playlistId(input.uri) !== id)
        invalid("uri", "a Spotify playlist URI matching the ID");
      const name = input.name;
      if (typeof name !== "string" || name.length > 500) return invalid("name", "text up to 500 characters");
      const description = input.description ?? "";
      const descriptionValid = typeof description === "string" && description.length <= 10000;
      if (!descriptionValid && source !== "disk") invalid("description", "text up to 10000 characters");
      const legacyTracks = record(input.tracks);
      const tracks = record(input.items)?.total ?? (legacyTracks ? legacyTracks.total : input.tracks) ?? 0;
      const tracksValid = typeof tracks === "number" && Number.isSafeInteger(tracks) && tracks >= 0;
      if (!tracksValid && source !== "disk") invalid("tracks", "a nonnegative whole number");
      const images = Array.isArray(input.images) ? input.images.map(image => record(image)?.url) : [];
      if (input.images != null && !Array.isArray(input.images) && source === "save")
        invalid("images", "an array of cover images");
      if (input.image != null && input.image !== "" && !validImage(input.image) && source === "save")
        invalid("image", "an HTTPS Spotify CDN URL without credentials");
      const image = [input.image, ...images].find(validImage) ?? null;
      return {
        id, uri: `spotify:playlist:${id}`, name,
        description: descriptionValid ? description : "",
        tracks: tracksValid ? tracks : 0,
        image,
      };
    };
    try {
      const playlist = normalize();
      if (!playlists.has(playlist.id)) playlists.set(playlist.id, playlist);
    } catch (error) {
      if (source !== "disk") throw error;
    }
  }
  return [...playlists.values()];
}
