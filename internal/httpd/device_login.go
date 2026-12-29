// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/boombuler/barcode/qr"
	"github.com/drakkan/sftpgo/v2/internal/common"
	"github.com/drakkan/sftpgo/v2/internal/dataprovider"
	"github.com/drakkan/sftpgo/v2/internal/jwt"
	"github.com/drakkan/sftpgo/v2/internal/util"
	"github.com/rs/xid"
)

const (
	deviceTTL          = 2 * time.Minute
	deviceCookie       = "__Host-sftpgo-device"
	devicePendingPerIP = 8
	devicePendingTotal = 128
	deviceStartsPerIP  = 3 * devicePendingPerIP
	deviceStartsTotal  = 3 * devicePendingTotal
)

//go:embed device_login.html
var deviceHTML []byte

//go:embed device_login.js
var deviceJS []byte

//go:embed device_login.css
var deviceCSS []byte

// The QR identifies a request. A separate browser-only cookie redeems it.
// Keep pending approvals in memory on the originating WebClient listener.
type deviceGrant struct {
	proof                       [32]byte
	ip, label, code             string
	expires                     time.Time
	username, subject, approver string
	loginRef                    string
	auditRef                    string
	rejected, claiming          bool
}

type deviceIssue struct {
	ip    string
	until time.Time
}

type deviceLogins struct {
	sync.Mutex
	origin  string
	pending map[string]deviceGrant
	issued  []deviceIssue
}

func (s *httpdServer) registerDevices() {
	origin := os.Getenv("SFTPGO_DEVICE_SIGNIN_ORIGIN")
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || "https://"+u.Host != origin ||
		s.isShared != 0 || s.binding.isWebClientLoginFormDisabled() || s.binding.OIDC.isEnabled() {
		return
	}
	d := &deviceLogins{origin: origin, pending: make(map[string]deviceGrant)}
	s.devices = d
	path := webBaseClientPath + "/device/"
	group := s.router.With(d.guard)
	for key, asset := range map[string]struct {
		mime string
		body []byte
	}{
		"sign-in": {"text/html", deviceHTML}, "approve": {"text/html", deviceHTML},
		"sign-in.js": {"application/javascript", loginTabsJS},
		"screen.js":  {"application/javascript", deviceJS}, "screen.css": {"text/css", deviceCSS},
	} {
		group.Get(path+key, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", asset.mime+"; charset=utf-8")
			_, _ = w.Write(asset.body)
		})
	}
	group.Post(path+"form-activity", s.renewClientForm)
	group.Post(path+"start", s.startDevice)
	group.Post(path+"cancel", s.pollDevice)
	group.Post(path+"poll", s.pollDevice)
	// Only a full browser login can review a request. API tokens, pending MFA
	// sessions and admin cookies are not accepted.
	signed := group.With(jwt.Verify(s.tokenAuth, jwt.TokenFromCookie), jwtAuthenticatorWebClient, s.checkAuthRequirements)
	signed.Post(path+"review", s.reviewDevice)
	signed.With(s.verifyCSRFHeader).Post(path+"decide", s.reviewDevice)
}

func (d *deviceLogins) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src data:; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		origin := r.Header.Get("Origin")
		if !isTLS(r) || r.URL.RawQuery != "" || (r.Method == "POST" && (r.Header.Get("X-Device-Action") != "1" ||
			(origin != d.origin && origin != "https://"+r.Host) || r.Header.Get("Content-Type") != "application/json")) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		w.Header().Set("Content-Type", "application/json")
		next.ServeHTTP(w, r)
	})
}

