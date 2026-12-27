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
	d.reserve("open", g)
	if _, status := d.take("open", "browser", g.ip, false); status != http.StatusAccepted {
		t.Fatal("unapproved request")
	}
	g.username = "demo"
	d.reserve("ok", g)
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
	d.reserve("old", g)
	if _, status := d.take("old", "browser", g.ip, false); status != http.StatusGone {
		t.Fatal("expired grant redeemed")
	}
}

func TestDeviceConcurrentRedemption(t *testing.T) {
	d, g := testDeviceFlow()
	g.username = "demo"
	d.reserve("race", g)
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
	d.reserve("cancel", g)
	if _, status := d.take("cancel", "browser", g.ip, true); status != http.StatusNoContent {
		t.Fatal("cancel failed")
	}
	g.rejected = true
	d.reserve("deny", g)
	if _, status := d.take("deny", "browser", g.ip, false); status != http.StatusForbidden {
		t.Fatal("decline failed")
	}
	if len(d.pending) != 0 {
		t.Fatal("terminal request retained")
	}
	for i := range 8 {
		if !d.reserve(strconv.Itoa(i), g) {
			t.Fatal("valid request refused")
		}
	}
	if d.reserve("extra", g) {
		t.Fatal("originating address cap exceeded")
	}
	g.ip = "127.0.0.2"
	if !d.reserve("another", g) {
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
