// server.js (verbose)
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import fetch from "node-fetch";
import { SignatureV4 } from "@aws-sdk/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { HttpRequest } from "@aws-sdk/protocol-http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";
const ENDPOINT = process.env.OPENSEARCH_ENDPOINT; // no trailing slash
const INDEX = process.env.INDEX || "listings";
const MODEL_ID = process.env.MODEL_ID || "";
const SEARCH_PIPELINE = process.env.SEARCH_PIPELINE || "hybrid_rrf";
const INGEST_PIPELINE = process.env.INGEST_PIPELINE || "bedrock-multimodal-ingest";
const PORT = process.env.PORT || 3000;

console.log("[boot] region=", REGION);
console.log("[boot] endpoint=", ENDPOINT || "(unset)");
console.log("[boot] model_id=", MODEL_ID || "(unset)");
console.log("[boot] index=", INDEX, "ingest_pipeline=", INGEST_PIPELINE, "search_pipeline=", SEARCH_PIPELINE);

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));
app.use(express.static(path.join(__dirname, "public")));

let signer = null;
let endpointURL = null;
if (ENDPOINT) {
  endpointURL = new URL(ENDPOINT);
  signer = new SignatureV4({ service: "es", region: REGION, credentials: defaultProvider(), sha256: Sha256 });
} else {
  console.warn("[warn] OPENSEARCH_ENDPOINT not set. API calls will fail, but UI will still load.");
}

async function signAndFetch(method, path, bodyObj) {
  if (!ENDPOINT) throw new Error("OPENSEARCH_ENDPOINT not set");
  const body = bodyObj ? JSON.stringify(bodyObj) : undefined;
  const request = new HttpRequest({
    protocol: endpointURL.protocol, hostname: endpointURL.hostname, port: endpointURL.port,
    method, path, headers: { host: endpointURL.hostname, "content-type": "application/json" }, body
  });
  const signed = await signer.sign(request);
  const res = await fetch(`${endpointURL.origin}${path}`, { method, headers: signed.headers, body });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `OpenSearch ${res.status}`);
  return text ? JSON.parse(text) : {};
}

app.get("/api/health", async (req, res) => {
  try {
    const data = await signAndFetch("GET", "/_cluster/health");
    res.json(data);
  } catch (e) {
    console.error("[/api/health] error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/index", async (req, res) => {
  try {
    if (!MODEL_ID) console.warn("[warn] MODEL_ID not set; ingest will still run because pipeline stores it server-side.");
    const { id, property_description, image_base64 } = req.body || {};
    if (!id) return res.status(400).json({ error: "id is required" });
    if (!property_description) return res.status(400).json({ error: "property_description required" });
    if (!image_base64) return res.status(400).json({ error: "image_base64 required" });

    const path = `/${INDEX}/_doc/${encodeURIComponent(id)}?pipeline=${encodeURIComponent(INGEST_PIPELINE)}`;
    const data = await signAndFetch("POST", path, { ...req.body, image_binary: image_base64 });
    res.json(data);
  } catch (e) { console.error("[/api/index] error:", e.message); res.status(500).json({ error: e.message }); }
});

app.post("/api/search", async (req, res) => {
  try {
    const { q = "", size = 10, k = 100, max_price, min_beds, lat, lon, distance = "25mi", image_base64 } = req.body || {};
    const bm25 = { multi_match: { query: q, fields: ["title^2","property_description"] } };
    const neural = { neural: { vector_embedding: image_base64
      ? { query_image: image_base64, model_id: MODEL_ID, k }
      : { query_text: q,        model_id: MODEL_ID, k } } };
    const filters = [];
    if (max_price) filters.push({ range: { price: { lte: Number(max_price) } } });
    if (min_beds)  filters.push({ range: { beds:  { gte: Number(min_beds) } } });
    if (lat && lon) filters.push({ geo_distance: { distance, location: { lat: Number(lat), lon: Number(lon) } } });

    const body = {
      size: Number(size),
      _source: { exclude: ["image_binary","vector_embedding"] },
      query: { hybrid: { queries: [bm25, neural] } },
      ...(filters.length ? { post_filter: { bool: { filter: filters } } } : {})
    };

    const data = await signAndFetch("POST", `/${INDEX}/_search?search_pipeline=${encodeURIComponent(SEARCH_PIPELINE)}`, body);
    res.json(data);
  } catch (e) { console.error("[/api/search] error:", e.message); res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => {
  console.log(`Demo running on http://localhost:${PORT}`);
});