// One outstanding code per proof cookie. Replace it under the same lock as
// approval and redemption, including an approval the TV has not claimed yet.
// Independent browsers behind the same router must not cancel each other.
func (d *deviceLogins) reserve(id string, grant deviceGrant, previous string) bool {
	d.Lock()
	defer d.Unlock()
	now := time.Now()
	oldProof := sha256.Sum256([]byte(previous))
	total := 0
	for k, g := range d.pending {
		if !now.Before(g.expires) || (previous != "" && g.proof == oldProof) {
			delete(d.pending, k)
			continue
		}
		if g.ip == grant.ip {
			total++
		}
	}
	if total >= devicePendingPerIP || len(d.pending) >= devicePendingTotal {
		return false
	}
	// Replacing a code releases a pending slot but still costs a QR render.
	// Keep a bounded rolling window independent of cancellation and redemption.
	recent := d.issued[:0]
	starts := 0
	for _, issued := range d.issued {
		if now.Before(issued.until) {
			recent = append(recent, issued)
			if issued.ip == grant.ip {
				starts++
			}
		}
	}
	clear(d.issued[len(recent):])
	d.issued = recent
	if starts >= deviceStartsPerIP || len(recent) >= deviceStartsTotal {
		return false
	}
	d.issued = append(recent, deviceIssue{ip: grant.ip, until: now.Add(deviceTTL)})
	d.pending[id] = grant
	return true
}

