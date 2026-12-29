// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/drakkan/sftpgo/v2/internal/jwt"
	"github.com/drakkan/sftpgo/v2/internal/util"
)

// A pre-login cookie never doubles as an authenticated session. Reuse a valid
// browser binding across forms, but give independent simultaneous first loads
// distinct cookie names so even out-of-order responses cannot clobber a tab.
const loginBindingPrefix = "__Host-sftpgo-form-"

var errClientFormUsed = errors.New("pre-login binding already retired")

//go:embed login_tabs.js
var loginTabsJS []byte

func (s *httpdServer) loginBinding(r *http.Request, cookie *http.Cookie) *jwt.Claims {
	if !strings.HasPrefix(cookie.Name, loginBindingPrefix) {
		return nil
	}
	c, err := jwt.VerifyToken(s.csrfTokenAuth, cookie.Value)
	if err != nil || c.ID == "" || cookie.Name != loginBindingPrefix+c.ID ||
		c.Expiry == nil || !time.Now().Before(c.Expiry.Time()) || !c.Audience.Contains(tokenAudienceWebLogin) ||
		validateIPForToken(c, util.GetIPFromRemoteAddress(r.RemoteAddr)) != nil || invalidatedJWTTokens.Get(c.ID) {
		return nil
	}
	return c
}

func (s *httpdServer) currentLoginBinding(r *http.Request) string {
	for _, cookie := range r.Cookies() {
		if current := s.loginBinding(r, cookie); current != nil {
			return current.ID
		}
	}
	return ""
}

