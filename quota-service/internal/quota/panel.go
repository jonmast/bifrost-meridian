package quota

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// bifrostLogsPlaceholder is replaced with the JSON string of the URL that
// opens one Gateway log in Bifrost's dashboard, minus the log ID; "" when no
// dashboard is configured.
const bifrostLogsPlaceholder = "__BIFROST_LOGS__"

// panelDocument is the session cache UI, ported from CPA's session-cache
// panel: one self-contained page (no external JS, CSS or fonts) reading the
// same JSON as any other client. Landing view is the Sessions list (most
// recent activity first) with a live prompt-cache countdown per Session;
// clicking one opens its bar chart, one bar per request in order, height =
// context tokens, red = Cache Miss, grey = first request, green = hit, with
// the per-bar breakdown (Meridian's side of the request included) and a link
// to the request's Gateway log. Meridian's cache_miss alerts mark their bars
// and are counted per Session in the list. A subagent
// Session is marked in the list and linked both ways from the detail view.
// Rows refresh on load; only the countdown ticks, recomputed from the served
// expiry. Sextant's ingress puts this page behind forward auth, so it sends
// no credentials of its own.
const panelDocument = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sextant · Session Cache</title>
<style>
:root{--bg:#f4f1e9;--surface:#fffdf7;--ink:#20201d;--muted:#68665f;--line:#d8d2c4;--accent:#164e63;--ok:#26734d;--warn:#9a5b00;--bad:#a9362a;--neutral:#8a8578;--shadow:0 18px 60px rgba(49,43,32,.12);font-family:"Iowan Old Style","Palatino Linotype",Palatino,serif;color:var(--ink);background:var(--bg)}
@media(prefers-color-scheme:dark){:root{--bg:#171815;--surface:#22231f;--ink:#eeeadd;--muted:#aaa79e;--line:#41423b;--accent:#6fc0d2;--ok:#76c89a;--warn:#e8b45a;--bad:#f28d7c;--neutral:#77746a;--shadow:0 18px 60px rgba(0,0,0,.28)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);min-height:100vh}button{font:inherit}
.shell{max-width:1080px;margin:auto;padding:28px}
.mast{margin-bottom:20px}.nav{float:right;font-size:14px}.banner{background:var(--surface);border:1px solid var(--warn);border-radius:12px;padding:10px 14px;color:var(--warn);font-size:14px;margin:0 0 16px}.eyebrow{font:700 11px/1.2 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--accent)}
h1{font-size:clamp(26px,4.5vw,44px);line-height:.95;margin:8px 0 0;letter-spacing:-.03em}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:var(--shadow);margin-bottom:16px}
.card h2{margin:0 0 12px}.hint{color:var(--muted);font-size:13px;line-height:1.5}
.status{min-height:1.4em;color:var(--muted);font-size:13px;margin:8px 0}.status.error{color:var(--bad)}
.view{display:none}.view.active{display:block}
table{border-collapse:collapse;width:100%}th,td{text-align:left;border-bottom:1px solid var(--line);padding:10px 8px;font-size:14px}
th{font:700 11px/1.2 ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
tbody tr{cursor:pointer}tbody tr:hover{background:color-mix(in srgb,var(--accent),transparent 92%)}
tbody tr:focus-visible{outline:3px solid color-mix(in srgb,var(--accent),transparent 55%);outline-offset:-2px}
code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.92em;color:var(--accent)}
a{color:var(--accent)}
.button{border:1px solid var(--line);background:var(--surface);color:var(--ink);padding:8px 14px;border-radius:999px;cursor:pointer;font-weight:700}
.button:focus-visible{outline:3px solid color-mix(in srgb,var(--accent),transparent 55%);outline-offset:2px}
.detail-head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:12px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:13px;color:var(--muted);margin:0 0 10px}
.legend span{display:inline-flex;align-items:center;gap:6px}.swatch{width:12px;height:12px;border-radius:3px;display:inline-block}
.swatch.hit{background:var(--ok)}.swatch.miss{background:var(--bad)}.swatch.neutral{background:var(--neutral)}.swatch.failed{background:var(--warn)}
.linkish{border:0;background:none;padding:0;color:var(--accent);text-decoration:underline;cursor:pointer;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.92em}
.linkish:focus-visible{outline:3px solid color-mix(in srgb,var(--accent),transparent 55%);outline-offset:2px}
.lineage{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:0 0 12px}
.spawn{color:var(--muted);margin-right:4px}
.expiry{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.92em}
.expiry.warm{color:var(--ok);font-weight:700}
.expiry.cooling{color:var(--warn);font-weight:700}
.expiry.cold{color:var(--bad);font-weight:700;text-decoration:line-through}
.expiry.unknown{color:var(--muted);font-style:italic}
.expiry.none{color:var(--muted)}
.chart{display:flex;align-items:flex-end;gap:2px;height:260px;padding:16px 8px 8px;border:1px solid var(--line);border-radius:12px;background:var(--bg);overflow-x:auto}
.bar{position:relative;flex:1 0 5px;max-width:36px;min-height:3px;border:0;padding:0;cursor:pointer;border-radius:3px 3px 0 0;background:var(--ok)}
.bar.miss{background:var(--bad)}.bar.neutral{background:var(--neutral)}.bar.failed{background:var(--warn)}
.bar.alerted::after,.swatch.alert{content:"";position:absolute;left:50%;top:-10px;width:6px;height:6px;margin-left:-3px;border-radius:50%;background:var(--ink)}
.swatch.alert{position:static;margin:0;width:8px;height:8px}
.alerts{color:var(--bad);font-weight:700;margin-left:6px}
.section{grid-column:1/-1;font:700 11px/1.2 ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);margin-top:8px}
.bar.selected{outline:3px solid color-mix(in srgb,var(--accent),transparent 40%);outline-offset:1px}
dl.breakdown{display:grid;grid-template-columns:auto 1fr;gap:6px 18px;margin:0;font-size:14px}
dl.breakdown dt{color:var(--muted)}dl.breakdown dd{margin:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
@media(max-width:700px){.shell{padding:16px}.chart{height:200px}}
</style>
</head>
<body>
<main class="shell">
<header class="mast"><nav class="nav"><a href="/claude/login">Claude Login</a></nav><div class="eyebrow">Sextant · Telemetry Hub</div><h1>Session Cache</h1></header>
<p id="login-banner" class="banner" hidden></p>
<div id="status" class="status" aria-live="polite"></div>
<section id="sessions-view" class="view active" aria-label="Recent Sessions">
<div class="card"><h2>Recent Sessions</h2><p class="hint">Most recent activity first. Click a Session to open its per-request cache chart. Rows refresh on page load; the cache countdown ticks live.</p>
<table><thead><tr><th>Session</th><th>Requests</th><th>CHR</th><th>Cache</th><th>Last model</th><th>Last seen</th></tr></thead><tbody id="session-rows"></tbody></table>
<p id="sessions-empty" class="hint" hidden>No Sessions recorded yet.</p></div>
</section>
<section id="detail-view" class="view" aria-label="Session detail">
<div class="card">
<div class="detail-head"><button class="button" type="button" id="back-button">&#8592; Sessions</button><h2 id="detail-title" style="margin:0"></h2><span id="detail-chr" class="hint"></span><span id="detail-expiry" class="expiry"></span></div>
<p id="detail-lineage" class="lineage hint" hidden></p>
<p class="legend"><span><span class="swatch hit"></span>cache hit</span><span><span class="swatch miss"></span>cache miss</span><span><span class="swatch neutral"></span>Session start</span><span><span class="swatch failed"></span>failed (not counted for cache)</span><span><span class="swatch alert"></span>Meridian cache_miss alert</span></p>
<div id="chart" class="chart" role="list" aria-label="Requests in order; bar height is context tokens"></div>
<p class="hint">One bar per completed request, in order. Height = context tokens (input + cache read + cache write). A sudden drop in height is compaction; red is a Cache Miss. Amber failed in Meridian (a 429, say) and is skipped for the cache.</p>
</div>
<div class="card"><h2>Request detail</h2><p id="bar-hint" class="hint">Click a bar to inspect its token breakdown.</p><dl id="bar-detail" class="breakdown"></dl></div>
</section>
</main>
<script>
(()=>{"use strict";
const LIST_ROUTE="/v1/sessions",LIST_LIMIT=1000,BIFROST_LOGS=` + bifrostLogsPlaceholder + `;
let countdowns=[];
async function request(path){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30000);try{const response=await fetch(path,{credentials:"same-origin",cache:"no-store",signal:controller.signal,headers:{Accept:"application/json"}}),text=await response.text();let data=null;try{data=text?JSON.parse(text):null}catch{}if(!response.ok){const message=data&&typeof data.error==="string"?data.error:(text.trim()||"HTTP "+response.status);throw new Error(message)}return data}finally{clearTimeout(timer)}}
function status(message,kind){const el=document.getElementById("status");el.textContent=message||"";el.className="status"+(kind?" "+kind:"")}
function show(view){for(const id of["sessions-view","detail-view"])document.getElementById(id).classList.toggle("active",id===view)}
function fmt(value){return Number(value||0).toLocaleString()}
function fmtRate(value){const rate=Number(value);return isFinite(rate)?(rate*100).toFixed(1)+"%":"\u2014"}
function fmtTime(iso){const parsed=new Date(iso);return isNaN(parsed)?String(iso):parsed.toLocaleString()}
function fmtMS(ms){const total=Number(ms)||0;return total>=1000?(total/1000).toFixed(1)+" s":Math.round(total)+" ms"}
function shortID(id){return id.length>18?id.slice(0,10)+"\u2026"+id.slice(-4):id}
function clear(node){while(node.firstChild)node.removeChild(node.firstChild)}
function fmtTTL(seconds){const total=Number(seconds)||0;return total>0&&total%3600===0?total/3600+"h":Math.round(total/60)+"m"}
function fmtRemaining(ms){const total=Math.max(0,Math.round(ms/1000)),h=Math.floor(total/3600),m=Math.floor(total%3600/60),s=total%60;if(h>0)return h+"h "+String(m).padStart(2,"0")+"m";if(m>0)return m+"m "+String(s).padStart(2,"0")+"s";return s+"s"}
// The prompt cache TTL refreshes on every read, so a Session's expiry is its
// newest request plus that request's TTL. Three states stay visually distinct:
// an unknown TTL must never render as expired or as a zero countdown. A warm
// Session in the last tenth of its TTL is Cooling, as in the OpenCode widget.
const COOLING_FRACTION=0.1;
function expiryState(expiry){const source=expiry&&expiry.ttl_source;
if(source==="none")return{cls:"none",label:"no cache",title:"The newest request neither read nor wrote a prompt cache"};
if(source!=="write"&&source!=="inherited")return{cls:"unknown",label:"unknown",title:"No cache write with a known TTL was recorded for this Session, so its expiry is unknown"};
const at=new Date(expiry.expires_at);if(isNaN(at))return{cls:"unknown",label:"unknown",title:"No expiry timestamp was served for this Session"};
const ttl=fmtTTL(expiry.ttl_seconds)+" TTL, "+(source==="write"?"written by the newest request":"inherited from the last write"),left=at.getTime()-Date.now();
if(left<=0)return{cls:"cold",label:"expired",title:"Cold since "+fmtTime(expiry.expires_at)+" ("+ttl+")"};
if(left<expiry.ttl_seconds*1000*COOLING_FRACTION)return{cls:"cooling",label:fmtRemaining(left),title:"Cooling: Cold at "+fmtTime(expiry.expires_at)+" ("+ttl+")"};
return{cls:"warm",label:fmtRemaining(left),title:"Warm until "+fmtTime(expiry.expires_at)+" ("+ttl+")"}}
// Recomputed from the served timestamp on every tick, so the countdown keeps
// counting down instead of freezing at the value it had at first render.
function paintExpiry(cell){const state=expiryState(cell.expiry);cell.el.className="expiry "+state.cls;cell.el.textContent=state.label;cell.el.title=state.title}
function tick(){for(const cell of countdowns)paintExpiry(cell)}
function sourceErrors(sources){const failing=[];for(const[name,source]of Object.entries(sources||{}))if(source&&source.last_error)failing.push(name+": "+source.last_error);return failing.join("; ")}
async function loadSessions(){status("Loading Sessions\u2026");const body=document.getElementById("session-rows");clear(body);countdowns=[];try{const payload=await request(LIST_ROUTE+"?limit="+LIST_LIMIT),sessions=(payload&&payload.sessions)||[];document.getElementById("sessions-empty").hidden=sessions.length>0;for(const session of sessions){const row=document.createElement("tr");row.tabIndex=0;row.setAttribute("role","button");const id=document.createElement("td");if(session.parent_session_id){const mark=document.createElement("span");mark.className="spawn";mark.textContent="\u21b3";mark.title="Subagent of "+session.parent_session_id;id.append(mark)}const idCode=document.createElement("code");idCode.textContent=shortID(session.session_id);idCode.title=session.session_id;id.append(idCode);const count=document.createElement("td");count.textContent=fmt(session.request_count);if(session.cache_miss_alerts>0){const alerts=document.createElement("span");alerts.className="alerts";alerts.textContent="⚠ "+fmt(session.cache_miss_alerts);alerts.title=fmt(session.cache_miss_alerts)+" Meridian cache_miss alert(s)";count.append(alerts)}const chr=document.createElement("td");chr.textContent=fmtRate(session.cache_hit_rate);chr.title="Cache hit rate: cache read tokens / context tokens";const expiry=document.createElement("td"),expiryLabel=document.createElement("span"),cell={el:expiryLabel,expiry:session.cache_expiry};expiry.append(expiryLabel);countdowns.push(cell);paintExpiry(cell);const model=document.createElement("td");model.textContent=session.last_model||"\u2014";const seen=document.createElement("td");seen.textContent=fmtTime(session.last_seen);row.append(id,count,chr,expiry,model,seen);const open=()=>openSession(session.session_id);row.addEventListener("click",open);row.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();open()}});body.append(row)}const failing=sourceErrors(payload&&payload.sources);status(failing?"Telemetry source failing, Sessions may be behind: "+failing:"",failing?"error":"")}catch(err){status(err.message,"error")}}
const MISS_CAUSES={model_switch:"Model switch",compaction:"Compaction",expired:"Expired",unknown:"Unknown"};
function missCause(req){return MISS_CAUSES[req.miss_cause]||req.miss_cause}
function detailRow(list,label,value){const term=document.createElement("dt");term.textContent=label;const def=document.createElement("dd");if(typeof value==="string")def.textContent=value;else def.append(value);list.append(term,def);return def}
function logLink(requestID){const link=document.createElement("a");link.href=BIFROST_LOGS+encodeURIComponent(requestID);link.target="_blank";link.rel="noopener noreferrer";link.textContent="Open in Bifrost";return link}
function selectBar(bar,req,index){for(const other of document.querySelectorAll(".bar.selected"))other.classList.remove("selected");bar.classList.add("selected");document.getElementById("bar-hint").hidden=true;const list=document.getElementById("bar-detail");clear(list);detailRow(list,"Request","#"+(index+1)+" \u00b7 "+(req.request_id||"\u2014"));if(BIFROST_LOGS&&req.request_id)detailRow(list,"Gateway log",logLink(req.request_id));detailRow(list,"Classification",req.classification);if(req.miss_cause)detailRow(list,"Miss Cause",missCause(req));detailRow(list,"Model",req.model||"\u2014");detailRow(list,"Started",fmtTime(req.at));detailRow(list,"Latency",fmtMS(req.latency_ms));detailRow(list,"Context tokens",fmt(req.context_tokens));detailRow(list,"\u2003input",fmt(req.input_tokens));detailRow(list,"\u2003cache read",fmt(req.cache_read_tokens));detailRow(list,"\u2003cache write",fmt(req.cache_write_tokens));detailRow(list,"\u2003\u2003at 5m TTL",fmt(req.cache_write_5m_tokens));detailRow(list,"\u2003\u2003at 1h TTL",fmt(req.cache_write_1h_tokens));detailRow(list,"Output tokens",fmt(req.output_tokens));meridianRows(list,req)}
function section(list,text){const head=document.createElement("div");head.className="section";head.textContent=text;list.append(head)}
function opt(value,format){return value===null||value===undefined?"—":(format?format(value):String(value))}
function yesNo(value){return value?"yes":"no"}
// Meridian's own view of the request, joined on its request ID. It counts
// tokens the way Anthropic reports them, so its input is uncached input only.
function meridianRows(list,req){const m=req.meridian,alert=req.cache_miss_alert;section(list,"Meridian");if(alert){const def=detailRow(list,"Alert",alert.level+" · "+alert.detail);def.classList.add("alerts");def.style.marginLeft="0"}if(!m){detailRow(list,"Telemetry",alert?"row not copied (outside Meridian's buffer)":"not reported (not routed through Meridian, or outside its buffer)");return}detailRow(list,"Finished",fmtTime(m.at));detailRow(list,"Adapter · source",opt(m.adapter)+" · "+opt(m.request_source));detailRow(list,"Profile · route",opt(m.profile_id)+" · "+opt(m.route_kind));detailRow(list,"Model · mode",opt(m.model)+" · "+opt(m.mode));detailRow(list,"Resume · passthrough",yesNo(m.is_resume)+" · "+yesNo(m.is_passthrough));if(m.lineage_type)detailRow(list,"Lineage",m.lineage_type);detailRow(list,"Status",opt(m.status)+(m.error?" · "+m.error:""));detailRow(list,"Queue wait · TTFB",opt(m.queue_wait_ms,fmtMS)+" · "+opt(m.ttfb_ms,fmtMS));detailRow(list,"Upstream · total",opt(m.upstream_duration_ms,fmtMS)+" · "+opt(m.total_duration_ms,fmtMS));detailRow(list,"Tokens in · out",opt(m.input_tokens,fmt)+" · "+opt(m.output_tokens,fmt));detailRow(list,"Cache read · write",opt(m.cache_read_tokens,fmt)+" · "+opt(m.cache_creation_tokens,fmt));detailRow(list,"Cache hit rate",opt(m.cache_hit_rate,fmtRate));if(m.sdk_session_id)detailRow(list,"Claude Code session",m.sdk_session_id)}
function renderChart(payload){const chart=document.getElementById("chart");clear(chart);document.getElementById("bar-hint").hidden=false;clear(document.getElementById("bar-detail"));const requests=payload.requests||[];let max=1;for(const req of requests)if(req.context_tokens>max)max=req.context_tokens;requests.forEach((req,index)=>{const bar=document.createElement("button");bar.type="button";bar.className="bar "+req.classification+(req.cache_miss_alert?" alerted":"");bar.setAttribute("role","listitem");bar.style.height=Math.max(2,Math.round(req.context_tokens/max*100))+"%";bar.title="#"+(index+1)+" \u00b7 "+req.classification+(req.miss_cause?" ("+missCause(req)+")":"")+" \u00b7 "+fmt(req.context_tokens)+" ctx \u00b7 "+(req.model||"")+(req.cache_miss_alert?" \u00b7 Meridian cache_miss alert":"");bar.addEventListener("click",()=>selectBar(bar,req,index));chart.append(bar)})}
function hashSession(){const match=/^#session=(.+)$/.exec(location.hash||"");return match?decodeURIComponent(match[1]):""}
function lineageLink(id){const button=document.createElement("button");button.type="button";button.className="linkish";button.textContent=shortID(id);button.title=id;button.addEventListener("click",()=>openSession(id));return button}
// Lineage is navigation only: a subagent keeps its own chart, CHR and expiry,
// because its prompt cache is its own. Either end of a link can be missing once
// retention has pruned one side, so each part renders only when present.
function renderLineage(payload){const el=document.getElementById("detail-lineage");clear(el);const children=payload.children||[];el.hidden=!payload.parent_session_id&&children.length===0;if(payload.parent_session_id){const group=document.createElement("span");group.append(labelled("Subagent of "),lineageLink(payload.parent_session_id));el.append(group)}if(children.length){const group=document.createElement("span");group.append(labelled("Subagents ("+children.length+"): "));children.forEach((id,index)=>{if(index>0)group.append(document.createTextNode(" \u00b7 "));group.append(lineageLink(id))});el.append(group)}}
function labelled(text){const span=document.createElement("span");span.className="spawn";span.textContent=text;return span}
async function openSession(sessionID,push){status("Loading Session\u2026");try{const payload=await request(LIST_ROUTE+"/"+encodeURIComponent(sessionID));const title=document.getElementById("detail-title");clear(title);const code=document.createElement("code");code.textContent=payload.session_id;title.append(code);document.getElementById("detail-chr").textContent="CHR "+fmtRate(payload.cache_hit_rate);countdowns=countdowns.filter(cell=>cell.detail!==true);const cell={el:document.getElementById("detail-expiry"),expiry:payload.cache_expiry,detail:true};countdowns.push(cell);paintExpiry(cell);renderLineage(payload);renderChart(payload);show("detail-view");if(push!==false)history.pushState({sessionID},"","#session="+encodeURIComponent(sessionID));status("")}catch(err){status(err.message,"error")}}
function goBack(){if(history.state&&history.state.sessionID){history.back();return}history.replaceState(null,"",location.pathname+location.search);show("sessions-view");status("")}
document.getElementById("back-button").addEventListener("click",goBack);
window.addEventListener("popstate",()=>{const sessionID=(history.state&&history.state.sessionID)||hashSession();if(sessionID){openSession(sessionID,false);return}show("sessions-view");status("")});
// The Claude Login expires on a fixed date; say so here too, not only in the
// Clients, with the way to sign in again.
async function loadLogin(){try{const login=await request("/claude/login/status");const message=!login.signed_in?"No Claude Login: Claude Quota is unavailable.":login.warning?login.warning+".":login.last_error?"Claude Quota polls are failing: "+login.last_error:"";if(!message)return;const banner=document.getElementById("login-banner"),link=document.createElement("a");link.href="/claude/login";link.textContent="Open the Claude Login page";banner.append(document.createTextNode(message+" "),link);banner.hidden=false}catch{}}
setInterval(tick,1000);
loadLogin();
loadSessions().then(()=>{const initial=hashSession();if(initial){history.replaceState({sessionID:initial},"",location.hash);openSession(initial,false)}});
})();
</script>
</body>
</html>
`

// renderPanel fills in the Bifrost dashboard link. json.Marshal escapes <, >
// and &, so the URL can't close the script element.
func renderPanel(dashboardURL string) []byte {
	logs := ""
	if dashboardURL != "" {
		logs = strings.TrimRight(dashboardURL, "/") + "/workspace/logs?selected_log="
	}
	encoded, _ := json.Marshal(logs)
	return []byte(strings.Replace(panelDocument, bifrostLogsPlaceholder, string(encoded), 1))
}

// handlePanel serves GET /: the session cache UI.
func (s *Service) handlePanel(w http.ResponseWriter, r *http.Request) {
	setPageHeaders(w)
	_, _ = w.Write(s.panel)
}

// setPageHeaders locks a self-contained HTML page down to its own inline
// script and style and same-origin fetches.
func setPageHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'")
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
}

// validDashboardURL reports whether raw is an absolute http(s) URL.
func validDashboardURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}
