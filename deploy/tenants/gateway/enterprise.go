package main

import (
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

var controller = "http://admin:30885"
var authClient = &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// Accept no browser-supplied identity. The controller checks the opaque
// session against the selected authority and the current account generation.
func authorize(w http.ResponseWriter, r *http.Request, host string) bool {
	path := "/check"
	switch r.URL.Path {
	case "/api/web-auth":
		switch r.Method {
		case "GET":
			path = "/status"
		case "DELETE":
			path = "/logout"
		default:
			http.Error(w, "SSO required", 403)
			return false
		}
	case "/login":
		path = "/login"
	case "/__sso/theme.css":
		path = "/theme.css"
	case "/__sso/start", "/__sso/poll":
		if r.Method != "POST" {
			http.Error(w, "Invalid method", 405)
			return false
		}
		path = strings.TrimPrefix(r.URL.Path, "/__sso")
	}
	if (path == "/logout" || path == "/start" || path == "/poll") && r.Header.Get("Origin") != "https://"+host {
		http.Error(w, "Origin required", 403)
		return false
	}
	check, _ := http.NewRequestWithContext(r.Context(), "POST", controller+path, nil)
	check.Header.Set("X-Controller-Key", os.Getenv("PI_ENTERPRISE_KEY"))
	check.Header.Set("X-Workspace", host)
	if c, err := r.Cookie("__Host-pi_sso"); err == nil {
		check.Header.Set("X-Session", c.Value)
	}
	res, err := authClient.Do(check)
	if err != nil {
		http.Error(w, "SSO unavailable", 503)
		return false
	}
	defer res.Body.Close()
	if path != "/check" {
		for _, key := range []string{"Content-Type", "Content-Security-Policy", "Cache-Control", "Set-Cookie", "Location"} {
			if value := res.Header.Get(key); value != "" {
				w.Header().Set(key, value)
			}
		}
		w.WriteHeader(res.StatusCode)
		io.Copy(w, res.Body)
		return false
	}
	credential := res.Header.Get("X-Credential")
	if res.StatusCode == 204 && strings.HasPrefix(credential, "v1.") {
		r.Header.Del("Cookie")
		r.Header.Del("Authorization")
		r.AddCookie(&http.Cookie{Name: browserCookie, Value: credential})
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	if res.StatusCode >= 500 {
		http.Error(w, "SSO unavailable", 503)
	} else if r.Method == "GET" && !strings.HasPrefix(r.URL.Path, "/api/") {
		http.Redirect(w, r, "/login", 303)
	} else {
		http.Error(w, "SSO required", 401)
	}
	return false
}

// This listener is never published. It cannot forward to any SSO or admin path.
func models() http.Handler {
	target, _ := url.Parse(controller + "/v1/chat/completions")
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		endpoint := *target
		p.Out.URL = &endpoint
		p.Out.Host = target.Host
		p.Out.Header = make(http.Header)
		p.Out.Header.Set("X-Controller-Key", os.Getenv("PI_ENTERPRISE_KEY"))
		p.Out.Header.Set("Authorization", p.In.Header.Get("Authorization"))
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}
