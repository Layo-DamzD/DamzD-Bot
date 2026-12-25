// Diagnostic: inspect the Atlas session_backups collection WITHOUT printing
// any secret material — only doc shapes, sizes, booleans and timestamps.
import { MongoClient } from "mongodb";
import fsSync from "node:fs";

const src = fsSync.readFileSync(new URL("../src/runtime.js", import.meta.url), "utf8");
const m = src.match(/BUILTIN_MONGO_URI = "([^"]+)"/);
const uri = process.env.MONGODB_URI || process.env.MONGO_URL || (m && m[1]);
if (!uri) { console.log("no URI available"); process.exit(0); }

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
try {
  await client.connect();
  const col = client.db().collection("session_backups");
  const docs = await col.find({}, { sort: { _id: -1 }, limit: 5 }).toArray();
  console.log("db:", client.db().databaseName, "| docs:", docs.length);
  for (const d of docs) {
    const summary = { _id: String(d._id) };
    for (const [k, v] of Object.entries(d)) {
      if (v instanceof Date) { summary[k] = v.toISOString(); continue; }
      if (v && typeof v === "object") {
        summary[k] = Array.isArray(v)
          ? "array(" + v.length + ")"
          : "object(" + Object.keys(v).slice(0, 10).join(",") + ")";
      } else if (typeof v === "string" && v.length > 60) {
        summary[k] = "string(" + v.length + ")";
      } else {
        summary[k] = v;
      }
    }
    console.log(JSON.stringify(summary));
  }
} catch (error) {
  console.log("mongo check failed:", String(error?.message || error).slice(0, 200));
} finally {
  await client.close().catch(() => {});
}
