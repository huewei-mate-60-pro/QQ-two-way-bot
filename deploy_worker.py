import json,sys,time,urllib.request,urllib.error,uuid,pathlib,hashlib,base64,mimetypes
sys.path.insert(0,"/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request
BASE="https://api.cloudflare.com/client/v4"
ids=json.load(open("/home/hatch/workspace/rose-panel-bot/rose-ids.json")); acct=ids["acct"]; kv=ids["kv"]
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a): raise RuntimeError("redirect refused")
def call(method,path,body=None,ct="application/json",auth="cf"):
    req=urllib.request.Request(BASE+path,method=method,data=body)
    if ct: req.add_header("Content-Type",ct)
    if auth=="cf": add_surrogate_to_request(req,"custom.cloudflare",allowed_hosts=["api.cloudflare.com"])
    else: req.add_header("Authorization",f"Bearer {auth}")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req,timeout=120) as r: return r.status,r.read()
    except urllib.error.HTTPError as e: return e.code,e.read()
def j(method,path,obj=None,auth="cf"):
    s,raw=call(method,path,json.dumps(obj).encode() if obj is not None else None,auth=auth)
    try: return s,json.loads(raw)
    except: return s,{"raw":raw[:800].decode(errors="replace")}

name="rose-panel-bot"
dist=pathlib.Path.home()/"workspace/rose-panel-bot/dist"
manifest={}; files={}
for p in sorted(dist.rglob("*")):
    if p.is_file():
        rel="/"+str(p.relative_to(dist))
        data=p.read_bytes(); h=hashlib.sha256(data).hexdigest()[:32]
        manifest[rel]={"hash":h,"size":len(data)}; files[h]=(rel,data)
print("assets",len(manifest))
s,d=j("POST",f"/accounts/{acct}/workers/scripts/{name}/assets-upload-session",{"manifest":manifest})
print("session",s,json.dumps(d)[:500])
res=d["result"]; jwt=res["jwt"].removeprefix("cfwau_"); buckets=res.get("buckets") or []
for bucket in buckets:
    boundary=uuid.uuid4().hex; body=b""
    for h in bucket:
        rel,data=files[h]
        ct=mimetypes.guess_type(rel)[0] or "application/octet-stream"
        body+=f"--{boundary}\r\nContent-Disposition: form-data; name=\"{h}\"; filename=\"{h}\"\r\nContent-Type: {ct}\r\n\r\n".encode()
        body+=base64.b64encode(data)+b"\r\n"
    body+=f"--{boundary}--\r\n".encode()
    s,raw=call("POST",f"/accounts/{acct}/workers/assets/upload?base64=true",body,f"multipart/form-data; boundary={boundary}",auth=jwt)
    print("upload bucket",s,raw[:300]); time.sleep(3)
    try:
        dd=json.loads(raw)
        if dd.get("result",{}).get("jwt"): jwt=dd["result"]["jwt"].removeprefix("cfwau_")
    except: pass
# worker upload
src=pathlib.Path("/tmp/rose-worker.js").read_bytes()
metadata={
 "main_module":"worker.js","compatibility_date":"2025-02-01",
 "bindings":[
   {"type":"kv_namespace","name":"TOPIC_MAP","namespace_id":kv},
   {"type":"d1","name":"DB","id":"c72f4639-213a-414b-a430-48ae6cc4dcb0"},
   {"type":"assets","name":"ASSETS"},
   {"type":"plain_text","name":"ENABLE_CHECKIN", "text": "false"},
   {"type":"plain_text","name":"ADMIN_IDS","text":"6151219553"},
   {"type":"plain_text","name":"BOT_USERNAME","text":"QQdadbot"},
   {"type":"plain_text","name":"UPDATE_FORK_REPO","text":"huewei-mate-60-pro/rose-panel-bot"},
 ],
 "assets":{"jwt":jwt,"config":{"html_handling":"auto-trailing-slash","not_found_handling":"single-page-application","run_worker_first":["/","/api/*","/webhook","/setup","/health","/verify","/verify-refresh","/verify-fallback","/verify-submit"]}},
 "keep_bindings":["secret_text","plain_text"],
}
boundary=uuid.uuid4().hex; body=b""
body+=f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode()+json.dumps(metadata).encode()+b"\r\n"
body+=f"--{boundary}\r\nContent-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode()+src+b"\r\n"
body+=f"--{boundary}--\r\n".encode()
s,raw=call("PUT",f"/accounts/{acct}/workers/scripts/{name}",body,f"multipart/form-data; boundary={boundary}")
print("deploy",s,raw[:1000].decode(errors="replace"))
# cron trigger
s,d=j("PUT",f"/accounts/{acct}/workers/scripts/{name}/schedules",[{"cron":"* * * * *"}])
print("cron",s,json.dumps(d)[:300])
# workers.dev subdomain enable
s,d=j("POST",f"/accounts/{acct}/workers/scripts/{name}/subdomain",{"enabled":True})
print("subdomain",s,json.dumps(d)[:300])
