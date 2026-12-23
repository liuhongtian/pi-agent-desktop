package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEnterpriseBoundaries(t *testing.T) {
	t.Setenv("PI_SSO", "1")
	t.Setenv("PI_ENTERPRISE_KEY", "controller-secret")
	old := controller
	defer func() { controller = old }()
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Controller-Key") != "controller-secret" {
			t.Error("missing key")
		}
		switch r.URL.Path {
		case "/check":
			if r.Header.Get("X-Session") != "session" || r.Header.Get("X-Workspace") != "alice.pi.test" {
				w.WriteHeader(401)
				return
			}
			w.Header().Set("X-Credential", "v1.internal")
			w.WriteHeader(204)
		case "/v1/chat/completions":
			if r.Header.Get("X-Workspace") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "Bearer model" {
				t.Error("model headers")
			}
			w.WriteHeader(200)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(403)
		}
	}))
	defer auth.Close()
	controller = auth.URL
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "pi_web_session=v1.internal" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected upstream credential")
		}
		w.Header().Set("Set-Cookie", "pi_web_session=private")
		w.WriteHeader(200)
	}))
	defer backend.Close()
	handler := gateway(map[string]string{"alice.pi.test": strings.TrimPrefix(backend.URL, "http://")})
	for _, test := range []struct {
		path, cookie string
		status       int
	}{
		{"/api/sessions", browserCookie + "=guess", 401},
		{"/api/web-auth", "", 403},
		{"/__sso/start", "", 403},
		{"/api/sessions", "__Host-pi_sso=session", 200},
	} {
		r := httptest.NewRequest("POST", test.path, nil)
		r.Host = "alice.pi.test"
		r.Header.Set("Cookie", test.cookie)
		r.Header.Set("Authorization", "Basic guess")
		r.Header.Set("X-Session", "session")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != test.status || w.Header().Get("Set-Cookie") != "" || w.Header().Get("X-Credential") != "" {
			t.Errorf("unexpected response %s %d", test.path, w.Code)
		}
	}
	model := models()
	for path, status := range map[string]int{"/v1/chat/completions": 200, "/check": 404, "/manage": 404} {
		r := httptest.NewRequest("POST", path, nil)
		r.Header.Set("Cookie", "private=1")
		r.Header.Set("X-Workspace", "bob.pi.test")
		r.Header.Set("Authorization", "Bearer model")
		w := httptest.NewRecorder()
		model.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("unexpected model status %d", w.Code)
		}
	}
}
