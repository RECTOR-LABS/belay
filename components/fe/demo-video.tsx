import type { StaticImageData } from "next/image";
import { InlineText } from "@/components/fe/inline-text";

// DemoVideo — a demo recording streamed from the Vercel Blob store (lib/
// media.ts), watched on-site with native controls (no authored buttons on
// the landing — SPEC-UIUX §1c). The caption track carries the narration for
// screen readers and axe's video-caption rule; captions are already burned
// into the picture, so the track has no `default`.
export function DemoVideo({
  src,
  captions,
  poster,
  label,
  caption,
}: {
  src: string;
  captions: string;
  poster: StaticImageData;
  label: string;
  caption: string;
}) {
  return (
    <figure className="flex flex-col gap-2">
      <video
        controls
        preload="metadata"
        playsInline
        width={poster.width}
        height={poster.height}
        poster={poster.src}
        src={src}
        aria-label={label}
        className="aspect-video w-full rounded-card border border-border bg-surface"
      >
        <track kind="captions" src={captions} srcLang="en" label="English" />
      </video>
      <figcaption className="text-micro text-text-muted">
        <InlineText text={caption} /> ·{" "}
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"
        >
          direct stream
        </a>
      </figcaption>
    </figure>
  );
}
