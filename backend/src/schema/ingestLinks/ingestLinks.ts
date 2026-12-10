import {
  boolean,
  index,
  pgTable,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";

export const ingestLinks = pgTable(
  "ingest_links",
  {
    id: serial("id").primaryKey(),
    url: varchar("url", { length: 2048 }).notNull().unique(),
    suggestedName: text("suggested_name"),
    archived: boolean("archived").notNull().default(false),
    /** How links from this feed are queued: all | incident | ai | broad | context (see services/admin/rssIntakeFilter.ts). */
    intakeMode: text("intake_mode").notNull().default("all"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("ingest_links_archived_idx").on(table.archived),
    index("ingest_links_created_at_idx").on(table.createdAt),
  ],
);

export type IngestLink = typeof ingestLinks.$inferSelect;
export type NewIngestLink = typeof ingestLinks.$inferInsert;
