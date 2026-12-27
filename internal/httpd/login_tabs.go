// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"crypto/rand"
	_ "embed"
	"encoding/json"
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

func (s *httpdServer) issueClientForm(w http.ResponseWriter, r *http.Request, id string) string {
	if id == "" {
		for _, cookie := range r.Cookies() {
			if current := s.loginBinding(r, cookie); current != nil {
				id = current.ID
				break
			}
		}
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
	if err != nil {
		return "", errInvalidToken
	}
	binding := s.loginBinding(r, cookie)
	if binding == nil || binding.ID != form.Ref {
		return "", errInvalidToken
	}
	return binding.ID, nil
}

func (s *httpdServer) verifyClientLogin(r *http.Request) error {
	if s.devices == nil || !isTLS(r) {
		return verifyLoginCookieAndCSRFToken(r, s.csrfTokenAuth)
	}
	_, err := s.verifyClientForm(r, r.PostForm.Get(csrfFormToken))
	return err
}

func (s *httpdServer) retireClientForms(w http.ResponseWriter, r *http.Request) {
	if s.devices == nil || !isTLS(r) {
		return
	}
	for _, cookie := range r.Cookies() {
		if !strings.HasPrefix(cookie.Name, loginBindingPrefix) {
			continue
		}
		if binding := s.loginBinding(r, cookie); binding != nil {
			// A renewal response already in flight must not restore an old form.
			_ = invalidatedJWTTokens.Add(binding.ID, time.Now().Add(cookieTokenDuration+time.Minute))
		}
		http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: "/", MaxAge: -1, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	}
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
	if target, ok := safeRedirectTarget(r.URL.Query().Get("next"), webClientFilesPath); ok {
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
