// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/drakkan/sftpgo/v2/internal/jwt"
	"github.com/go-jose/go-jose/v4"
)

func tabsFixture(t *testing.T) *httpdServer {
	t.Helper()
	oldTokens, oldDuration := invalidatedJWTTokens, cookieTokenDuration
	invalidatedJWTTokens = newTokenManager(0)
	cookieTokenDuration = 12 * time.Hour
	t.Cleanup(func() { invalidatedJWTTokens = oldTokens; cookieTokenDuration = oldDuration })
	signer, err := jwt.NewSigner(jose.HS256, getSigningKey(""))
	if err != nil {
		t.Fatal(err)
	}
	sessions, err := jwt.NewSigner(jose.HS256, getSigningKey(""))
	if err != nil {
		t.Fatal(err)
	}
	d, _ := testDeviceFlow()
	return &httpdServer{devices: d, csrfTokenAuth: signer, tokenAuth: sessions}
}

func tabsRequest(cookies ...*http.Cookie) *http.Request {
	r := httptest.NewRequest("GET", "https://files.example.test/web/client/login", nil)
	for _, c := range cookies {
		r.AddCookie(c)
	}
	return r
}

func tabsIssue(t *testing.T, s *httpdServer, cookies ...*http.Cookie) (string, *http.Cookie) {
	t.Helper()
	rec := httptest.NewRecorder()
	token := s.issueClientForm(rec, tabsRequest(cookies...), "")
	cs := rec.Result().Cookies()
	if len(cs) != 1 || token == "" || cs[0].Name == jwt.CookieKey || cs[0].Path != "/" || cs[0].Domain != "" || !cs[0].Secure || !cs[0].HttpOnly || cs[0].SameSite != http.SameSiteStrictMode || cs[0].MaxAge != 43200 {
		t.Fatal("unexpected pre-login binding")
	}
	return token, cs[0]
}

func tabsRefresh(t *testing.T, s *httpdServer, token string, cookie *http.Cookie, status int) (string, *http.Cookie) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"token": token})
	r := httptest.NewRequest("POST", s.devices.origin+"/web/client/device/form-activity", bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", s.devices.origin)
	r.Header.Set("X-Device-Action", "1")
	r.AddCookie(cookie)
	rec := httptest.NewRecorder()
	s.devices.guard(http.HandlerFunc(s.renewClientForm)).ServeHTTP(rec, r)
	if rec.Code != status {
		t.Fatalf("activity returned %d instead of %d", rec.Code, status)
	}
	cs := rec.Result().Cookies()
	if status != 200 {
		if len(cs) != 0 {
			t.Fatal("rejected activity set cookie")
		}
		return "", nil
	}
	var result struct{ Token string }
	if json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Token == "" || len(cs) != 1 || cs[0].Name != cookie.Name {
		t.Fatal("renewal failed")
	}
	return result.Token, cs[0]
}

func TestLoginTabsSharedAndConcurrent(t *testing.T) {
	s := tabsFixture(t)
	first, c := tabsIssue(t, s)
	other, c2 := tabsIssue(t, s)
	later, c3 := tabsIssue(t, s, c)
	if c.Name == c2.Name || c.Name != c3.Name || first == later {
		t.Fatal("wrong binding or reused form token")
	}
	for _, token := range []string{first, other, later} {
		if _, err := s.verifyClientForm(tabsRequest(c2, c3), token); err != nil {
			t.Fatal("tab lost after a second page load")
		}
	}
	if _, err := s.verifyClientForm(tabsRequest(c2), first); err == nil {
		t.Fatal("accepted another browser")
	}
	if _, err := s.verifyClientForm(tabsRequest(c), c.Value); err == nil {
		t.Fatal("accepted cookie as form")
	}
	wrongIP := tabsRequest(c)
	wrongIP.RemoteAddr = "192.0.2.88:1234"
	if _, err := s.verifyClientForm(wrongIP, first); err == nil {
		t.Fatal("accepted a new address")
	}
	tabsRefresh(t, s, first, c2, 403)
	rec := httptest.NewRecorder()
	s.retireClientForms(rec, tabsRequest(c2, c3))
	if len(rec.Result().Cookies()) != 2 {
		t.Fatal("missing pre-login cleanup")
	}
	for _, token := range []string{first, other, later} {
		if _, err := s.verifyClientForm(tabsRequest(c2, c3), token); err == nil {
			t.Fatal("accepted retired pre-login binding")
		}
	}
	tabsRefresh(t, s, first, c, 403)
}

func TestLoginTabsIdleWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := tabsFixture(t)
		token, c := tabsIssue(t, s)
		unused, _ := tabsIssue(t, s, c)
		for range 3 {
			time.Sleep(11 * time.Hour)
			token, c = tabsRefresh(t, s, token, c, 200)
		}
		if _, err := s.verifyClientForm(tabsRequest(c), unused); err == nil {
			t.Fatal("activity in another tab kept an unused form alive")
		}
		time.Sleep(12*time.Hour - time.Second)
		if _, err := s.verifyClientForm(tabsRequest(c), token); err != nil {
			t.Fatal("active form expired too soon")
		}
		time.Sleep(time.Second)
		if _, err := s.verifyClientForm(tabsRequest(c), token); err == nil {
			t.Fatal("form survived twelve idle hours")
		}
		tabsRefresh(t, s, token, c, 403)
	})
}

