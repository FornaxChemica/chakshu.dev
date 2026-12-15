const LB_BASE = "https://api.listenbrainz.org/1";
const LB_USER = "chakshujain";
const LB_UA = "chakshu.dev/1.0 (https://chakshu.dev)";
const DEFAULT_TIMEOUT_MS = 9000;

export type MusicTrack = {
  name: string;
  artist: string;
  isLive: boolean;
  imageUrl: string | null;
  spotifyUrl: string;
};

export type MusicArtist = {
  name: string;
  playcount: number;
};

export type MusicPayload = {
  nowPlaying: MusicTrack | null;
  recent: MusicTrack[];
  topArtists: MusicArtist[];
  listenCount: number | null;
  source: "listenbrainz";
  statsReady: boolean;
};

type LbAdditionalInfo = {
  spotify_id?: string;
  origin_url?: string;
  [key: string]: unknown;
};

type LbMbidMapping = {
  caa_release_mbid?: string;
  /** MusicBrainz release MBID — usable with Cover Art Archive even when caa_* is absent. */
  release_mbid?: string;
  caa_id?: number;
  recording_mbid?: string;
  [key: string]: unknown;
};

type LbTrackMetadata = {
  track_name?: string;
  artist_name?: string;
  release_name?: string;
  additional_info?: LbAdditionalInfo;
  mbid_mapping?: LbMbidMapping;
};

type LbListen = {
  listened_at?: number;
  playing_now?: boolean;
  track_metadata?: LbTrackMetadata;
};

type LbListensPayload = {
  payload?: {
    count?: number;
    listens?: LbListen[];
    playing_now?: boolean;
  };
};

type LbArtistStat = {
  artist_name?: string;
  listen_count?: number;
};

type LbStatsPayload = {
  payload?: {
    artists?: LbArtistStat[];
  };
};

type LbListenCountPayload = {
  payload?: {
    count?: number;
  };
};

type LbFetchResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; data: null };

function spotifySearch(term: string) {
  return `https://open.spotify.com/search/${encodeURIComponent(term)}`;
}

function normalizeSpotifyUrl(
  spotifyId: unknown,
  originUrl: unknown,
  name: string,
  artist: string,
): string {
  if (typeof spotifyId === "string" && spotifyId.trim()) {
    const id = spotifyId.trim();
    if (id.startsWith("http")) return id;
    return `https://open.spotify.com/track/${id}`;
  }

  if (typeof originUrl === "string" && originUrl.includes("spotify.com")) {
    return originUrl;
  }

  return spotifySearch(`${name} ${artist}`);
}

function coverArtUrl(mapping: LbMbidMapping | undefined): string | null {
  // Prefer caa_release_mbid (LB says CAA has art). Fall back to release_mbid —
  // verified on live chakshujain listens (e.g. "Where Is The Love?") that have
  // release_mbid without caa_*. CAA /front-250 404s harmlessly in <img> when empty.
  // When mbid_mapping is missing entirely, there is no reliable free image URL
  // (Spotify artwork needs auth) — leave null.
  const releaseMbid = mapping?.caa_release_mbid || mapping?.release_mbid;
  if (typeof releaseMbid !== "string" || !releaseMbid.trim()) return null;
  return `https://coverartarchive.org/release/${releaseMbid.trim()}/front-250`;
}

function normalizeListen(listen: LbListen, isLiveHint = false): MusicTrack {
  const meta = listen.track_metadata || {};
  const name = meta.track_name || "Unknown track";
  const artist = meta.artist_name || "Unknown artist";
  const info = meta.additional_info || {};
  const isLive = Boolean(listen.playing_now) || isLiveHint;

  return {
    name,
    artist,
    isLive,
    imageUrl: coverArtUrl(meta.mbid_mapping),
    spotifyUrl: normalizeSpotifyUrl(info.spotify_id, info.origin_url, name, artist),
  };
}

async function lbFetch<T>(
  path: string,
  params: Record<string, string> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<LbFetchResult<T>> {
  const url = new URL(`${LB_BASE}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": LB_UA,
      },
      // Avoid Next.js fetch cache stacking on top of route Cache-Control / Cache API.
      cache: "no-store",
    });

    if (res.status === 204) {
      return { ok: true, status: 204, data: null as T };
    }

    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }

    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    // Abort/timeout → 504; other network failures → 0. Never throw — callers use Promise.all.
    return { ok: false, status: name === "AbortError" ? 504 : 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

function deriveTopArtistsFromListens(listens: LbListen[], limit: number): MusicArtist[] {
  const counts = new Map<string, number>();
  for (const listen of listens) {
    const name = listen.track_metadata?.artist_name?.trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  return [...counts.entries()]
    .map(([name, playcount]) => ({ name, playcount }))
    .sort((a, b) => b.playcount - a.playcount || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export async function getMusicPayload(options: {
  recentLimit?: number;
  artistLimit?: number;
} = {}): Promise<MusicPayload> {
  const recentLimit = Math.min(Math.max(options.recentLimit ?? 25, 1), 50);
  const artistLimit = Math.min(Math.max(options.artistLimit ?? 7, 1), 25);

  // Four lightweight GETs; ListenBrainz allows ~30/10s — parallel keeps cold misses fast.
  const [playingNowRes, recentRes, statsRes, countRes] = await Promise.all([
    lbFetch<LbListensPayload>(`/user/${LB_USER}/playing-now`),
    lbFetch<LbListensPayload>(`/user/${LB_USER}/listens`, {
      count: String(Math.max(recentLimit, 50)),
    }),
    lbFetch<LbStatsPayload>(`/stats/user/${LB_USER}/artists`, {
      range: "this_week",
      count: String(artistLimit),
    }),
    lbFetch<LbListenCountPayload>(`/user/${LB_USER}/listen-count`),
  ]);

  if (!recentRes.ok && !playingNowRes.ok) {
    throw new Error(`listenbrainz_upstream_${recentRes.status || playingNowRes.status || 502}`);
  }

  const recentListens = recentRes.ok ? recentRes.data?.payload?.listens || [] : [];
  const playingNowListens = playingNowRes.ok ? playingNowRes.data?.payload?.listens || [] : [];

  const liveTrack = playingNowListens[0]
    ? normalizeListen(playingNowListens[0], true)
    : null;
  const lastTrack = recentListens[0] ? normalizeListen(recentListens[0], false) : null;
  const nowPlaying = liveTrack || (lastTrack ? { ...lastTrack, isLive: false } : null);

  const recent = recentListens.slice(0, recentLimit).map((listen) => normalizeListen(listen, false));

  let statsReady = false;
  let topArtists: MusicArtist[] = [];

  if (statsRes.ok && statsRes.status !== 204) {
    const artists = statsRes.data?.payload?.artists || [];
    if (artists.length) {
      statsReady = true;
      topArtists = artists.slice(0, artistLimit).map((artist) => ({
        name: artist.artist_name || "Unknown artist",
        playcount: Number(artist.listen_count || 0),
      }));
    }
  }

  if (!topArtists.length) {
    topArtists = deriveTopArtistsFromListens(recentListens, artistLimit);
  }

  const listenCount =
    countRes.ok && typeof countRes.data?.payload?.count === "number"
      ? countRes.data.payload.count
      : null;

  return {
    nowPlaying,
    recent,
    topArtists,
    listenCount,
    source: "listenbrainz",
    statsReady,
  };
}
