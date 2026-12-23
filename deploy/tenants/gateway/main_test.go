package main

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBridgePeers(t *testing.T) {
	_, network, _ := net.ParseCIDR("172.19.0.0/16")
	handler := hostOnly(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }), []net.Addr{network})
	for peer, status := range map[string]int{"172.19.0.1:1234": 204, "172.19.0.3:1234": 403, "invalid": 403} {
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = peer
		req.Header.Set("X-Forwarded-For", "127.0.0.1")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s returned %d", peer, w.Code)
		}
	}
}

func TestPublicPort(t *testing.T) {
	const host = "alice.pi.liuhongtian.com:8443"
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host {
			t.Error("upstream lost port")
		}
		w.WriteHeader(204)
	}))
	defer backend.Close()
	handler := gateway(map[string]string{host: strings.TrimPrefix(backend.URL, "http://")})
	for _, tc := range []struct {
		authority, origin string
		status            int
	}{
		{host, "https://" + host, 204},
		{host, "https://alice.pi.liuhongtian.com", 403},
		{host + ":443", "", 421},
		{"alice.pi.liuhongtian.com", "", 421},
	} {
		req := httptest.NewRequest("POST", "/api/web-auth", nil)
		req.Host = tc.authority
		req.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != tc.status {
			t.Errorf("%s %s: %d", tc.authority, tc.origin, w.Code)
		}
	}
}

func TestRoutes(t *testing.T) {
	servers := map[string]string{}
	for _, user := range []string{"alice", "bob"} {
		backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Prerender-Revalidate") != "" {
				t.Error("internal revalidation header forwarded")
			}
			if r.Host != user+".pi.test" || r.Header.Get("X-Forwarded-Proto") != "https" || r.Header.Get("X-Pi-Desktop-Token") != "" || r.Header.Get("X-Pi-Relay-Mark") != "" {
				t.Error("untrusted headers")
			}
			if r.URL.Path == "/api/web-auth" {
				http.SetCookie(w, &http.Cookie{Name: upstreamCookie, Value: user, Domain: "pi.test"})
				return
			}
			if r.Header.Get("Cookie") != upstreamCookie+"="+user {
				w.WriteHeader(401)
				return
			}
			fmt.Fprint(w, user)
		}))
		defer backend.Close()
		servers[user+".pi.test"] = strings.TrimPrefix(backend.URL, "http://")
	}
	handler := gateway(servers)
	request := func(host, origin, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		r.Host = host
		r.Header.Set("Origin", origin)
		r.Header.Set("Cookie", browserCookie+"=alice; pi_web_session=bob")
		r.Header.Set("X-Pi-Desktop-Token", "unused")
		r.Header.Set("X-Prerender-Revalidate", "unused")
		r.Header.Set("X-Pi-Relay-Mark", "unused")
		r.Header.Set("X-Forwarded-Host", "bob.pi.test")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if request("bad.pi.test", "", "/").Code != 421 || request("bob.pi.test", "https://alice.pi.test", "/").Code != 403 {
		t.Fatal("unexpected host or origin allowed")
	}
	if request("bob.pi.test", "", "/api/sessions").Code != 401 {
		t.Fatal("cookie crossed tenants")
	}
	if request("alice.pi.test", "", "/api/sessions?user=bob").Body.String() != "alice" {
		t.Fatal("wrong tenant")
	}
	c := request("alice.pi.test", "", "/api/web-auth").Result().Cookies()[0]
	if c.Name != browserCookie || c.Domain != "" || c.Path != "/" || !c.Secure || !c.HttpOnly {
		t.Fatal("session cookie is not host bound")
	}
}

func TestStreaming(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: ready\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer backend.Close()
	proxy := httptest.NewServer(gateway(map[string]string{"alice.pi.test": strings.TrimPrefix(backend.URL, "http://")}))
	defer proxy.Close()
	req, _ := http.NewRequest("GET", proxy.URL+"/api/agent/id/events", nil)
	req.Host = "alice.pi.test"
	res, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if line, err := bufio.NewReader(res.Body).ReadString('\n'); err != nil || line != "data: ready\n" {
		t.Fatal("stream buffered")
	}
}
