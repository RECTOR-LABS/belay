import type { ReactNode } from "react";

// Stub screen bodies (Plan 3 Task 1) — the journey/live tasks fill them.
// One h1 per screen; SPEC-UIUX §2 route table is the closed set.
export function screen(title: string, body?: ReactNode) {
  return (
    <section className="mx-auto w-full max-w-[45rem] px-4 py-8">
      <h1 className="font-grotesk text-[1.75rem] leading-tight">{title}</h1>
      {body ? (
        <div className="mt-4 text-sm text-text-secondary">{body}</div>
      ) : null}
    </section>
  );
}
