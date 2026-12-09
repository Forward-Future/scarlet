package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"testing"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func accessRequest(n *Node, action, id, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/"+action+"?id="+url.QueryEscape(id), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	n.Handler().ServeHTTP(rec, req)
	return rec
}

func changeAccess(t *testing.T, n *Node, action, id string) Status {
	t.Helper()
	rec := accessRequest(n, action, id, n.cfg.Token)
	var st Status
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &st) != nil || !st.TailnetEnabled {
		t.Fatalf("%s returned %d %s", action, rec.Code, rec.Body)
	}
	return st
}

func checkAccess(t *testing.T, st Status, id string, approved bool) {
	t.Helper()
	for _, p := range st.Peers {
		if p.ID == id && p.RequiresApproval && p.Approved == approved {
			return
		}
	}
	t.Fatalf("expected %s approval=%v: %+v", id, approved, st.Peers)
}

func TestPerComputerAccess(t *testing.T) {
	// A single synthetic owner shared by all tagged computers must not grant any access.
	controlURL, control := control(t, true, false)
	aEngine, gotA := engine(t)
	bEngine, gotB := engine(t)
	a := nodeWithConfig(t, controlURL, "scarlet-studio", aEngine, true)
	b := nodeWithConfig(t, controlURL, "scarlet-laptop", bEngine, true)
	c := nodeWithConfig(t, controlURL, "scarlet-other", "127.0.0.1:1", true)
	sa, sb, sc := running(t, a, 2), running(t, b, 2), running(t, c, 2)
	for _, st := range []Status{sa, sb, sc} {
		ctrl := findControlNode(t, control, st.Self.ID)
		ctrl.Tags = []string{"tag:scarlet"}
		control.UpdateNode(ctrl)
	}
	for _, n := range []*Node{a, b, c} {
		waitForStatus(t, n, "all three nodes tagged", func(st *ipnstate.Status) bool {
			if st.Self == nil || !st.Self.IsTagged() || st.Self.UserID == 0 || len(st.Peer) != 2 {
				return false
			}
			for _, p := range st.Peer {
				if !p.IsTagged() || p.UserID != st.Self.UserID {
					return false
				}
			}
			return true
		})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	addr := func(st Status) string { return net.JoinHostPort(st.Self.IPs[0], fmt.Sprint(LinkPort)) }
	checkAccess(t, running(t, a, 2), sb.Self.ID, false)
	if rec := accessRequest(a, "approve", sb.Self.ID, "wrong"); rec.Code != http.StatusForbidden {
		t.Fatalf("unauthenticated approval returned %d", rec.Code)
	}
	if rec := accessRequest(a, "approve", sb.Self.Name, a.cfg.Token); rec.Code == http.StatusOK {
		t.Fatal("accepted a hostname as a node ID")
	}
	if conn, err := a.Dial(ctx, addr(sb)); err == nil {
		conn.Close()
		t.Fatal("dialed before approval")
	}
	checkAccess(t, changeAccess(t, a, "approve", sb.Self.ID), sb.Self.ID, true)
	if conn, err := a.dialPeer(ctx, addr(sb), sc.Self.ID); err == nil {
		conn.Close()
		t.Fatal("dialed a mismatched ID")
	}
	expectDenied := func(from *Node, to Status) {
		t.Helper()
		// Bypass the sender's gate. The receiver must enforce its own decision.
		conn, err := from.srv.Dial(ctx, "tcp", addr(to))
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if status, _ := call(t, conn, map[string]string{"X-Scarlet-Computer": sb.Self.ID}); status != http.StatusForbidden {
			t.Fatalf("unapproved caller got %d", status)
		}
	}
	expectDenied(a, sb)
	checkAccess(t, changeAccess(t, b, "approve", sa.Self.ID), sa.Self.ID, true)
	checkAccess(t, running(t, a, 2), sc.Self.ID, false)
	expectDenied(c, sa)
	if conn, err := a.Dial(ctx, addr(sc)); err == nil {
		conn.Close()
		t.Fatal("dialed the unapproved third computer")
	}

	connect := func(from *Node, to Status, got chan string) net.Conn {
		t.Helper()
		conn, err := from.dialPeer(ctx, addr(to), to.Self.ID)
		if err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if status, reply := call(t, conn, nil); status != 200 || reply != "pong" {
				t.Fatalf("approved call returned %d %q", status, reply)
			}
			<-got
		}
		return conn
	}
	outgoing := connect(a, sb, gotB)
	defer outgoing.Close()
	incoming := connect(b, sa, gotA)
	defer incoming.Close()
	rev := a.revision()
	if rec := accessRequest(a, "revoke", sb.Self.ID, "wrong"); rec.Code != http.StatusForbidden {
		t.Fatalf("unauthenticated revocation returned %d", rec.Code)
	}
	checkAccess(t, changeAccess(t, a, "revoke", sb.Self.ID), sb.Self.ID, false)
	for _, conn := range []net.Conn{incoming, outgoing} {
		conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := conn.Read(make([]byte, 1)); err == nil {
			t.Fatal("connection still readable after revocation")
		} else if e, ok := err.(net.Error); ok && e.Timeout() {
			t.Fatal("revocation left the stream open")
		}
	}
	if conn, err := a.Dial(ctx, addr(sb)); err == nil {
		conn.Close()
		t.Fatal("reused outbound access after revocation")
	}
	expectDenied(b, sa)
	left, right := net.Pipe()
	defer left.Close()
	defer right.Close()
	if (&peerConn{Conn: left, n: a}).track(sb.Self.ID, rev) {
		t.Fatal("late dial survived revocation")
	}
}

