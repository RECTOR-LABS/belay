// drizzle.config.ts — Drizzle Kit targets Neon Postgres (SPEC-BE §1).
// Config only this task; migrations arrive with the schema tasks.
import { defineConfig } from "drizzle-kit";

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error(
    "Missing required environment variable(s): DATABASE_URL (drizzle.config.ts)",
  );
}

export default defineConfig({
  schema: "./db/schema.ts",
  out: "./db/drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
});
