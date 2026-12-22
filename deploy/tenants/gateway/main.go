// One external HTTPS authority per account. Pi Web authenticates against the
// independent password inside the selected runtime. No Docker API in this process.
package main

import (
	"encoding/json"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

const browserCookie = "__Host-pi_web_session"
const upstreamCookie = "pi_web_session"

func gateway(routes map[string]string) http.Handler {
	proxies := map[string]*httputil.ReverseProxy{}
	for host, backend := range routes {
		target := &url.URL{Scheme: "http", Host: backend}
		proxies[host] = &httputil.ReverseProxy{
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(target)
				p.Out.Host = host
				p.SetXForwarded()
				p.Out.Header.Set("X-Forwarded-Proto", "https")
				for key := range p.Out.Header {
					lower := strings.ToLower(key)
					if strings.HasPrefix(lower, "x-pi-") || strings.HasPrefix(lower, "tailscale-") || strings.HasPrefix(lower, "x-middleware-") {
						p.Out.Header.Del(key)
					}
				}
				p.Out.Header.Del("Cookie")
				if cookie, err := p.In.Cookie(browserCookie); err == nil {
					p.Out.AddCookie(&http.Cookie{Name: upstreamCookie, Value: cookie.Value})
				}
			},
			ModifyResponse: func(res *http.Response) error {
				cookies := res.Cookies()
				res.Header.Del("Set-Cookie")
				for _, c := range cookies {
					if c.Name != upstreamCookie {
						continue
					}
					c.Name, c.Path, c.Domain = browserCookie, "/", ""
					c.Secure, c.HttpOnly, c.SameSite = true, true, http.SameSiteLaxMode
					res.Header.Add("Set-Cookie", c.String())
				}
				// Next may construct an absolute redirect using its internal HTTP origin.
				if loc, err := res.Location(); err == nil && (loc.Path == "/login" || loc.Path == "/") {
					res.Header.Set("Location", loc.RequestURI())
				}
				return nil
			},
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := strings.ToLower(strings.TrimSuffix(r.Host, ":443"))
		proxy := proxies[host]
		if proxy == nil || r.URL.IsAbs() || r.Method == http.MethodConnect {
			http.Error(w, "Unknown workspace", http.StatusMisdirectedRequest)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != "https://"+host {
			http.Error(w, "Invalid origin", http.StatusForbidden)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

// Docker Desktop may forward the published port on any attached interface.
// Refuse peers on the private bridges except Docker's host-side bridge address
// (first usable IPv4 on the automatically allocated networks). Never trust XFF.
func hostOnly(next http.Handler, addrs []net.Addr) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		if err != nil || ip == nil {
			http.Error(w, "Invalid peer", http.StatusForbidden)
			return
		}
		for _, addr := range addrs {
			subnet, ok := addr.(*net.IPNet)
			if !ok || !subnet.Contains(ip) {
				continue
			}
			base := subnet.IP.Mask(subnet.Mask).To4()
			if base != nil {
				base[3]++
				if base.Equal(ip) {
					continue
				}
			}
			http.Error(w, "Private network", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	var routes map[string]string
	if err := json.Unmarshal([]byte(os.Getenv("PI_ROUTES")), &routes); err != nil {
		log.Fatal(err)
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{Addr: "0.0.0.0:8080", Handler: hostOnly(gateway(routes), addrs), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}
	log.Fatal(server.ListenAndServe())
}
