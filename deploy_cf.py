import json, sys, urllib.request, urllib.error, uuid, pathlib, hashlib, base64, mimetypes, os
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request
BASE="https://api.cloudflare.com/client/v4"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a): raise RuntimeError("redirect refused")
def call(method,path,body=None,ct="application/json",extra=None):
    req=urllib.request.Request(BASE+path,method=method,data=body)
    if ct: req.add_header("Content-Type",ct)
    if extra:
        for k,v in extra.items(): req.add_header(k,v)
    add_surrogate_to_request(req,"custom.cloudflare",allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req,timeout=120) as r: return r.status,r.read()
    except urllib.error.HTTPError as e: return e.code,e.read()
def j(method,path,obj=None):
    body=json.dumps(obj).encode() if obj is not None else None
    s,raw=call(method,path,body)
    try: return s,json.loads(raw)
    except: return s,{"raw":raw[:500].decode(errors="replace")}

s,d=j("GET","/accounts"); acct=d["result"][0]["id"]; print("acct ok",s)
# KV
s,d=j("GET",f"/accounts/{acct}/storage/kv/namespaces?per_page=100")
print("kv list",s,[n.get("title") for n in (d.get("result") or [])])
kv_id=None
for n in d.get("result") or []:
    if n.get("title") in ("rose-panel-bot-TOPIC_MAP","TOPIC_MAP"): kv_id=n["id"]
if not kv_id:
    s,d=j("POST",f"/accounts/{acct}/storage/kv/namespaces",{"title":"rose-panel-bot-TOPIC_MAP"})
    print("kv create",s,json.dumps(d)[:300]); kv_id=d["result"]["id"]
print("kv_id",kv_id)
# D1
s,d=j("GET",f"/accounts/{acct}/d1/database?per_page=100")
print("d1 list",s,[n.get("name") for n in (d.get("result") or [])])
db_id=None
for n in d.get("result") or []:
    if n.get("name")=="rose-panel-bot": db_id=n["uuid"]
if not db_id:
    s,d=j("POST",f"/accounts/{acct}/d1/database",{"name":"rose-panel-bot"})
    print("d1 create",s,json.dumps(d)[:300])
    if d.get("result"): db_id=d["result"]["uuid"]
print("db_id",db_id)
pathlib.Path("/home/hatch/workspace/rose-panel-bot/rose-ids.json").write_text(json.dumps({"acct":acct,"kv":kv_id,"db":db_id}))
