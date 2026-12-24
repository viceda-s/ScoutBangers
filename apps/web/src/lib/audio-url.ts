import { AUDIO_CACHE } from "./audio-cache-name"
import { wantsInstrumental } from "./instrumental"
import { instrumentalKey } from "./song-catalog"

const AUDIO_BASE_URL =
  (import.meta.env.VITE_AUDIO_BASE_URL as string | undefined) ??
  "https://audio.scoutbangers.com"

/**
 * Audio is served directly from a public R2 bucket on a custom domain.
 * Object key = Drive file ID, mirrored by the Drive→R2 sync Worker.
 * R2 supports Range natively, so HTML5 seeking works without a proxy.
 */
export function streamUrl(id: string): string {
  return `${AUDIO_BASE_URL}/${encodeURIComponent(id)}`
}

/** The version of a song without the voices (see song-catalog.ts). */
export function instrumentalUrl(id: string): string {
  return `${AUDIO_BASE_URL}/${instrumentalKey(encodeURIComponent(id))}`
}

/**
 * The network URL the player wants for a song: its instrumental while
 * instrumental mode is on (see instrumental.ts), the song otherwise.
 */
export function playbackUrl(id: string): string {
  return wantsInstrumental(id) ? instrumentalUrl(id) : streamUrl(id)
}

/**
 * Module-level map of songId → resolved src.
 * Blob URLs are used for downloaded songs so playback works offline
 * without relying on SW fetch interception (iOS doesn't intercept
 * cross-origin media requests through the SW).
 */
const resolvedSrcMap = new Map<string, string>()

/** How often each song's stored copy changed: a read begun before is old. */
const changes = new Map<string, number>()

/**
 * Synchronous peek — returns the pre-resolved blob URL if available,
 * otherwise falls back to the R2 stream URL. Safe to call anywhere;
 * call `resolveAudioSrc` in the background to warm the map.
 */
export function peekResolvedSrc(songId: string): string {
  const downloaded = resolvedSrcMap.get(songId)
  // Downloads are of the song itself, with the voices. Instrumental mode
  // streams instead, except offline, where the download is all there is.
  if (wantsInstrumental(songId) && !(downloaded && isOffline())) {
    return instrumentalUrl(songId)
  }
  return downloaded ?? streamUrl(songId)
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

/** Whether a song would play right now: offline, only downloaded ones do. */
export function canPlayNow(songId: string): boolean {
  return !isOffline() || resolvedSrcMap.has(songId)
}

/**
 * Resolve the best src for a song: blob URL if the song is in the audio
 * cache (works offline and on iOS), R2 URL otherwise. The result is
 * stored in `resolvedSrcMap` so subsequent `peekResolvedSrc` calls are
 * synchronous.
 */
export async function resolveAudioSrc(songId: string): Promise<string> {
  const existing = resolvedSrcMap.get(songId)
  if (existing) return existing

  if (typeof caches !== "undefined") {
    const before = changes.get(songId)
    try {
      const cache = await caches.open(AUDIO_CACHE)
      const cached = await cache.match(streamUrl(songId), { ignoreVary: true })
      if (cached) {
        const blob = await cached.blob()
        if (changes.get(songId) !== before) return resolveAudioSrc(songId)
        // Another caller may have got here first; one URL per song.
        const raced = resolvedSrcMap.get(songId)
        if (raced) return raced
        const url = URL.createObjectURL(blob)
        resolvedSrcMap.set(songId, url)
        return url
      }
    } catch {
      /* Cache API unavailable — fall through to R2 */
    }
  }

  return streamUrl(songId)
}

/**
 * Pre-resolve blob URLs for a batch of songs in the background.
 * Call after the song list loads so `peekResolvedSrc` returns blob URLs
 * by the time the user hits play.
 */
export async function preResolveAudioSrcs(songIds: string[]): Promise<void> {
  await Promise.all(songIds.map((id) => resolveAudioSrc(id).catch(() => undefined)))
}

/**
 * Invalidate the resolved src for a song (e.g., after evicting from
 * the audio cache). Revokes the blob URL to free memory.
 */
export function invalidateResolvedSrc(songId: string): void {
  const url = resolvedSrcMap.get(songId)
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url)
  resolvedSrcMap.delete(songId)
  changes.set(songId, (changes.get(songId) ?? 0) + 1)
}

/**
 * Whether a song that failed to play should be streamed instead: its
 * downloaded copy doesn't decode, and there is a network to stream from.
 */
export function shouldStreamInstead(src: string, errorCode?: number): boolean {
  // MEDIA_ERR_DECODE, MEDIA_ERR_SRC_NOT_SUPPORTED
  const undecodable = errorCode === 3 || errorCode === 4
  return undecodable && src.startsWith("blob:") && !isOffline()
}
