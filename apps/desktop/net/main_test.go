package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
	"tailscale.com/types/views"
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

func nodeWithConfig(t *testing.T, url, name, forward string, allowTailnetPeers bool) *Node {
	n, err := Start(Config{
		Dir:               filepath.Join(t.TempDir(), name),
		Hostname:          name,
		Token:             strings.Repeat("t", 32) + name,
		Forward:           forward,
		ControlURL:        url,
		AllowTailnetPeers: allowTailnetPeers,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { n.Close() })
	return n
}

func node(t *testing.T, url, name, forward string) *Node {
	return nodeWithConfig(t, url, name, forward, false)
}

func findControlNode(t *testing.T, c *testcontrol.Server, stableID string) *tailcfg.Node {
	t.Helper()
	for _, n := range c.AllNodes() {
		if string(n.StableID) == stableID {
			return n.Clone()
		}
	}
	t.Fatalf("node %q not found in testcontrol", stableID)
	return nil
}

func waitForStatus(t *testing.T, n *Node, desc string, pred func(*ipnstate.Status) bool) *ipnstate.Status {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for {
		st, err := n.lc.Status(ctx)
		if err == nil && pred(st) {
			return st
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s never satisfied %s: %+v %v", n.cfg.Hostname, desc, st, err)
		case <-time.After(50 * time.Millisecond):
		}
	}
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
// A tagged Scarlet node in the same tailnet with a different owner stays hidden and refused under the default policy.
func TestSameAccountLinks(t *testing.T) {
	url, c := control(t, true, false)
	forwardA, gotA := engine(t)
	a := node(t, url, "scarlet-studio", forwardA)
	b := node(t, url, "scarlet-laptop", "127.0.0.1:1")
	tagged := node(t, url, "scarlet-tagged", "127.0.0.1:1")
	node(t, url, "phone", "127.0.0.1:1") // Another device in the account is never listed.

	stTagged := running(t, tagged, 0)
	taggedCtrl := findControlNode(t, c, stTagged.Self.ID)
	taggedCtrl.Tags = []string{"tag:scarlet"}
	taggedCtrl.User = 999 // Tagged nodes run under a separate owner identity (e.g. tagged-devices).
	c.UpdateNode(taggedCtrl)
	waitForStatus(t, a, "tagged peer owner updated", func(st *ipnstate.Status) bool {
		for _, p := range st.Peer {
			if string(p.ID) == stTagged.Self.ID && p.UserID == 999 && p.IsTagged() {
				return true
			}
		}
		return false
	})

	stA, stB := running(t, a, 1), running(t, b, 1)
	if len(stA.Peers) != 1 || stA.Peers[0].Name != "scarlet-laptop" {
		t.Fatalf("studio sees %+v", stA.Peers)
	}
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
	// Default receiver refuses the tagged differently owned peer even if it dials directly over tsnet.
	if taggedConn, err := tagged.srv.Dial(ctx, "tcp", net.JoinHostPort(stA.Self.IPs[0], fmt.Sprint(LinkPort))); err == nil {
		if status, reply := call(t, taggedConn, nil); status != http.StatusForbidden {
			t.Fatalf("tagged caller got %d %q", status, reply)
		}
		taggedConn.Close()
	}
	select {
	case line := <-gotA:
		t.Fatalf("engine was reached by tagged peer: %q", line)
	case <-time.After(300 * time.Millisecond):
	}
}

// A Scarlet in someone else's account (including tagged nodes) is neither listed nor let in by default,
// even when the differently owned caller opts in.
func TestOtherAccountRefused(t *testing.T) {
	url, c := control(t, false, false)
	forwardA, gotA := engine(t)
	a := node(t, url, "scarlet-studio", forwardA)
	b := node(t, url, "scarlet-laptop", "127.0.0.1:1")
	optedInCaller := nodeWithConfig(t, url, "scarlet-tagged", "127.0.0.1:1", true)

	stA := running(t, a, 0)
	stB := running(t, b, 0)
	stOpted := running(t, optedInCaller, 0)
	for _, id := range []string{stA.Self.ID, stB.Self.ID, stOpted.Self.ID} {
		n := findControlNode(t, c, id)
		n.Tags = []string{"tag:scarlet"}
		if id == stOpted.Self.ID {
			n.User = 0
		}
		c.UpdateNode(n)
	}
	waitForStatus(t, a, "sees tagged caller with no owner", func(st *ipnstate.Status) bool {
		for _, p := range st.Peer {
			if string(p.ID) == stOpted.Self.ID && p.IsTagged() && p.UserID == 0 {
				return true
			}
		}
		return false
	})
	waitForStatus(t, optedInCaller, "sees tagged studio peer", func(st *ipnstate.Status) bool {
		for _, p := range st.Peer {
			if string(p.ID) == stA.Self.ID && p.IsTagged() {
				return true
			}
		}
		return false
	})

	if st := running(t, b, 0); len(st.Peers) != 0 {
		t.Fatalf("listed another account's computer: %+v", st.Peers)
	}
	if st := running(t, a, 0); len(st.Peers) != 0 {
		t.Fatalf("default receiver listed differently owned computers: %+v", st.Peers)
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
	// Opted-in caller discovers the default receiver, dials it, and is still refused by the default receiver.
	stOpted = running(t, optedInCaller, 2)
	changeAccess(t, optedInCaller, "approve", stA.Self.ID)
	var studioIP string
	for _, p := range stOpted.Peers {
		if p.ID == stA.Self.ID && len(p.IPs) > 0 {
			studioIP = p.IPs[0]
			break
		}
	}
	if studioIP == "" {
		t.Fatalf("opted-in caller did not discover studio: %+v", stOpted.Peers)
	}
	optConn, err := optedInCaller.Dial(ctx, net.JoinHostPort(studioIP, fmt.Sprint(LinkPort)))
	if err != nil {
		t.Fatalf("opted-in caller failed to dial studio: %v", err)
	}
	if status, reply := call(t, optConn, nil); status != http.StatusForbidden {
		t.Fatalf("default receiver allowed opted-in caller: %d %q", status, reply)
	}
	optConn.Close()
	select {
	case line := <-gotA:
		t.Fatalf("engine was reached: %q", line)
	case <-time.After(500 * time.Millisecond):
	}
}

// Opted-in tagged Scarlet nodes in the same tailnet discover each other and forward requests when a grant permits it.
func TestOptInTaggedTailnetPeers(t *testing.T) {
	url, c := control(t, false, false)
	forwardA, gotA := engine(t)
	forwardB, gotB := engine(t)
	a := nodeWithConfig(t, url, "scarlet-studio", forwardA, true)
	b := nodeWithConfig(t, url, "scarlet-laptop", forwardB, true)
	nodeWithConfig(t, url, "phone", "127.0.0.1:1", true) // Non-Scarlet hostnames stay excluded.

	stA := running(t, a, 1)
	stB := running(t, b, 1)

	nodeA := findControlNode(t, c, stA.Self.ID)
	nodeA.Tags = []string{"tag:scarlet"}
	nodeA.User = 0 // Tagged node without a human user owner still works in opt-in mode.
	c.UpdateNode(nodeA)

	nodeB := findControlNode(t, c, stB.Self.ID)
	nodeB.Tags = []string{"tag:scarlet"}
	c.UpdateNode(nodeB)

	waitForStatus(t, a, "self tagged with zero owner and peer tagged", func(st *ipnstate.Status) bool {
		if st.Self == nil || st.Self.UserID != 0 || !st.Self.IsTagged() {
			return false
		}
		for _, p := range st.Peer {
			if string(p.ID) == stB.Self.ID && p.IsTagged() {
				return true
			}
		}
		return false
	})
	waitForStatus(t, b, "sees tagged studio peer", func(st *ipnstate.Status) bool {
		for _, p := range st.Peer {
			if string(p.ID) == stA.Self.ID && p.UserID == 0 && p.IsTagged() {
				return true
			}
		}
		return false
	})

	// Explicitly grant TCP traffic on LinkPort from laptop to studio.
	aGrant := []tailcfg.FilterRule{{
		SrcIPs: []string{stB.Self.IPs[0] + "/32"},
		DstPorts: []tailcfg.NetPortRange{{
			IP:    "*",
			Ports: tailcfg.PortRange{First: LinkPort, Last: LinkPort},
		}},
	}}
	if !c.AddRawMapResponse(nodeA.Key, &tailcfg.MapResponse{
		PacketFilter: aGrant,
		DNSConfig:    &tailcfg.DNSConfig{Proxied: true, CertDomains: []string{"grant-allowed.test"}},
	}) {
		t.Fatal("failed to deliver grant map response to studio")
	}
	waitForStatus(t, a, "grant map response applied", func(st *ipnstate.Status) bool {
		return slices.Contains(st.CertDomains, "grant-allowed.test")
	})

	stA = running(t, a, 1)
	stB = running(t, b, 1)
	if len(stA.Peers) != 1 || stA.Peers[0].Name != "scarlet-laptop" {
		t.Fatalf("studio sees %+v", stA.Peers)
	}
	if len(stB.Peers) != 1 || stB.Peers[0].Name != "scarlet-studio" {
		t.Fatalf("laptop sees %+v", stB.Peers)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	changeAccess(t, a, "approve", stB.Self.ID)
	changeAccess(t, b, "approve", stA.Self.ID)
	// Exercise both directions. In particular the zero-owner node must be able to initiate a call.
	for _, tc := range []struct {
		from, to *Node
		status   Status
		got      chan string
	}{
		{b, a, stB, gotA},
		{a, b, stA, gotB},
	} {
		conn, err := tc.from.Dial(ctx, net.JoinHostPort(tc.status.Peers[0].IPs[0], fmt.Sprint(LinkPort)))
		if err != nil {
			t.Fatalf("%s dial failed: %v", tc.from.cfg.Hostname, err)
		}
		status, reply := call(t, conn, map[string]string{"X-Scarlet-Computer": "forged", "X-Scarlet-Net": "wrong"})
		conn.Close()
		if status != http.StatusOK || reply != "pong" {
			t.Fatalf("%s got %d %q", tc.from.cfg.Hostname, status, reply)
		}
		if line := <-tc.got; line != tc.to.cfg.Token+" "+tc.status.Self.ID+"|ping" {
			t.Fatalf("engine got %q", line)
		}
	}
}

// Even when both tagged nodes opt in, a Tailscale grant denying LinkPort prevents the request from reaching the engine.
func TestOptInDeniedGrantRefused(t *testing.T) {
	url, c := control(t, false, false)
	forwardA, gotA := engine(t)
	a := nodeWithConfig(t, url, "scarlet-studio", forwardA, true)
	b := nodeWithConfig(t, url, "scarlet-laptop", "127.0.0.1:1", true)

	stA := running(t, a, 1)
	stB := running(t, b, 1)
	nodeA := findControlNode(t, c, stA.Self.ID)
	nodeA.Tags = []string{"tag:scarlet"}
	c.UpdateNode(nodeA)
	nodeB := findControlNode(t, c, stB.Self.ID)
	nodeB.Tags = []string{"tag:scarlet"}
	nodeB.User = 0
	c.UpdateNode(nodeB)
	waitForStatus(t, a, "sees zero-owner caller before grant is denied", func(st *ipnstate.Status) bool {
		p := st.Peer[nodeB.Key]
		return p != nil && p.IsTagged() && p.UserID == 0
	})

	changeAccess(t, a, "approve", stB.Self.ID)
	changeAccess(t, b, "approve", stA.Self.ID)
	// Replace studio's packet filter with a grant that does not permit LinkPort from laptop.
	denyRules := []tailcfg.FilterRule{{
		SrcIPs: []string{"100.127.255.254/32"},
		DstPorts: []tailcfg.NetPortRange{{
			IP:    "*",
			Ports: tailcfg.PortRange{First: 9999, Last: 9999},
		}},
	}}
	if !c.AddRawMapResponse(nodeA.Key, &tailcfg.MapResponse{
		PacketFilter: denyRules,
		DNSConfig:    &tailcfg.DNSConfig{Proxied: true, CertDomains: []string{"grant-denied.test"}},
	}) {
		t.Fatal("failed to deliver denied grant map response")
	}
	waitForStatus(t, a, "denied grant applied", func(st *ipnstate.Status) bool {
		return slices.Contains(st.CertDomains, "grant-denied.test")
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, err := b.Dial(ctx, net.JoinHostPort(stB.Peers[0].IPs[0], fmt.Sprint(LinkPort)))
	if err == nil {
		status, reply := call(t, conn, nil)
		conn.Close()
		if status == http.StatusOK {
			t.Fatalf("request succeeded despite denied grant: %d %q", status, reply)
		}
	}
	select {
	case line := <-gotA:
		t.Fatalf("engine was reached despite denied grant: %q", line)
	case <-time.After(300 * time.Millisecond):
	}
}

// Externally shared Scarlet peers from another tailnet stay excluded from discovery and refused on incoming requests,
// even when opt-in tailnet peer mode is enabled.
func TestOptInExternalSharedPeerRefused(t *testing.T) {
	url, c := control(t, false, false)
	forwardA, gotA := engine(t)
	a := nodeWithConfig(t, url, "scarlet-studio", forwardA, true)
	ext := nodeWithConfig(t, url, "scarlet-external", "127.0.0.1:1", true)

	stA := running(t, a, 1)
	stExt := running(t, ext, 1)
	extCtrl := findControlNode(t, c, stExt.Self.ID)
	extCtrl.Name = "scarlet-external.other-tailnet.ts.net."
	extCtrl.Sharer = 777
	c.UpdateNode(extCtrl)

	waitForStatus(t, a, "external peer DNSName updated", func(st *ipnstate.Status) bool {
		for _, p := range st.Peer {
			if string(p.ID) == stExt.Self.ID && p.DNSName == "scarlet-external.other-tailnet.ts.net." && p.AltSharerUserID == 777 {
				return true
			}
		}
		return false
	})

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	a.clearCaches()
	st, err := a.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Peers) != 0 {
		t.Fatalf("external shared peer was listed: %+v", st.Peers)
	}
	if _, err := a.Dial(ctx, net.JoinHostPort(stExt.Self.IPs[0], fmt.Sprint(LinkPort))); err == nil {
		t.Fatal("dialled external shared peer")
	}
	if conn, err := ext.srv.Dial(ctx, "tcp", net.JoinHostPort(stA.Self.IPs[0], fmt.Sprint(LinkPort))); err == nil {
		if status, reply := call(t, conn, nil); status != http.StatusForbidden {
			t.Fatalf("external shared peer got %d %q", status, reply)
		}
		conn.Close()
	}
	select {
	case line := <-gotA:
		t.Fatalf("engine was reached by external shared peer: %q", line)
	case <-time.After(300 * time.Millisecond):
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

// The engine links a removed computer again once somebody signs in to the account there, and only its key shows that.
func TestStatusReportsKeys(t *testing.T) {
	pub := key.NewNode().Public()
	peer := &ipnstate.PeerStatus{ID: "PEER", HostName: "scarlet-other", UserID: 7, PublicKey: pub}
	st := &ipnstate.Status{BackendState: "Running", Self: &ipnstate.PeerStatus{ID: "SELF", UserID: 7}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{pub: peer}}
	out, err := newTestNode(false, &fakeLocalClient{status: st}).Status(context.Background())
	if err != nil || len(out.Peers) != 1 || out.Peers[0].Key != pub.String() {
		t.Fatalf("status %+v, %v", out, err)
	}
}

type fakeLocalClient struct {
	status       *ipnstate.Status
	statusErr    error
	withoutPeers *ipnstate.Status
	who          *apitype.WhoIsResponse
	whoErr       error
	byKey        *apitype.WhoIsResponse
	keyErr       error
}

func (f *fakeLocalClient) Status(context.Context) (*ipnstate.Status, error) {
	return f.status, f.statusErr
}

func (f *fakeLocalClient) StatusWithoutPeers(context.Context) (*ipnstate.Status, error) {
	if f.withoutPeers != nil {
		return f.withoutPeers, f.statusErr
	}
	return f.status, f.statusErr
}

func (f *fakeLocalClient) StartLoginInteractive(context.Context) error { return nil }
func (f *fakeLocalClient) Logout(context.Context) error                { return nil }
func (f *fakeLocalClient) WhoIs(context.Context, string) (*apitype.WhoIsResponse, error) {
	return f.who, f.whoErr
}

func (f *fakeLocalClient) WhoIsNodeKey(context.Context, key.NodePublic) (*apitype.WhoIsResponse, error) {
	return f.byKey, f.keyErr
}

func newTestNode(allowTailnetPeers bool, lc localClient) *Node {
	return &Node{
		cfg:        Config{Hostname: "scarlet-studio", Token: strings.Repeat("t", 32), AllowTailnetPeers: allowTailnetPeers},
		lc:         lc,
		allowedIPs: map[string]struct{}{},
		whoCache:   map[string]whoEntry{},
	}
}

// Unset and malformed SCARLET_NET_ALLOW_TAILNET_PEERS values must retain the default owner checks.
func TestAllowTailnetPeersOptionParsing(t *testing.T) {
	if !parseAllowTailnetPeers("1") {
		t.Fatal(`parseAllowTailnetPeers("1") = false, want true`)
	}
	malformed := []string{"", "0", "true", "TRUE", "yes", "on", " 1", "1 ", "1\n", "2", "1,1"}
	for _, raw := range malformed {
		if parseAllowTailnetPeers(raw) {
			t.Errorf("parseAllowTailnetPeers(%q) = true, want false", raw)
		}
		peerKey := key.NewNode().Public()
		lc := &fakeLocalClient{
			status: &ipnstate.Status{
				BackendState:   "Running",
				CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSSuffix: "tail-scale.ts.net"},
				Self: &ipnstate.PeerStatus{
					ID:           "SELF1",
					HostName:     "scarlet-studio",
					DNSName:      "scarlet-studio.tail-scale.ts.net.",
					UserID:       10,
					TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")},
				},
				Peer: map[key.NodePublic]*ipnstate.PeerStatus{
					peerKey: {
						ID:           "PEER1",
						HostName:     "scarlet-tagged",
						DNSName:      "scarlet-tagged.tail-scale.ts.net.",
						UserID:       20,
						TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.2")},
						Online:       true,
					},
				},
			},
			who: &apitype.WhoIsResponse{
				Node: &tailcfg.Node{
					StableID: "PEER1",
					Name:     "scarlet-tagged.tail-scale.ts.net.",
					User:     20,
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-tagged"}).View(),
				},
			},
		}
		n := newTestNode(parseAllowTailnetPeers(raw), lc)
		st, err := n.Status(context.Background())
		if err != nil {
			t.Fatalf("%q: Status error: %v", raw, err)
		}
		if len(st.Peers) != 0 {
			t.Errorf("%q: Status listed differently owned peer: %+v", raw, st.Peers)
		}
		if id, ok := n.authorizeRemote(context.Background(), "100.64.0.2:12345"); ok || id != "" {
			t.Errorf("%q: authorizeRemote allowed differently owned peer: %q %v", raw, id, ok)
		}
	}
}

func TestTaggedCallerRequiresVerifiedIdentity(t *testing.T) {
	ip := netip.MustParseAddr("100.64.0.2")
	pub := key.NewNode().Public()
	tags := views.SliceOf([]string{"tag:scarlet"})
	for _, tc := range []struct {
		name   string
		change func(*fakeLocalClient, *ipnstate.PeerStatus, *tailcfg.Node)
	}{
		{"address lookup unavailable", func(lc *fakeLocalClient, _ *ipnstate.PeerStatus, _ *tailcfg.Node) { lc.whoErr = errors.New("offline") }},
		{"missing from network map", func(_ *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) { p.InNetworkMap = false }},
		{"unmatched address", func(_ *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) { p.TailscaleIPs = nil }},
		{"ambiguous address", func(lc *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) {
			other := *p
			other.PublicKey = key.NewNode().Public()
			lc.status.Peer[other.PublicKey] = &other
		}},
		{"ordinary user", func(_ *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) { p.UserID = 10 }},
		{"untagged peer", func(_ *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) { p.Tags = nil }},
		{"shared peer", func(_ *fakeLocalClient, p *ipnstate.PeerStatus, _ *tailcfg.Node) { p.ShareeNode = true }},
		{"key lookup failed", func(lc *fakeLocalClient, _ *ipnstate.PeerStatus, _ *tailcfg.Node) { lc.keyErr = local.ErrPeerNotFound }},
		{"wrong key", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) { n.Key = key.NewNode().Public() }},
		{"different identity", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) { n.StableID = "OTHER" }},
		{"route only", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) {
			n.Addresses = []netip.Prefix{netip.PrefixFrom(ip, 24)}
		}},
		{"no longer tagged", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) { n.Tags = nil }},
		{"now shared", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) { n.Sharer = 99 }},
		{"now expired", func(_ *fakeLocalClient, _ *ipnstate.PeerStatus, n *tailcfg.Node) { n.Expired = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &ipnstate.PeerStatus{
				ID: "TAGGED", HostName: "scarlet-studio", DNSName: "scarlet-studio.example.ts.net.",
				PublicKey: pub, InNetworkMap: true, Tags: &tags, TailscaleIPs: []netip.Addr{ip},
			}
			node := &tailcfg.Node{
				StableID: p.ID, Name: p.DNSName, Hostinfo: (&tailcfg.Hostinfo{Hostname: p.HostName}).View(),
				Key: pub, Tags: tags.AsSlice(), Addresses: []netip.Prefix{netip.PrefixFrom(ip, 32)},
			}
			lc := &fakeLocalClient{
				status: &ipnstate.Status{
					BackendState: "Running", MagicDNSSuffix: "example.ts.net", Self: &ipnstate.PeerStatus{ID: "SELF1", UserID: 42},
					Peer: map[key.NodePublic]*ipnstate.PeerStatus{pub: p},
				},
				whoErr: local.ErrPeerNotFound, byKey: &apitype.WhoIsResponse{Node: node},
			}
			check := func(optIn, want bool) {
				t.Helper()
				n := newTestNode(optIn, lc)
				n.approved = approvals{Self: "SELF1", Tailnet: "example.ts.net", Peers: map[string]string{"TAGGED": "scarlet-studio"}}
				id, ok := n.authorizeRemote(context.Background(), "100.64.0.2:1234")
				if ok != want || (ok && id != "TAGGED") {
					t.Fatalf("authorized %q, %v, want allowed=%v", id, ok, want)
				}
			}
			check(false, false)
			check(true, true)
			tc.change(lc, p, node)
			check(true, false)
		})
	}
}

// Policy edge cases in Status and incoming WhoIs: zero local owner, external shared peers, preserved checks, and failed WhoIs.
func TestPeerPolicyAndFailedWhoIs(t *testing.T) {
	ctx := context.Background()
	past := time.Now().Add(-time.Minute)
	future := time.Now().Add(time.Hour)

	baseSelf := func(userID tailcfg.UserID, suffix string) *ipnstate.Status {
		st := &ipnstate.Status{
			BackendState: "Running",
			Self: &ipnstate.PeerStatus{
				ID:           "SELF1",
				HostName:     "scarlet-studio",
				DNSName:      "scarlet-studio." + suffix + ".",
				UserID:       userID,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")},
			},
			Peer: map[key.NodePublic]*ipnstate.PeerStatus{},
		}
		if suffix != "" {
			st.CurrentTailnet = &ipnstate.TailnetStatus{MagicDNSSuffix: suffix}
			st.MagicDNSSuffix = suffix
		} else {
			st.Self.DNSName = ""
		}
		return st
	}

	t.Run("zero local owner rejected by default and allowed when opted in", func(t *testing.T) {
		pk := key.NewNode().Public()
		st := baseSelf(0, "tail-scale.ts.net")
		st.Peer[pk] = &ipnstate.PeerStatus{
			ID:           "PEER1",
			HostName:     "scarlet-laptop",
			DNSName:      "scarlet-laptop.tail-scale.ts.net.",
			UserID:       0,
			TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.2")},
			Online:       true,
		}
		lc := &fakeLocalClient{
			status: st,
			who: &apitype.WhoIsResponse{
				Node: &tailcfg.Node{
					StableID:  "PEER1",
					Name:      "scarlet-laptop.tail-scale.ts.net.",
					User:      0,
					KeyExpiry: future,
					Hostinfo:  (&tailcfg.Hostinfo{Hostname: "scarlet-laptop"}).View(),
				},
			},
		}

		defNode := newTestNode(false, lc)
		gotDef, err := defNode.Status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if gotDef.Self != nil || len(gotDef.Peers) != 0 {
			t.Fatalf("default mode accepted zero local owner: %+v", gotDef)
		}
		if _, ok := defNode.authorizeRemote(ctx, "100.64.0.2:1000"); ok {
			t.Fatal("default mode authorizeRemote accepted zero local owner")
		}

		optNode := newTestNode(true, lc)
		gotOpt, err := optNode.Status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if gotOpt.Self == nil || len(gotOpt.Peers) != 1 || gotOpt.Peers[0].ID != "PEER1" {
			t.Fatalf("opt-in mode did not accept zero local owner: %+v", gotOpt)
		}
		if gotOpt.Peers[0].Approved || !gotOpt.Peers[0].RequiresApproval {
			t.Fatal("zero-owner nodes should need explicit approval")
		}
		if _, ok := optNode.authorizeRemote(ctx, "100.64.0.2:1000"); ok {
			t.Fatal("accepted a zero-owner caller without approval")
		}
		optNode.approved = approvals{Self: "SELF1", Tailnet: "tail-scale.ts.net", Peers: map[string]string{"PEER1": "scarlet-laptop"}}
		if id, ok := optNode.authorizeRemote(ctx, "100.64.0.2:1000"); !ok || id != "PEER1" {
			t.Fatalf("opt-in authorizeRemote = (%q, %v), want (PEER1, true)", id, ok)
		}
	})

	t.Run("opt-in rejects external shared peers and preserves scarlet checks", func(t *testing.T) {
		cases := []struct {
			name   string
			suffix string
			peer   *ipnstate.PeerStatus
			node   *tailcfg.Node
		}{
			{
				name:   "different tailnet suffix",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "EXT1", HostName: "scarlet-ext", DNSName: "scarlet-ext.other-tailnet.ts.net.", UserID: 20, Online: true,
				},
				node: &tailcfg.Node{
					StableID: "EXT1", Name: "scarlet-ext.other-tailnet.ts.net.", User: 20,
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-ext"}).View(),
				},
			},
			{
				name:   "sharee node",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "SHAREE1", HostName: "scarlet-sharee", DNSName: "scarlet-sharee.tail-scale.ts.net.", ShareeNode: true, Online: true,
				},
				node: &tailcfg.Node{
					StableID: "SHAREE1", Name: "scarlet-sharee.tail-scale.ts.net.",
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-sharee", ShareeNode: true}).View(),
				},
			},
			{
				name:   "alt sharer set",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "SHARER1", HostName: "scarlet-shared", DNSName: "scarlet-shared.tail-scale.ts.net.", AltSharerUserID: 99, Online: true,
				},
				node: &tailcfg.Node{
					StableID: "SHARER1", Name: "scarlet-shared.tail-scale.ts.net.", Sharer: 99,
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-shared"}).View(),
				},
			},
			{
				name:   "missing local tailnet suffix fails closed",
				suffix: "",
				peer: &ipnstate.PeerStatus{
					ID: "NOSUF1", HostName: "scarlet-laptop", DNSName: "scarlet-laptop.tail-scale.ts.net.", Online: true,
				},
				node: &tailcfg.Node{
					StableID: "NOSUF1", Name: "scarlet-laptop.tail-scale.ts.net.",
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-laptop"}).View(),
				},
			},
			{
				name:   "nested subdomain spoof rejected",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "SUB1", HostName: "scarlet-sub", DNSName: "scarlet-sub.other.tail-scale.ts.net.", Online: true,
				},
				node: &tailcfg.Node{
					StableID: "SUB1", Name: "scarlet-sub.other.tail-scale.ts.net.",
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-sub"}).View(),
				},
			},
			{
				name:   "non-scarlet hostname rejected",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "PHONE1", HostName: "phone", DNSName: "phone.tail-scale.ts.net.", Online: true,
				},
				node: &tailcfg.Node{
					StableID: "PHONE1", Name: "phone.tail-scale.ts.net.",
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "phone"}).View(),
				},
			},
			{
				name:   "expired peer rejected",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "EXP1", HostName: "scarlet-old", DNSName: "scarlet-old.tail-scale.ts.net.", Expired: true, KeyExpiry: &past, Online: true,
				},
				node: &tailcfg.Node{
					StableID: "EXP1", Name: "scarlet-old.tail-scale.ts.net.", Expired: true, KeyExpiry: past,
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-old"}).View(),
				},
			},
			{
				name:   "missing stable id rejected",
				suffix: "tail-scale.ts.net",
				peer: &ipnstate.PeerStatus{
					ID: "", HostName: "scarlet-noid", DNSName: "scarlet-noid.tail-scale.ts.net.", Online: true,
				},
				node: &tailcfg.Node{
					StableID: "", Name: "scarlet-noid.tail-scale.ts.net.",
					Hostinfo: (&tailcfg.Hostinfo{Hostname: "scarlet-noid"}).View(),
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				st := baseSelf(10, tc.suffix)
				st.Peer[key.NewNode().Public()] = tc.peer
				lc := &fakeLocalClient{
					status: st,
					who:    &apitype.WhoIsResponse{Node: tc.node},
				}
				n := newTestNode(true, lc)
				got, err := n.Status(ctx)
				if err != nil {
					t.Fatal(err)
				}
				if len(got.Peers) != 0 {
					t.Errorf("Status listed rejected peer: %+v", got.Peers)
				}
				if id, ok := n.authorizeRemote(ctx, "100.64.0.9:1000"); ok || id != "" {
					t.Errorf("authorizeRemote allowed rejected peer: %q %v", id, ok)
				}
			})
		}
	})

	t.Run("failed WhoIs lookup refuses request in both modes", func(t *testing.T) {
		for _, allowTailnet := range []bool{false, true} {
			lc := &fakeLocalClient{
				status: baseSelf(10, "tail-scale.ts.net"),
				whoErr: errors.New("whois lookup failed"),
			}
			n := newTestNode(allowTailnet, lc)
			// Seed an expired cache entry to verify failed re-lookup evicts it.
			n.whoCache["100.64.0.2:1234"] = whoEntry{
				stableID:  "STALE",
				checkedAt: time.Now().Add(-time.Minute),
			}
			reached := false
			h := n.linkHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reached = true
				w.WriteHeader(http.StatusOK)
			}))
			req := httptest.NewRequest(http.MethodPost, "http://scarlet/hello", nil)
			req.RemoteAddr = "100.64.0.2:1234"
			req.Header.Set("X-Scarlet-Computer", "forged")
			req.Header.Set("X-Scarlet-Net", "forged")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Errorf("allowTailnet=%v: status = %d, want 403", allowTailnet, rec.Code)
			}
			if reached {
				t.Errorf("allowTailnet=%v: next handler was reached after failed WhoIs", allowTailnet)
			}
			if _, ok := n.whoCache["100.64.0.2:1234"]; ok {
				t.Errorf("allowTailnet=%v: stale whoCache entry was not removed", allowTailnet)
			}
		}
	})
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