type delayedLookup struct {
	*fakeLocalClient
	started, resume chan struct{}
}

func (d *delayedLookup) WhoIs(ctx context.Context, addr string) (*apitype.WhoIsResponse, error) {
	close(d.started)
	select {
	case <-d.resume:
		return d.fakeLocalClient.WhoIs(ctx, addr)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestApprovalPersistenceAndOfflineRemoval(t *testing.T) {
	pub := key.NewNode().Public()
	p := &ipnstate.PeerStatus{ID: "PEER", HostName: "scarlet-other", DNSName: "scarlet-other.example.ts.net.", InNetworkMap: true, UserID: 8, PublicKey: pub, TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.2")}}
	st := &ipnstate.Status{BackendState: "Running", Self: &ipnstate.PeerStatus{ID: "SELF", UserID: 7}, MagicDNSSuffix: "example.ts.net", Peer: map[key.NodePublic]*ipnstate.PeerStatus{pub: p}}
	lc := &fakeLocalClient{status: st, who: &apitype.WhoIsResponse{Node: &tailcfg.Node{StableID: p.ID, User: p.UserID, Name: p.DNSName, Hostinfo: (&tailcfg.Hostinfo{Hostname: p.HostName}).View()}}}
	dir := t.TempDir()
	restart := func() *Node {
		n := newTestNode(true, lc)
		n.cfg.Dir = dir
		if err := n.loadApprovals(); err != nil {
			t.Fatal(err)
		}
		return n
	}
	n := restart()
	changeAccess(t, n, "approve", "PEER")
	n = restart()
	ctx := context.Background()
	if _, ok := n.authorizeRemote(ctx, "100.64.0.2:987"); !ok {
		t.Fatal("approval lost on restart")
	}
	// Even re-approving the same node must not revive a request from before revocation.
	delayed := &delayedLookup{lc, make(chan struct{}), make(chan struct{})}
	n.lc = delayed
	allowed := make(chan bool, 1)
	go func() {
		_, ok := n.authorizeRemote(ctx, "100.64.0.2:989")
		allowed <- ok
	}()
	select {
	case <-delayed.started:
	case <-time.After(2 * time.Second):
		t.Fatal("identity lookup did not start")
	}
	changeAccess(t, n, "revoke", "PEER")
	changeAccess(t, n, "approve", "PEER")
	close(delayed.resume)
	if <-allowed {
		t.Fatal("a lookup in progress survived revocation and re-approval")
	}
	n.lc = lc
	st.Self.ID = "DIFFERENT"
	if _, ok := n.authorizeRemote(ctx, "100.64.0.2:988"); ok {
		t.Fatal("approval inherited by a different local identity")
	}
	st.Self.ID = "SELF"
	st.MagicDNSSuffix = "different.ts.net"
	lc.who.Node.Name = "scarlet-other.different.ts.net."
	if _, ok := n.authorizeRemote(ctx, "100.64.0.2:987"); ok {
		t.Fatal("approval inherited by a different tailnet")
	}
	st.MagicDNSSuffix = "example.ts.net"
	lc.who.Node.Name = p.DNSName
	delete(st.Peer, pub)
	offline, err := n.Status(ctx)
	if err != nil || len(offline.Peers) != 1 || offline.Peers[0].Online || len(offline.Peers[0].IPs) > 0 {
		t.Fatalf("offline status %+v, %v", offline, err)
	}
	checkAccess(t, offline, "PEER", true)
	changeAccess(t, n, "revoke", "PEER")
	if _, ok := n.authorizeRemote(ctx, "100.64.0.2:987"); ok {
		t.Fatal("cached authorization survived revocation")
	}
	st.Peer[pub] = p
	n = restart()
	if _, ok := n.authorizeRemote(ctx, "100.64.0.2:987"); ok {
		t.Fatal("revocation lost on restart")
	}
	changeAccess(t, n, "approve", "PEER")
	if _, err := n.Logout(ctx); err != nil {
		t.Fatal(err)
	}
	if _, ok := restart().authorizeRemote(ctx, "100.64.0.2:987"); ok {
		t.Fatal("logout retained approvals")
	}
}
