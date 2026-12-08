import Link from "next/link";
import { screen } from "@/app/screen";

export default function NotFound() {
  return screen(
    "Page not found",
    <p>
      Nothing lives at this URL. The instrument is at{" "}
      <Link href="/" className="underline focus-visible:outline-2 focus-visible:outline-accent">
        the landing screen
      </Link>
      .
    </p>,
  );
}
