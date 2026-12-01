import "../bootstrap.js";
import { pool } from "../database/db.js";
import { embedText } from "../services/aws/bedrockEmbeddings.service.js";
import {
  buildCatalogueProfile,
  contentTokens,
  retrievalQuery,
  retrieveCatalogueCandidates,
} from "../services/risks/catalogueProfiles.js";
import { loadCatalogRows } from "../services/risks/riskCatalogMatch.service.js";

const rows = await loadCatalogRows();
const profiles = rows.flatMap((row) => {
  const profile = buildCatalogueProfile(row);
  return profile ? [profile] : [];
});

async function rank(label: string, expected: string, summary: Parameters<typeof retrievalQuery>[0]) {
  const query = retrievalQuery(summary);
  const embedding = await embedText(query.text);
  const poolRows = retrieveCatalogueCandidates({
    rows,
    profiles,
    queryText: query.text,
    weights: query.weights,
    queryEmbedding: embedding,
    limit: 40,
  });
  console.log(`\n${label} ${expected} rank ${poolRows.findIndex((row) => row.riskId === expected) + 1}`);
  console.log(poolRows.slice(0, 12).map((row, index) => `${index + 1} ${row.riskId} ${(row.riskTitle ?? "").slice(0, 72)}`).join("\n"));
}

await rank("pieces", "RISK-841", {
  overview: "Texas Attorney General settlement with Pieces Technologies over false and misleading claims about healthcare generative AI accuracy.",
  aiTechnology: "Generative AI used to summarise patient healthcare data",
  intendedPurpose: "summarise patients medical condition and treatment for hospital staff",
  actualIncident: "Pieces advertised a severe hallucination rate of less than 1 per 100,000 and the investigation found the metric misleading",
  failureMechanism: "Deceptive marketing and inaccurate disclosure of AI system performance metrics, specifically misrepresenting capability and hallucination rate",
  affectedParties: "Texas hospitals and patients",
  actualHarm: "Hospitals may have been deceived about the safety of the products",
  riskIndicators: ["hallucination rate", "misleading accuracy claims", "healthcare generative AI"],
  evidenceSentences: ["The company claimed a hallucination rate of less than one per 100,000."],
});

await rank("rite", "RISK-760", {
  overview: "FTC enforcement against Rite Aid facial recognition false positive matches that disproportionately misidentified Black, Asian, Latinx and women consumers.",
  aiTechnology: "facial recognition surveillance system",
  intendedPurpose: "match pharmacy customers against persons of interest to deter theft",
  actualIncident: "false-positive facial matches caused shoppers to be surveilled and removed from stores",
  failureMechanism: "facial recognition false positives and demographic misidentification because accuracy was not assessed or monitored",
  affectedParties: "retail pharmacy customers",
  actualHarm: "wrongful removal, emotional distress, reputational harm",
  riskIndicators: ["false positive", "facial recognition", "demographic disparity"],
  evidenceSentences: ["The system frequently generated false-positive matches that subjected consumers to surveillance and removal from stores."],
});

const p760 = profiles.find((profile) => profile.riskId === "RISK-760");
console.log("\n760 facial", contentTokens(p760?.profileText ?? "").includes("facial"));
console.log((p760?.title ?? ""));
console.log((p760?.description ?? "").slice(0, 500));
await pool.end();