func TestLoginTabsSingleWinner(t *testing.T) {
	s := tabsFixture(t)
	a, first := tabsIssue(t, s)
	b, second := tabsIssue(t, s)
	// Both tabs initially loaded before either saw a cookie. By submit time
	// the browser includes both cookies with each form.
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Go(func() {
			r := tabsRequest(first, second)
			r.PostForm = url.Values{csrfFormToken: {[]string{a, b}[i%2]}}
			if s.claimClientForm(r) {
				accepted.Add(1)
			}
		})
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatalf("got %d successful claims", accepted.Load())
	}
	for _, r := range []*http.Request{tabsRequest(), tabsRequest(first, second)} {
		r.PostForm = url.Values{csrfFormToken: {a}}
		if err := s.verifyClientLogin(r); err != errClientFormUsed {
			t.Fatalf("expected retired form, got %v", err)
		}
	}
	tabsRefresh(t, s, a, first, 403)
	tabsRefresh(t, s, b, second, 403)
}

func TestLoginTabsDeviceAndPassword(t *testing.T) {
	s := tabsFixture(t)
	for _, state := range []string{"together", "logout", "replaced", "password first", "device first"} {
		t.Run(state, func(t *testing.T) {
			form, binding := tabsIssue(t, s)
			password := tabsRequest(binding)
			password.PostForm = url.Values{csrfFormToken: {form}}
			poll := tabsRequest(binding, &http.Cookie{Name: deviceCookie, Value: "browser"})
			_, grant := testDeviceFlow()
			grant.username, grant.approver = "demo", "phone"
			grant.loginRef = s.currentLoginBinding(poll)
			if !s.devices.reserve("request", grant, "") {
				t.Fatal("reservation failed")
			}
			held, status := s.devices.take("request", "browser", grant.ip, false)
			if status != http.StatusOK {
				t.Fatal("account checks did not start")
			}
			viaQR := func() bool { return s.claimDeviceLogin(poll, "request", held) }
			switch state {
			case "logout":
				s.retireClientForms(httptest.NewRecorder(), tabsRequest(&http.Cookie{Name: deviceCookie, Value: "browser"}))
				if viaQR() {
					t.Fatal("signed in after logout")
				}
			case "replaced":
				s.devices.take("request", "browser", grant.ip, true)
				if viaQR() {
					t.Fatal("cancelled sign-in completed")
				}
			case "password first":
				if !s.claimClientForm(password) || viaQR() {
					t.Fatal("earlier password sign-in lost")
				}
			case "device first":
				if !viaQR() || s.claimClientForm(password) {
					t.Fatal("earlier QR sign-in lost")
				}
			default:
				password.AddCookie(&http.Cookie{Name: deviceCookie, Value: "browser"})
				result := make(chan bool, 2)
				go func() { result <- s.claimClientForm(password) }()
				go func() { result <- viaQR() }()
				if <-result == <-result {
					t.Fatal("expected exactly one sign-in")
				}
			}
			if len(s.devices.pending) != 0 || viaQR() {
				t.Fatal("old request survived")
			}
		})
	}
}

func TestLoginTabsResumeReview(t *testing.T) {
	s := tabsFixture(t)
	tag := "01020304abcdef1234567890abcdef12"
	prefix := webBaseClientPath + "/device/approve#resume="
	next := prefix + tag
	request := func(target string) *http.Request {
		return httptest.NewRequest("GET", s.devices.origin+webClientLoginPath+"?next="+url.QueryEscape(target), nil)
	}
	for _, path := range []string{webClientLoginPath, webClientTwoFactorPath, webClientTwoFactorRecoveryPath} {
		if got := s.clientLoginURL(request(next), path); got != path+"?next="+url.QueryEscape(next) {
			t.Errorf("lost the phone return at %v", path)
		}
	}
	for _, target := range []string{prefix, prefix + tag[:31], next + "0", prefix + "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
		webBaseClientPath + "/device/approve", webBaseClientPath + "/device/approve?resume=" + tag,
		"https://files.example.test" + next, webBaseClientPath + "/device/sign-in#resume=" + tag} {
		if _, ok := s.clientLoginTarget(request(target)); ok {
			t.Error("unexpected review target", target)
		}
	}
	insecure := request(next)
	insecure.TLS = nil
	if _, ok := s.clientLoginTarget(insecure); ok {
		t.Fatal("QR return requires HTTPS")
	}
	secure := request(next)
	s.devices = nil
	if _, ok := s.clientLoginTarget(secure); ok {
		t.Fatal("QR return without device login")
	}
	secure.URL.RawQuery = "next=" + url.QueryEscape(webClientFilesPath+"?path=%2F")
	if got, ok := s.clientLoginTarget(secure); !ok || got != webClientFilesPath+"?path=%2F" {
		t.Fatal("lost ordinary Files destination")
	}
}
