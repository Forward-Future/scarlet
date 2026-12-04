package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

var serve = flag.String("serve", "", "write a local coordination server's address to this file and keep it running (native checks)")

func control(t *testing.T, sameUser, requireAuth bool) (string, *testcontrol.Server) {
	netns.SetEnabled(false)
	derp := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	c := &testcontrol.Server{DERPMap: derp, DNSConfig: &tailcfg.DNSConfig{Proxied: true}, MagicDNSDomain: "tail-scale.ts.net",
		AllNodesSameUser: sameUser, RequireAuth: requireAuth, AllOnline: true, Logf: logger.Discard}
	// A visit to the sign-in page signs in, standing in for Tailscale's own page.
	mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/auth/") {
			c.CompleteAuth(r.URL.Path)
			fmt.Fprintln(w, "Signed in. You can close this page.")
			return
		}
		c.ServeHTTP(w, r)
	})
	c.HTTPTestServer = httptest.NewUnstartedServer(mux)
	c.HTTPTestServer.Start()
	t.Cleanup(c.HTTPTestServer.Close)
	return c.HTTPTestServer.URL, c
}

// engine stands in for Scarlet's link server: it reports who called and what they sent.
func engine(t *testing.T) (string, chan string) {
	got := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got <- r.Header.Get("X-Scarlet-Net") + " " + r.Header.Get("X-Scarlet-Computer") + "|" + string(body)
		io.WriteString(w, "pong")
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://"), got
}

// call sends one request over a connection to another computer, as the engine's send() does.
func call(t *testing.T, conn net.Conn, header map[string]string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("POST", "http://scarlet/hello", strings.NewReader("ping"))
	for k, v := range header {
		req.Header.Set(k, v)
	}
	if err := req.Write(conn); err != nil {
		t.Fatal(err)
	}
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	res, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		return 0, err.Error()
	}
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func node(t *testing.T, url, name, forward string) *Node {
	n, err := Start(Config{Dir: filepath.Join(t.TempDir(), name), Hostname: name, Token: strings.Repeat("t", 32) + name,
		Forward: forward, ControlURL: url})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { n.Close() })
	return n
}