func deviceImage(link string) (string, error) {
	matrix, err := qr.Encode(link, qr.M, qr.Auto)
	if err != nil {
		return "", err
	}
	// Render whole modules with a four-module quiet zone on all sides.
	const scale = 10
	width := (matrix.Bounds().Dx() + 8) * scale
	img := image.NewGray(image.Rect(0, 0, width, width))
	for i := range img.Pix {
		img.Pix[i] = 255
	}
	for y := 0; y < matrix.Bounds().Dy(); y++ {
		for x := 0; x < matrix.Bounds().Dx(); x++ {
			if color.GrayModel.Convert(matrix.At(x, y)).(color.Gray).Y > 127 {
				continue
			}
			for row := 0; row < scale; row++ {
				i := img.PixOffset((x+4)*scale, (y+4)*scale+row)
				clear(img.Pix[i : i+scale])
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return "", err
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

func deviceLabel(ua string) string {
	agent := strings.ToLower(ua)
	switch {
	case strings.Contains(agent, "tizen") || strings.Contains(agent, "samsung smarttv"):
		return "Samsung TV"
	case strings.Contains(agent, "smart-tv") || strings.Contains(agent, "web0s"):
		return "Smart TV"
	case strings.Contains(agent, "iphone"):
		return "iPhone"
	case strings.Contains(agent, "ipad"):
		return "iPad"
	case strings.Contains(agent, "android"):
		return "Android browser"
	case strings.Contains(agent, "windows"):
		return "Windows browser"
	case strings.Contains(agent, "macintosh"):
		return "Mac browser"
	}
	return "Web browser"
}

func setDeviceProof(w http.ResponseWriter, value string, seconds int) {
	http.SetCookie(w, &http.Cookie{Name: deviceCookie, Path: "/", Value: value, MaxAge: seconds, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

// Another tab may have completed an ordinary login while the QR was open.
// Never silently replace a valid WebClient session or a pending MFA step.
func (s *httpdServer) activeClientSession(r *http.Request) *jwt.Claims {
	c, err := jwt.VerifyRequest(s.tokenAuth, r, jwt.TokenFromCookie)
	if err != nil || c.ID == "" || !c.HasAnyAudience([]string{tokenAudienceWebClient, tokenAudienceWebClientPartial}) ||
		invalidatedJWTTokens.Get(c.ID) || validateIPForToken(c, util.GetIPFromRemoteAddress(r.RemoteAddr)) != nil {
		return nil
	}
	if checkTokenSignature(r.WithContext(jwt.NewContext(r.Context(), c, nil)), c) != nil {
		return nil
	}
	return c
}

func (s *httpdServer) startDevice(w http.ResponseWriter, r *http.Request) {
	if s.activeClientSession(r) != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	d := s.devices
	id, proof := rand.Text(), rand.Text()
	number, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		w.WriteHeader(500)
		return
	}
	g := deviceGrant{proof: sha256.Sum256([]byte(proof)), ip: util.GetIPFromRemoteAddress(r.RemoteAddr),
		loginRef: s.currentLoginBinding(r), label: deviceLabel(r.UserAgent()), code: fmt.Sprintf("%06d", number.Int64()), expires: time.Now().Add(deviceTTL)}
	// Correlate decisions without reusing any device proof or scan identifier.
	if a := requestAudit(r); a != nil {
		g.auditRef = a.ID
		a.Flow = a.ID
	}
	var previous string
	if cookie, err := r.Cookie(deviceCookie); err == nil {
		previous = cookie.Value
	}
	if !d.reserve(id, g, previous) {
		w.Header().Set("Retry-After", "120")
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	img, err := deviceImage(d.origin + webBaseClientPath + "/device/approve#" + id)
	if err != nil {
		d.take(id, proof, g.ip, true)
		w.WriteHeader(500)
		return
	}
	setDeviceProof(w, proof, int(deviceTTL.Seconds()))
	_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "code": g.code, "qr": img, "seconds": int(deviceTTL.Seconds())})
}

type deviceInput struct{ ID, Decision, Code string }

func (s *httpdServer) reviewDevice(w http.ResponseWriter, r *http.Request) {
	claims, err := jwt.FromContext(r.Context())
	if err != nil || claims.ID == "" || claims.Subject == "" || claims.Username == "" ||
		claims.Expiry == nil || !time.Now().Before(claims.Expiry.Time()) {
		w.WriteHeader(403)
		return
	}
	var in deviceInput
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		w.WriteHeader(400)
		return
	}
	d := s.devices
	deciding := strings.HasSuffix(r.URL.Path, "/decide")
	if deciding {
		u, err := getActiveUser(claims.Username, r)
		if err != nil || u.GetSignature() != claims.Subject {
			w.WriteHeader(403)
			return
		}
	}
	d.Lock()
	g, ok := d.pending[in.ID]
	if !ok || !time.Now().Before(g.expires) || g.username != "" || g.rejected {
		d.Unlock()
		w.WriteHeader(http.StatusGone)
		return
	}
	if c, err := r.Cookie(deviceCookie); err == nil && sha256.Sum256([]byte(c.Value)) == g.proof {
		d.Unlock()
		w.WriteHeader(403)
		return
	}
	if a := requestAudit(r); a != nil {
		a.Flow = g.auditRef
	}
	if !deciding {
		d.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"account": claims.Username, "code": g.code, "device": g.label, "ip": g.ip,
			"csrf": createCSRFToken(w, r, s.csrfTokenAuth, "", webBaseClientPath), "seconds": int(time.Until(g.expires).Seconds())})
		return
	}
	switch {
	case in.Decision == "reject":
		g.rejected = true
	case in.Decision == "approve" && in.Code == g.code:
		g.username, g.subject, g.approver = claims.Username, claims.Subject, claims.ID
		if until := claims.Expiry.Time(); until.Before(g.expires) {
			g.expires = until
		}
	default:
		d.Unlock()
		w.WriteHeader(400)
		return
	}
	d.pending[in.ID] = g
	d.Unlock()
	if a := requestAudit(r); a != nil {
		a.Action = "qr.approve"
		if g.rejected {
			a.Action = "qr.decline"
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// Only one poll can begin account checks. Keep its reservation cancellable
// until the final sign-in decision, without holding a lock across I/O.
func (d *deviceLogins) take(id, proof, ip string, cancel bool) (deviceGrant, int) {
	d.Lock()
	defer d.Unlock()
	g, ok := d.pending[id]
	if !ok || g.ip != ip || g.proof != sha256.Sum256([]byte(proof)) {
		return deviceGrant{}, http.StatusGone
	}
	if !cancel && time.Now().Before(g.expires) && !g.rejected && g.username == "" {
		return deviceGrant{}, http.StatusAccepted
	}
	if cancel {
		delete(d.pending, id)
		return deviceGrant{auditRef: g.auditRef}, http.StatusNoContent
	}
	if !time.Now().Before(g.expires) {
		delete(d.pending, id)
		return deviceGrant{auditRef: g.auditRef}, http.StatusGone
	}
	if g.rejected {
		delete(d.pending, id)
		return deviceGrant{auditRef: g.auditRef}, http.StatusForbidden
	}
	if g.claiming {
		return deviceGrant{}, http.StatusGone
	}
	g.claiming = true
	d.pending[id] = g
	return g, http.StatusOK
}

// Share the final decision with password sign-in and logout. A poll may
// already be in flight when another tab consumes this browser's forms.
func (s *httpdServer) claimDeviceLogin(r *http.Request, id string, grant deviceGrant) bool {
	d := s.devices
	d.Lock()
	defer d.Unlock()
	if !grant.claiming || d.pending[id] != grant {
		return false
	}
	delete(d.pending, id)
	if !time.Now().Before(grant.expires) || invalidatedJWTTokens.Get(grant.approver) {
		return false
	}
	if grant.loginRef != "" {
		// A password submission may have started just before the QR was
		// created, so its request might not contain the device cookie.
		if invalidatedJWTTokens.Get(grant.loginRef) ||
			invalidatedJWTTokens.Add(grant.loginRef, time.Now().Add(cookieTokenDuration+time.Minute)) != nil {
			return false
		}
	}
	return s.revokeClientBindings(r) == nil
}

// The polling client navigates once, after the session cookie has arrived.
// A normal form redirect would cause fetch to request the files page as well.
type deviceLoginResponse struct{ http.ResponseWriter }

func (w deviceLoginResponse) WriteHeader(status int) {
	if status == http.StatusFound {
		w.Header().Del("Location")
		status = http.StatusNoContent
	}
	w.ResponseWriter.WriteHeader(status)
}

func (s *httpdServer) pollDevice(w http.ResponseWriter, r *http.Request) {
	var in deviceInput
	cookie, err := r.Cookie(deviceCookie)
	if err != nil || json.NewDecoder(r.Body).Decode(&in) != nil {
		w.WriteHeader(http.StatusGone)
		return
	}
	ip := util.GetIPFromRemoteAddress(r.RemoteAddr)
	cancel := strings.HasSuffix(r.URL.Path, "/cancel")
	if !cancel && s.activeClientSession(r) != nil {
		s.devices.take(in.ID, cookie.Value, ip, true)
		w.WriteHeader(http.StatusConflict)
		return
	}
	grant, status := s.devices.take(in.ID, cookie.Value, ip, cancel)
	if a := requestAudit(r); a != nil {
		a.Flow = grant.auditRef
	}
	// The cookie expires on its own in two minutes. A late reply to cancel
	// or poll must not delete a replacement code's cookie in another tab.
	if status != http.StatusOK {
		// Only an explicit decline has this result from take. A later
		// account check can also return 403 without a user decision.
		if status == http.StatusForbidden {
			w.Header().Set("X-Device-Decision", "declined")
		}
		w.WriteHeader(status)
		return
	}
	// Also release the reservation on an unsuccessful account check.
	defer s.devices.take(in.ID, cookie.Value, ip, true)
	if invalidatedJWTTokens.Get(grant.approver) || common.Config.ExecutePostConnectHook(ip, common.ProtocolHTTP) != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	user, err := dataprovider.GetUserWithGroupSettings(grant.username, "")
	connID := common.ProtocolHTTP + "_" + xid.New().String()
	if err != nil || user.GetSignature() != grant.subject || checkHTTPClientUser(&user, r, connID, true, false) != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	defer user.CloseFs()
	if user.CheckFsRoot(connID) != nil || !time.Now().Before(grant.expires) || invalidatedJWTTokens.Get(grant.approver) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if !s.claimDeviceLogin(r, in.ID, grant) {
		w.WriteHeader(http.StatusGone)
		return
	}
	// Issue the regular WebClient cookie for this IP. Keep normal MFA, account
	// restrictions and the original session lifetime in force.
	w.Header().Del("Content-Type")
	s.loginUser(deviceLoginResponse{w}, r, &user, connID, ip, false, func(w http.ResponseWriter, _ *http.Request, _ *util.I18nError) { w.WriteHeader(403) })
}
