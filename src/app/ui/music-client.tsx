"use client";

import { useEffect } from "react";
import type { MusicArtist, MusicPayload, MusicTrack } from "../../../lib/listenbrainz";

function statusMessage(kind: "timeout" | "rate" | "empty" | "offline") {
  if (kind === "timeout") return "ListenBrainz took too long. Music feed will retry in 30s.";
  if (kind === "rate") return "ListenBrainz rate limit tapped. Giving it a minute.";
  if (kind === "empty") return "No listens returned right now. Probably API nap time.";
  return "Music service unreachable. Retrying quietly in the background.";
}

function classifyMusicError(err: unknown): "timeout" | "rate" | "offline" {
  if ((err as { name?: string } | null)?.name === "AbortError") return "timeout";
  if ((err as { status?: number } | null)?.status === 429) return "rate";
  return "offline";
}

async function fetchMusicPayload(timeoutMs = 9000): Promise<MusicPayload> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch("/api/music?recentLimit=1&artistLimit=3", {
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`http_${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as MusicPayload;
  } finally {
    window.clearTimeout(timer);
  }
}

export default function MusicClient() {
  useEffect(() => {
    let cancelled = false;
    let nowPlayingTimer: number | null = null;

    const applyHeroArtist = (artists: MusicArtist[]) => {
      const artistEl = document.getElementById("stat-artist") as HTMLAnchorElement | null;
      if (!artistEl) return;

      const topArtist = artists[0]?.name;
      if (!topArtist) {
        artistEl.textContent = "api nap";
        artistEl.removeAttribute("href");
        return;
      }

      artistEl.textContent = topArtist;
      artistEl.href = `https://open.spotify.com/search/${encodeURIComponent(topArtist)}`;
    };

    const applyTeaserPills = (artists: MusicArtist[]) => {
      const container = document.getElementById("teaser-artists");
      const note = document.getElementById("teaser-note");
      if (!container) return;

      if (!artists.length) {
        if (note) note.textContent = statusMessage("empty");
        return;
      }

      container.innerHTML = "";
      artists.slice(0, 3).forEach((artist) => {
        const pill = document.createElement("div");
        pill.className = "music-artist-pill";
        pill.textContent = artist?.name || "-";
        container.appendChild(pill);
      });
      if (note) note.textContent = "updated from this week's listens.";
    };

    const applyNowPlaying = (track: MusicTrack | null) => {
      const bar = document.getElementById("now-playing-bar") as HTMLElement | null;
      const eq = document.getElementById("np-eq") as HTMLElement | null;
      if (!bar || !eq) return;

      const trackEl = document.getElementById("np-track") as HTMLElement | null;
      const artistEl = document.getElementById("np-artist") as HTMLElement | null;
      const labelEl = document.getElementById("np-label") as HTMLElement | null;
      const linkEl = document.getElementById("np-spotify-link") as HTMLAnchorElement | null;
      const artEl = document.getElementById("np-art") as HTMLElement | null;
      const noteEl = document.getElementById("np-note") as HTMLElement | null;

      if (!trackEl || !artistEl || !labelEl || !linkEl || !artEl) return;

      if (!track) {
        labelEl.textContent = "signal retry";
        eq.style.display = "flex";
        if (noteEl) noteEl.textContent = statusMessage("empty");
        bar.style.display = "flex";
        return;
      }

      trackEl.textContent = track.name;
      artistEl.textContent = track.artist;
      labelEl.textContent = track.isLive ? "now playing" : "last played";
      linkEl.href = track.spotifyUrl;

      artEl.replaceChildren();
      if (track.imageUrl) {
        const img = document.createElement("img");
        img.src = track.imageUrl;
        img.alt = `Album art for ${track.name}`;
        artEl.appendChild(img);
      }

      eq.style.display = track.isLive ? "flex" : "none";
      if (noteEl) {
        noteEl.textContent = track.isLive
          ? "live signal locked."
          : "Nothing live right now. Showing last played.";
      }
      bar.style.display = "flex";
    };

    const ensureEqBars = () => {
      const eq = document.getElementById("np-eq") as HTMLElement | null;
      if (!eq || eq.childElementCount > 0) return;
      [0, 0.15, 0.3, 0.1].forEach((delay) => {
        const b = document.createElement("div");
        b.className = "np-eq-bar";
        b.style.animationDelay = `${delay}s`;
        eq.appendChild(b);
      });
    };

    const poll = async () => {
      if (cancelled) return;

      const labelEl = document.getElementById("np-label") as HTMLElement | null;
      const noteEl = document.getElementById("np-note") as HTMLElement | null;
      const eq = document.getElementById("np-eq") as HTMLElement | null;
      const bar = document.getElementById("now-playing-bar") as HTMLElement | null;

      ensureEqBars();
      if (labelEl) labelEl.textContent = "syncing";
      if (noteEl) noteEl.textContent = "waiting for listenbrainz signal...";
      if (eq) eq.style.display = "flex";

      try {
        const data = await fetchMusicPayload();
        if (cancelled) return;

        applyHeroArtist(data.topArtists || []);
        applyTeaserPills(data.topArtists || []);
        applyNowPlaying(data.nowPlaying);
      } catch (err) {
        if (cancelled) return;
        const kind = classifyMusicError(err);
        const artistEl = document.getElementById("stat-artist") as HTMLAnchorElement | null;
        if (artistEl) {
          artistEl.textContent = kind === "rate" ? "rate-limited" : "api nap";
          artistEl.removeAttribute("href");
        }
        const note = document.getElementById("teaser-note");
        if (note) note.textContent = statusMessage(kind);
        if (labelEl) labelEl.textContent = "signal retry";
        if (eq) eq.style.display = "flex";
        if (noteEl) noteEl.textContent = statusMessage(kind);
        if (bar) bar.style.display = "flex";
      }

      nowPlayingTimer = window.setTimeout(poll, 30000);
    };

    void poll();

    return () => {
      cancelled = true;
      if (nowPlayingTimer) {
        window.clearTimeout(nowPlayingTimer);
      }
    };
  }, []);

  return null;
}