func running(t *testing.T, n *Node, peers int) Status {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for {
		st, err := n.Status(ctx)
		if err == nil && st.State == "Running" && len(st.Peers) >= peers {
			return st
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s never reached Running with %d peers: %+v %v", n.cfg.Hostname, peers, st, err)
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// Two Scarlets in one account reach each other, and the receiving engine learns which computer called.
func TestSameAccountLinks(t *testing.T) {
	url, _ := control(t, true, false)
	forwardA, gotA := engine(t)
	a := node(t, url, "scarlet-studio", forwardA)
	b := node(t, url, "scarlet-laptop", "127.0.0.1:1")
	node(t, url, "phone", "127.0.0.1:1") // Another device in the account is never listed.
	stA, stB := running(t, a, 1), running(t, b, 1)
	if len(stB.Peers) != 1 || stB.Peers[0].Name != "scarlet-studio" || !stB.Peers[0].Online || stB.Account == "" {
		t.Fatalf("laptop sees %+v", stB)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	conn, err := b.Dial(ctx, net.JoinHostPort(stB.Peers[0].IPs[0], fmt.Sprint(LinkPort)))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	// A caller can't pass itself off as another computer or supply the token.
	status, reply := call(t, conn, map[string]string{"X-Scarlet-Computer": "someone-else", "X-Scarlet-Net": "guess"})
	if status != 200 || reply != "pong" {
		t.Fatalf("reply %d %q", status, reply)
	}
	if line := <-gotA; line != a.cfg.Token+" "+stA.Peers[0].ID+"|ping" {
		t.Fatalf("engine got %q", line)
	}
	// A second request over the same persistent connection reuses it and still strips forged headers.
	status2, reply2 := call(t, conn, map[string]string{"X-Scarlet-Computer": "forged-2", "X-Scarlet-Net": "wrong"})
	if status2 != 200 || reply2 != "pong" {
		t.Fatalf("keep-alive reply %d %q", status2, reply2)
	}
	if line := <-gotA; line != a.cfg.Token+" "+stA.Peers[0].ID+"|ping" {
		t.Fatalf("engine got %q on reused conn", line)
	}
	if _, err := b.Dial(ctx, "8.8.8.8:43872"); err == nil {
		t.Fatal("dialled outside the account")
	}
}

// A Scarlet in someone else's account is neither listed nor let in.
func TestOtherAccountRefused(t *testing.T) {
	url, _ := control(t, false, false)
	forwardA, gotA := engine(t)
	a := node(t, url, "scarlet-studio", forwardA)
	b := node(t, url, "scarlet-laptop", "127.0.0.1:1")
	stA := running(t, a, 0)
	if st := running(t, b, 0); len(st.Peers) != 0 {
		t.Fatalf("listed another account's computer: %+v", st.Peers)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	// Straight through tsnet, past Dial's own check: the receiving side refuses it too.
	conn, err := b.srv.Dial(ctx, "tcp", net.JoinHostPort(stA.Self.IPs[0], fmt.Sprint(LinkPort)))
	if err == nil {
		if status, reply := call(t, conn, nil); status != http.StatusForbidden {
			t.Fatalf("got %d %q", status, reply)
		}
		conn.Close()
	}
	select {
	case line := <-gotA:
		t.Fatalf("engine was reached: %q", line)
	case <-time.After(time.Second):
	}
}

// Sign-in hands back a page to open, and the node runs once it is visited.
func TestLogin(t *testing.T) {
	url, _ := control(t, true, true)
	a := node(t, url, "scarlet-studio", "127.0.0.1:1")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	st, err := a.Login(ctx)
	if err != nil || !strings.Contains(st.AuthURL, "/auth/") {
		t.Fatalf("login: %+v %v", st, err)
	}
	if res, err := http.Get(st.AuthURL); err != nil || res.StatusCode != 200 {
		t.Fatalf("visit: %v", err)
	}
	if st := running(t, a, 0); st.Account == "" {
		t.Fatalf("no account after sign-in: %+v", st)
	}
	if st, err := a.Logout(ctx); err != nil || st.State == "Running" {
		t.Fatalf("logout: %+v %v", st, err)
	}
}

// Non-loopback coordination server URLs are rejected so env injection cannot redirect a user's tailnet identity.
func TestControlURLMustBeLoopback(t *testing.T) {
	for _, ok := range []string{"", "http://127.0.0.1:12345", "http://[::1]:12345", "https://localhost:8443"} {
		if err := validateControlURL(ok); err != nil {
			t.Fatalf("expected %q to be allowed, got %v", ok, err)
		}
	}
	for _, bad := range []string{"https://evil.example", "http://100.64.0.1:8080", "file:///etc/passwd", "not-a-url"} {
		if err := validateControlURL(bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
	if _, err := Start(Config{Dir: t.TempDir(), Hostname: "scarlet-test", Token: strings.Repeat("t", 32), Forward: "127.0.0.1:1", ControlURL: "https://evil.example"}); err == nil {
		t.Fatal("Start accepted non-loopback ControlURL")
	}
}

func TestPeerRoute(t *testing.T) {
	cases := []struct {
		name      string
		peer      *ipnstate.PeerStatus
		wantRoute string
		wantRelay string
	}{
		{"nil", nil, "", ""},
		{"idle with home relay only", &ipnstate.PeerStatus{Relay: "sfo", Active: false}, "", ""},
		{"private ipv4 lan", &ipnstate.PeerStatus{CurAddr: "192.168.1.42:41641", Relay: "sfo", Active: true}, "local", ""},
		{"ipv4-mapped ipv6 lan", &ipnstate.PeerStatus{CurAddr: "[::ffff:10.0.0.8]:41641", Active: true}, "local", ""},
		{"ipv6 ula lan", &ipnstate.PeerStatus{CurAddr: "[fd12:3456::1]:41641", Active: true}, "local", ""},
		{"public ipv4 direct", &ipnstate.PeerStatus{CurAddr: "203.0.113.9:41641", Relay: "sfo", Active: true}, "direct", ""},
		{"active derp relay", &ipnstate.PeerStatus{Relay: "sfo", Active: true}, "relay", "sfo"},
		{"peer relay", &ipnstate.PeerStatus{PeerRelay: "198.51.100.2:41641:vni:1", Active: true}, "relay", ""},
	}
	for _, tc := range cases {
		route, relay := peerRoute(tc.peer)
		if route != tc.wantRoute || relay != tc.wantRelay {
			t.Errorf("%s: got (%q, %q), want (%q, %q)", tc.name, route, relay, tc.wantRoute, tc.wantRelay)
		}
	}
}

// go test -run TestServe -timeout 0 -args -serve <file>: a coordination server for checking Scarlet by hand.
func TestServe(t *testing.T) {
	if *serve == "" {
		t.Skip("only with -serve")
	}
	url, _ := control(t, true, true)
	data, _ := json.Marshal(map[string]string{"controlURL": url})
	if err := os.WriteFile(*serve, data, 0o600); err != nil {
		t.Fatal(err)
	}
	select {}
}
