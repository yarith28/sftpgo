// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testDeviceFlow() (*deviceLogins, deviceGrant) {
	return &deviceLogins{origin: "https://files.example.test", pending: make(map[string]deviceGrant)}, deviceGrant{
		ip: "127.0.0.1", proof: sha256.Sum256([]byte("browser")), expires: time.Now().Add(time.Minute),
	}
}

func TestDeviceProofAndLifetime(t *testing.T) {
	d, g := testDeviceFlow()
	d.reserve("open", g, "")
	if _, status := d.take("open", "browser", g.ip, false); status != http.StatusAccepted {
		t.Fatal("unapproved request")
	}
	g.username = "demo"
	d.reserve("ok", g, "")
	for _, test := range []struct{ id, proof, ip string }{
		{"ok", "other", g.ip}, {"ok", "browser", "127.0.0.2"}, {"other", "browser", g.ip},
	} {
		if _, status := d.take(test.id, test.proof, test.ip, false); status != http.StatusGone {
			t.Fatal("wrong browser received grant")
		}
	}
	if grant, status := d.take("ok", "browser", g.ip, false); status != http.StatusOK || grant.username != "demo" {
		t.Fatal("grant not redeemed")
	}
	g.expires = time.Now().Add(-time.Second)
	d.reserve("old", g, "")
	if _, status := d.take("old", "browser", g.ip, false); status != http.StatusGone {
		t.Fatal("expired grant redeemed")
	}
}

func TestDeviceConcurrentRedemption(t *testing.T) {
	d, g := testDeviceFlow()
	g.username = "demo"
	d.reserve("race", g, "")
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			if _, status := d.take("race", "browser", g.ip, false); status == http.StatusOK {
				accepted.Add(1)
			}
		})
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatal("approval must yield exactly one grant")
	}
}

func TestDeviceDeclineCancelLimit(t *testing.T) {
	d, g := testDeviceFlow()
	d.reserve("cancel", g, "")
	if _, status := d.take("cancel", "browser", g.ip, true); status != http.StatusNoContent {
		t.Fatal("cancel failed")
	}
	g.rejected = true
	d.reserve("deny", g, "")
	if _, status := d.take("deny", "browser", g.ip, false); status != http.StatusForbidden {
		t.Fatal("decline failed")
	}
	if len(d.pending) != 0 {
		t.Fatal("terminal request retained")
	}
	for i := range 8 {
		if !d.reserve(strconv.Itoa(i), g, "") {
			t.Fatal("valid request refused")
		}
	}
	if d.reserve("extra", g, "") {
		t.Fatal("originating address cap exceeded")
	}
	g.ip = "127.0.0.2"
	if !d.reserve("another", g, "") {
		t.Fatal("unrelated address blocked")
	}
}

func TestDeviceOriginGuard(t *testing.T) {
	d, _ := testDeviceFlow()
	ok := d.guard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	for _, test := range []struct {
		scheme, origin, header string
		expected               int
	}{
		{"http", d.origin, "1", 403}, {"https", "https://other.example", "1", 403},
		{"https", "", "1", 403}, {"https", d.origin, "", 403}, {"https", d.origin, "1", 204},
	} {
		r := httptest.NewRequest("POST", test.scheme+"://files.example.test/request", nil)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", test.origin)
		r.Header.Set("X-Device-Action", test.header)
		rec := httptest.NewRecorder()
		ok.ServeHTTP(rec, r)
		if rec.Code != test.expected {
			t.Errorf("%v got %d", test, rec.Code)
		}
		if rec.Header().Get("X-Frame-Options") != "DENY" || rec.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatal("missing response controls")
		}
	}
}

