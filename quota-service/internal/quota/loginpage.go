package quota

import (
	"context"
	"encoding/json"
	"mime"
	"net/http"
	"net/url"
	"time"
)

// claudeLoginPage is where the Claude Login is signed in or renewed. Like the
// session cache UI it sits behind the ingress's forward auth, never on the
// unauthenticated Quota routes.
const claudeLoginPage = "/claude/login"

type claudeLoginStatus struct {
	SignedIn        bool       `json:"signed_in"`
	Account         string     `json:"account,omitempty"`
	SignedInAt      *time.Time `json:"signed_in_at,omitempty"`
	RefreshedAt     *time.Time `json:"refreshed_at,omitempty"`
	AccessExpiresAt *time.Time `json:"access_expires_at,omitempty"`
	ExpiresAt       *time.Time `json:"expires_at,omitempty"`
	Warning         *string    `json:"warning,omitempty"`
	LastError       *string    `json:"last_error"`
}

// handleLoginStatus serves GET /claude/login/status: the stored Login (never
// its tokens) and the claude Upstream's last poll error.
func (s *Service) handleLoginStatus(w http.ResponseWriter, r *http.Request) {
	status, err := s.loginStatus(r.Context())
	if err != nil {
		s.log.Error("read Claude Login", "error", err)
		http.Error(w, "database unavailable", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Service) loginStatus(ctx context.Context) (claudeLoginStatus, error) {
	rec, err := s.store.claudeLogin(ctx)
	if err != nil {
		return claudeLoginStatus{}, err
	}
	status := claudeLoginStatus{LastError: s.sourceView(UpstreamClaude).LastError}
	if rec != nil {
		status.SignedIn = true
		status.Account = rec.Account
		status.SignedInAt = &rec.SignedInAt
		status.RefreshedAt = rec.RefreshedAt
		status.AccessExpiresAt = &rec.ExpiresAt
		status.ExpiresAt = rec.RefreshExpiresAt
		status.Warning = s.loginWarning(rec, s.now())
	}
	return status, nil
}

// handleLoginStart serves POST /claude/login/start: it begins a sign-in and
// returns the Anthropic URL to open.
func (s *Service) handleLoginStart(w http.ResponseWriter, r *http.Request) {
	if !sameOriginJSON(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "send JSON from this page"})
		return
	}
	authorize, err := s.claudeLogin.startSignIn(s.now())
	if err != nil {
		s.log.Error("start Claude sign-in", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not start a sign-in"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"authorize_url": authorize})
}

// handleLoginFinish serves POST /claude/login/finish {"code": …}: it stores
// the new Login, polls Claude Quota with it, and returns the Login's status.
func (s *Service) handleLoginFinish(w http.ResponseWriter, r *http.Request) {
	if !sameOriginJSON(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "send JSON from this page"})
		return
	}
	var body struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "want {\"code\": …}"})
		return
	}
	ctx := context.WithoutCancel(r.Context())
	if err := s.claudeLogin.finishSignIn(ctx, s.now(), body.Code); err != nil {
		s.log.Warn("Claude sign-in failed", "error", err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	s.log.Info("Claude Login signed in")
	for _, src := range s.quota {
		if src.name == UpstreamClaude {
			_ = s.poll(ctx, src, false, nil)
		}
	}
	s.handleLoginStatus(w, r)
}

// sameOriginJSON keeps other sites from driving the sign-in through a
// signed-in browser: a cross-site form can't send JSON without a preflight
// Sextant never answers, and a browser names the page's origin.
func sameOriginJSON(r *http.Request) bool {
	if ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); ct != "application/json" {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		return err == nil && u.Host == r.Host
	}
	return true
}

// loginWarning warns once the Login's refresh token is within
// ClaudeLoginWarn of its expiry, or past it. With no known expiry it never
// warns.
func (s *Service) loginWarning(rec *claudeLoginRecord, now time.Time) *string {
	if rec == nil || rec.RefreshExpiresAt == nil {
		return nil
	}
	at := *rec.RefreshExpiresAt
	if at.Sub(now) > s.cfg.claudeLoginWarn() {
		return nil
	}
	verb := "expires"
	if !now.Before(at) {
		verb = "expired"
	}
	msg := "Claude Login " + verb + " " + at.In(s.loc).Format("Mon Jan 2 15:04 MST") + "; " + s.claudeLogin.signInHint()
	return &msg
}

// handleLoginPage serves GET /claude/login: the sign-in page.
func (s *Service) handleLoginPage(w http.ResponseWriter, r *http.Request) {
	setPageHeaders(w)
	_, _ = w.Write([]byte(loginDocument))
}

