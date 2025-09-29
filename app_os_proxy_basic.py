# app_os_proxy_sigv4.py — Flask proxy that signs requests with AWS SigV4
import os, requests, boto3
from flask import Flask, request, send_from_directory
from requests_aws4auth import AWS4Auth
from dotenv import load_dotenv

load_dotenv()

OS_URL   = os.environ["OPENSEARCH_URL"].rstrip("/")   # e.g. https://search-....aos.us-east-1.on.aws
REGION   = os.getenv("AWS_REGION", "us-east-1")
PORT     = int(os.getenv("PORT", "5000"))
DEF_INDEX= os.getenv("DEFAULT_INDEX", "listings")

app = Flask(__name__)

# SigV4 auth
session = boto3.Session()
creds = session.get_credentials().get_frozen_credentials()
awsauth = AWS4Auth(creds.access_key, creds.secret_key, REGION, "es", session_token=creds.token)

DEFAULT_MAPPING = {
    "settings": { "index": { "number_of_shards": 1, "number_of_replicas": 0 } },
    "mappings": { "properties": {
        "title": {"type":"text"}, "description":{"type":"text"},
        "price":{"type":"integer"}, "beds":{"type":"integer"}, "baths":{"type":"integer"},
        "sqft":{"type":"integer"}, "status":{"type":"keyword"}, "propertyType":{"type":"keyword"},
        "lat":{"type":"double"}, "lon":{"type":"double"}
    }}
}

def os_get(path):   return requests.get (f"{OS_URL}{path}", auth=awsauth, timeout=10)
def os_put(path,j): return requests.put(f"{OS_URL}{path}", auth=awsauth, json=j, timeout=15)
def os_post(path,j):return requests.post(f"{OS_URL}{path}", auth=awsauth, json=j, timeout=15)

# -------- OpenSearch endpoints --------
@app.get("/opensearch/health")
def health():
    r = os_get("/_cluster/health")
    return (r.text, r.status_code, {"Content-Type":"application/json"})

@app.put("/opensearch/index/<name>")
def create_index(name):
    body = request.get_json(silent=True) or DEFAULT_MAPPING
    r = os_put(f"/{name}", body)
    return (r.text, r.status_code, {"Content-Type":"application/json"})

@app.post("/opensearch/index/<name>/_doc/<id>")
def index_doc(name, id):
    r = os_post(f"/{name}/_doc/{id}", request.get_json(force=True))
    return (r.text, r.status_code, {"Content-Type":"application/json"})

@app.post("/opensearch/index/<name>/_search")
def search(name):
    r = os_post(f"/{name}/_search", request.get_json(force=True))
    return (r.text, r.status_code, {"Content-Type":"application/json"})

# -------- /api/* aliases for your UI --------
@app.get("/api/health")                   # Check cluster button
def api_health():               return health()

@app.put("/api/index")                    # Create default index
def api_index_default():        return create_index(DEF_INDEX)

@app.post("/api/index/<id>")              # Index one doc into default index
def api_index_doc_default(id):  return index_doc(DEF_INDEX, id)

@app.post("/api/search")                  # Search default index
def api_search_default():
    body = request.get_json(silent=True) or {}
    if "raw" in body:
        query = body["raw"]
    else:
        q = body.get("q") or body.get("query") or ""
        filters = []
        if body.get("maxPrice") is not None:
            filters.append({"range": {"price": {"lte": int(body["maxPrice"])}}})
        if body.get("minBeds")  is not None:
            filters.append({"range": {"beds":  {"gte": int(body["minBeds"])}}})
        must = [{"multi_match": {"query": q, "fields": ["title^2","description"]}}] if q else [{"match_all":{}}]
        query = {"size": 10, "query": {"bool": {"must": must, "filter": filters}}}
    r = os_post(f"/{DEF_INDEX}/_search", query)
    return (r.text, r.status_code, {"Content-Type":"application/json"})

# -------- Serve your frontend --------
@app.get("/")
def index():                    return send_from_directory("public", "index.html")
@app.get("/<path:filename>")
def static_files(filename):     return send_from_directory("public", filename)

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=PORT, debug=True)