func TestDeviceReplacement(t *testing.T) {
	d, g := testDeviceFlow()
	g.username = "demo"
	d.reserve("old", g, "")
	g.username = ""
	g.proof = sha256.Sum256([]byte("other"))
	d.reserve("neighbour", g, "")
	prev := "browser"
	for i := range 20 {
		id := strconv.Itoa(i)
		g.proof = sha256.Sum256([]byte(id))
		if !d.reserve(id, g, prev) || len(d.pending) != 2 {
			t.Fatal("a refresh consumed a new slot")
		}
		prev = id
	}
	if _, status := d.take("old", "browser", g.ip, false); status != http.StatusGone {
		t.Fatal("old approval was redeemed")
	}
	if _, status := d.take("neighbour", "other", g.ip, false); status != http.StatusAccepted {
		t.Fatal("another device affected")
	}
	if _, status := d.take("18", "18", g.ip, true); status != http.StatusGone {
		t.Fatal("stale cancel accepted")
	}
	if _, status := d.take("19", "19", g.ip, false); status != http.StatusAccepted {
		t.Fatal("replacement lost")
	}
}

func TestDeviceCapacityAndExpiry(t *testing.T) {
	d, g := testDeviceFlow()
	for i := range 128 {
		g.ip = "192.0.2." + strconv.Itoa(i+1)
		g.proof = sha256.Sum256([]byte(g.ip))
		if !d.reserve(g.ip, g, "") {
			t.Fatal("limit reached early")
		}
	}
	g.ip = "192.0.2.129"
	if d.reserve("overflow", g, "") {
		t.Fatal("global limit exceeded")
	}
	expired := d.pending["192.0.2.1"]
	expired.expires = time.Now().Add(-time.Second)
	d.pending[expired.ip] = expired
	if !d.reserve("next", g, "") || len(d.pending) != 128 {
		t.Fatal("expired slot not collected")
	}
}

func TestDeviceLoginResponse(t *testing.T) {
	for _, tc := range []struct{ status, want int }{{302, 204}, {403, 403}, {500, 500}} {
		rec := httptest.NewRecorder()
		resp := deviceLoginResponse{rec}
		resp.Header().Add("Set-Cookie", "sample=value")
		if tc.status == 302 {
			http.Redirect(resp, httptest.NewRequest("POST", "https://files.example.test/poll", nil), "/files", 302)
		} else {
			resp.WriteHeader(tc.status)
		}
		if rec.Code != tc.want || rec.Header().Get("Location") != "" || rec.Header().Get("Set-Cookie") != "sample=value" || rec.Body.Len() != 0 {
			t.Fatal("unexpected response to poll")
		}
	}
}

func TestDeviceIssueLimit(t *testing.T) {
	d, g := testDeviceFlow()
	for i := range deviceStartsPerIP {
		id := strconv.Itoa(i)
		if !d.reserve(id, g, "browser") {
			t.Fatal("refresh blocked too early")
		}
	}
	if d.reserve("limit", g, "browser") || len(d.pending) != 0 {
		t.Fatal("replaced code retained or issue limit missed")
	}
	other := g
	other.ip = "127.0.0.2"
	if !d.reserve("unrelated", other, "") {
		t.Fatal("independent client blocked")
	}
	d.issued[0].until = time.Now().Add(-time.Second)
	if !d.reserve("later", g, "") {
		t.Fatal("rate limit did not expire")
	}
}

func TestDeviceConcurrentReplacement(t *testing.T) {
	for range 100 {
		d, g := testDeviceFlow()
		g.username = "demo"
		d.reserve("old", g, "")
		next := g
		next.username = ""
		next.proof = sha256.Sum256([]byte("new"))
		var wg sync.WaitGroup
		wg.Go(func() { d.take("old", "browser", g.ip, true) })
		wg.Go(func() { d.take("old", "browser", g.ip, false) })
		wg.Go(func() { d.reserve("new", next, "browser") })
		wg.Wait()
		if _, status := d.take("old", "browser", g.ip, false); status != http.StatusGone {
			t.Fatal("old approval survived")
		}
		if _, status := d.take("new", "new", g.ip, false); status != http.StatusAccepted {
			t.Fatal("stale response invalidated replacement")
		}
	}
}