// loginDocument is the Claude Login page: the stored Login and its expiry,
// and a manual-code sign-in (open Anthropic's page, sign in, paste the code
// back) that replaces it.
const loginDocument = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sextant · Claude Login</title>
<style>
:root{--bg:#f4f1e9;--surface:#fffdf7;--ink:#20201d;--muted:#68665f;--line:#d8d2c4;--accent:#164e63;--ok:#26734d;--warn:#9a5b00;--bad:#a9362a;--shadow:0 18px 60px rgba(49,43,32,.12);font-family:"Iowan Old Style","Palatino Linotype",Palatino,serif;color:var(--ink);background:var(--bg)}
@media(prefers-color-scheme:dark){:root{--bg:#171815;--surface:#22231f;--ink:#eeeadd;--muted:#aaa79e;--line:#41423b;--accent:#6fc0d2;--ok:#76c89a;--warn:#e8b45a;--bad:#f28d7c;--shadow:0 18px 60px rgba(0,0,0,.28)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);min-height:100vh}button,input{font:inherit}
.shell{max-width:760px;margin:auto;padding:28px}
.mast{margin-bottom:20px}.nav{float:right;font-size:14px}.eyebrow{font:700 11px/1.2 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--accent)}
h1{font-size:clamp(26px,4.5vw,44px);line-height:.95;margin:8px 0 0;letter-spacing:-.03em}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:var(--shadow);margin-bottom:16px}
.card h2{margin:0 0 12px}.hint{color:var(--muted);font-size:13px;line-height:1.5}
.status{min-height:1.4em;color:var(--muted);font-size:13px;margin:8px 0}.status.error{color:var(--bad)}.status.ok{color:var(--ok)}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 18px;margin:0;font-size:14px}dt{color:var(--muted)}dd{margin:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.warning{color:var(--warn);font-weight:700}.bad{color:var(--bad);font-weight:700}
a{color:var(--accent)}
.button{border:1px solid var(--line);background:var(--surface);color:var(--ink);padding:8px 14px;border-radius:999px;cursor:pointer;font-weight:700}
.button:focus-visible,input:focus-visible{outline:3px solid color-mix(in srgb,var(--accent),transparent 55%);outline-offset:2px}
input{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;margin:8px 0}
ol{padding-left:20px;line-height:1.7}
</style>
</head>
<body>
<main class="shell">
<header class="mast"><nav class="nav"><a href="/">&#8592; Session Cache</a></nav><div class="eyebrow">Sextant · Telemetry Hub</div><h1>Claude Login</h1></header>
<div class="card"><h2>Current Login</h2><p class="hint">Sextant reads Claude Quota with this Login and renews its access token itself. The Login itself still expires: sign in again before then. Requests to Claude don't use it.</p><dl id="login"></dl></div>
<div class="card"><h2>Sign in</h2>
<ol><li><button class="button" type="button" id="start">Start sign-in</button> <a id="authorize" href="#" target="_blank" rel="noopener noreferrer" hidden>Open Claude's sign-in page</a></li>
<li>Sign in with the Claude account Meridian uses, and copy the code Claude shows.</li>
<li><label for="code">Paste it here</label><input id="code" autocomplete="off" spellcheck="false" placeholder="code#state" disabled><button class="button" type="button" id="finish" disabled>Finish sign-in</button></li></ol>
<p class="hint">Signing in replaces the current Login. Never copy a Claude login from elsewhere: two holders of one Login invalidate each other.</p>
<div id="status" class="status" aria-live="polite"></div></div>
</main>
<script>
(()=>{"use strict";
async function call(path,method,body){const response=await fetch(path,{method,credentials:"same-origin",cache:"no-store",headers:{Accept:"application/json","Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)}),text=await response.text();let data=null;try{data=text?JSON.parse(text):null}catch{}if(!response.ok)throw new Error(data&&typeof data.error==="string"?data.error:(text.trim()||"HTTP "+response.status));return data}
function status(message,kind){const el=document.getElementById("status");el.textContent=message||"";el.className="status"+(kind?" "+kind:"")}
function fmtTime(iso){const parsed=new Date(iso);return isNaN(parsed)?String(iso):parsed.toLocaleString()}
function row(list,label,value,cls){const term=document.createElement("dt");term.textContent=label;const def=document.createElement("dd");def.textContent=value;if(cls)def.className=cls;list.append(term,def)}
function render(login){const list=document.getElementById("login");while(list.firstChild)list.removeChild(list.firstChild);if(!login.signed_in){row(list,"Login","none: Claude Quota is unavailable until you sign in","bad")}else{row(list,"Account",login.account||"\u2014");row(list,"Signed in",fmtTime(login.signed_in_at));row(list,"Expires",login.expires_at?fmtTime(login.expires_at):"unknown",login.warning?"warning":"");row(list,"Access token renewed",login.refreshed_at?fmtTime(login.refreshed_at):"not yet");row(list,"Access token expires",fmtTime(login.access_expires_at))}if(login.warning)row(list,"Warning",login.warning,"warning");row(list,"Last Quota poll",login.last_error?login.last_error:"ok",login.last_error?"bad":"")}
async function load(){try{render(await call("/claude/login/status","GET"))}catch(err){status(err.message,"error")}}
document.getElementById("start").addEventListener("click",async()=>{status("Starting\u2026");try{const data=await call("/claude/login/start","POST",{}),link=document.getElementById("authorize");link.href=data.authorize_url;link.hidden=false;document.getElementById("code").disabled=false;document.getElementById("finish").disabled=false;status("Open Claude's sign-in page, then paste the code it shows.")}catch(err){status(err.message,"error")}});
document.getElementById("finish").addEventListener("click",async()=>{const input=document.getElementById("code");status("Signing in\u2026");try{const login=await call("/claude/login/finish","POST",{code:input.value});input.value="";render(login);status(login.last_error?"Signed in, but the Quota poll failed: "+login.last_error:"Signed in. Claude Quota polled.",login.last_error?"error":"ok")}catch(err){status(err.message,"error")}});
load();
})();
</script>
</body>
</html>
`
