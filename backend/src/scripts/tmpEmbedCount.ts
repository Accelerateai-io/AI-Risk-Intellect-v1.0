import "../bootstrap.js";
import { sql } from "drizzle-orm";
import { db, pool } from "../database/db.js";

const result = await db.execute(sql`select count(*)::int as n from risk_mapping_embeddings`);
console.log(JSON.stringify(result.rows ?? result));
await pool.end();
