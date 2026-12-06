"use client";

import { screen } from "@/app/screen";

export default function ErrorPage() {
  return screen(
    "Something went wrong",
    <p>This screen failed to load. Go back and try the journey again.</p>,
  );
}
