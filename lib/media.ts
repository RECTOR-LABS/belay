// lib/media.ts — the demo recordings, streamed from the public Vercel Blob
// store at stable pathnames (no random suffix): overwriting a pathname in
// place keeps its URL. Durations are the shipped v2 recuts (ffprobe:
// 176.63 s / 223.90 s).
export const BLOB_ORIGIN = "https://zw0myaqsu5aauaez.public.blob.vercel-storage.com";
export const PITCH_VIDEO_URL = `${BLOB_ORIGIN}/pitch-final.mp4`;
export const TECH_VIDEO_URL = `${BLOB_ORIGIN}/tech-final.mp4`;
export const PITCH_CAPTIONS_URL = "/captions/pitch-final.vtt";
export const TECH_CAPTIONS_URL = "/captions/tech-final.vtt";
export const PITCH_DURATION = "2:57";
export const TECH_DURATION = "3:44";