func (s *httpdServer) issueClientForm(w http.ResponseWriter, r *http.Request, id string) string {
	if id == "" {
		id = s.currentLoginBinding(r)
		if id == "" {
			id = rand.Text()
		}
	}
	ip := util.GetIPFromRemoteAddress(r.RemoteAddr)
	lifetime := cookieTokenDuration
	binding := jwt.NewClaims(tokenAudienceWebLogin, ip, lifetime)
	binding.ID = id
	value, err := s.csrfTokenAuth.Sign(binding)
	if err != nil {
		return ""
	}
	form := jwt.NewClaims(tokenAudienceCSRF, ip, lifetime)
	form.ID, form.Ref = rand.Text(), id
	token, err := s.csrfTokenAuth.Sign(form)
	if err != nil {
		return ""
	}
	http.SetCookie(w, &http.Cookie{Name: loginBindingPrefix + id, Path: "/", Value: value,
		MaxAge: int(lifetime.Seconds()), Expires: binding.Expiry.Time(), Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	w.Header().Set("Cache-Control", "private, no-store")
	return token
}

// Check both signatures, the audience, IP and browser reference. Enforce
// expiry without the JWT parser's clock leeway, including on renewal.
func (s *httpdServer) verifyClientForm(r *http.Request, token string) (string, error) {
	form, err := jwt.VerifyToken(s.csrfTokenAuth, token)
	if err != nil || form.ID == "" || form.Ref == "" || form.Expiry == nil || !time.Now().Before(form.Expiry.Time()) ||
		!form.Audience.Contains(tokenAudienceCSRF) || validateIPForToken(form, util.GetIPFromRemoteAddress(r.RemoteAddr)) != nil {
		return "", errInvalidToken
	}
	cookie, err := r.Cookie(loginBindingPrefix + form.Ref)
	if err == nil {
		if binding := s.loginBinding(r, cookie); binding != nil && binding.ID == form.Ref {
			return binding.ID, nil
		}
	}
	// A signed form can reach us just after another tab consumed its
	// binding. Distinguish that race without accepting the old proof.
	if invalidatedJWTTokens.Get(form.Ref) {
		return "", errClientFormUsed
	}
	return "", errInvalidToken
}

func (s *httpdServer) verifyClientLogin(r *http.Request) error {
	if s.devices == nil || !isTLS(r) {
		return verifyLoginCookieAndCSRFToken(r, s.csrfTokenAuth)
	}
	_, err := s.verifyClientForm(r, r.PostForm.Get(csrfFormToken))
	return err
}

// Password verification and filesystem checks can run concurrently. Only
// one request may then consume the browser's pre-login bindings. Do not hold
// the lock during password checks, filesystem I/O or a network write.
func (s *httpdServer) claimClientForm(r *http.Request) bool {
	if s.devices == nil || !isTLS(r) {
		return true
	}
	s.devices.Lock()
	defer s.devices.Unlock()
	if err := s.verifyClientLogin(r); err != nil {
		return false
	}
	return s.revokeClientBindings(r) == nil
}

// Caller holds the listener lock. End even an approved QR sign-in that
// is still running its account checks in a different tab.
func (s *httpdServer) revokeClientBindings(r *http.Request) error {
	if cookie, err := r.Cookie(deviceCookie); err == nil {
		proof := sha256.Sum256([]byte(cookie.Value))
		for id, grant := range s.devices.pending {
			if grant.proof == proof {
				delete(s.devices.pending, id)
			}
		}
	}
	until := time.Now().Add(cookieTokenDuration + time.Minute)
	for _, cookie := range r.Cookies() {
		if binding := s.loginBinding(r, cookie); binding != nil {
			// A renewal response already in flight must not restore an old form.
			if err := invalidatedJWTTokens.Add(binding.ID, until); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *httpdServer) retireClientForms(w http.ResponseWriter, r *http.Request) {
	if s.devices == nil || !isTLS(r) {
		return
	}
	// A QR sign-in, MFA or logout may also end a pre-login session.
	s.devices.Lock()
	_ = s.revokeClientBindings(r)
	s.devices.Unlock()
	for _, cookie := range r.Cookies() {
		if strings.HasPrefix(cookie.Name, loginBindingPrefix) {
			http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: "/", MaxAge: -1, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
		}
	}
}

// Allow just the QR review page in addition to the usual Files targets.
// The random tag associates a form with one scan in the same browser tab.
// It contains no device request ID and grants no authority.
func (s *httpdServer) clientLoginTarget(r *http.Request) (string, bool) {
	next := r.URL.Query().Get("next")
	if s.devices != nil && isTLS(r) {
		prefix := webBaseClientPath + "/device/approve#resume="
		if tag, ok := strings.CutPrefix(next, prefix); ok && len(tag) == 32 {
			if _, err := hex.DecodeString(tag); err == nil && tag == strings.ToLower(tag) {
				return next, true
			}
		}
	}
	return safeRedirectTarget(next, webClientFilesPath)
}

func (s *httpdServer) clientLoginURL(r *http.Request, path string) string {
	if target, ok := s.clientLoginTarget(r); ok {
		return path + "?next=" + url.QueryEscape(target)
	}
	return path
}

// Don't replace the session established by another tab, including pending MFA.
func (s *httpdServer) redirectSignedInClient(w http.ResponseWriter, r *http.Request) bool {
	if s.devices == nil || !isTLS(r) {
		return false
	}
	c := s.activeClientSession(r)
	if c == nil {
		return false
	}
	dest := webClientFilesPath
	if target, ok := s.clientLoginTarget(r); ok {
		dest = target
	}
	if c.Audience.Contains(tokenAudienceWebClientPartial) {
		dest = webClientTwoFactorPath + "?next=" + url.QueryEscape(dest)
	}
	http.Redirect(w, r, dest, http.StatusSeeOther)
	return true
}

// Only the hidden form token is accepted here. No credentials or session
// cookies are issued by this route, and an expired form cannot renew itself.
func (s *httpdServer) renewClientForm(w http.ResponseWriter, r *http.Request) {
	var in struct{ Token string }
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if s.activeClientSession(r) != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	id, err := s.verifyClientForm(r, in.Token)
	if err != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	token := s.issueClientForm(w, r, id)
	if token == "" {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]string{"token": token})
}
