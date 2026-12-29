// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5/middleware"
	"github.com/rs/xid"
	"gopkg.in/natefinch/lumberjack.v2"

	"github.com/drakkan/sftpgo/v2/internal/jwt"
	"github.com/drakkan/sftpgo/v2/internal/logger"
	"github.com/drakkan/sftpgo/v2/internal/util"
)

// Opt in with a dedicated local directory outside all served roots. Multiple
// bindings in a single process share one writer. No request data controls paths.
var auditFiles sync.Map

type clientAuditLog struct {
	mu     sync.Mutex
	w      io.Writer
	missed uint64
}

// A failed write cannot prevent a file operation or change its outcome.
// Report the gap on the next successful write, without exposing the error.
func (l *clientAuditLog) write(a auditEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	a.PriorWriteFailures = l.missed
	line, err := json.Marshal(a)
	if err == nil {
		line = append(line, '\n')
		var n int
		n, err = l.w.Write(line)
		if err == nil && n != len(line) {
			err = io.ErrShortWrite
		}
	}
	if err != nil {
		if l.missed == 0 {
			logger.Error(logSender, "", "WebClient audit write failed")
		}
		l.missed++
		return
	}
	l.missed = 0
}

func openClientAudit(dir string) (*clientAuditLog, error) {
	if !filepath.IsAbs(dir) {
		return nil, errors.New("WebClient audit needs an absolute directory")
	}
	dir = filepath.Clean(dir)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("WebClient audit requires a private directory")
	}
	file := filepath.Join(dir, "home.jsonl")
	if info, err = os.Lstat(file); err == nil && (!info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0) {
		return nil, errors.New("unsafe WebClient audit file")
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	v, _ := auditFiles.LoadOrStore(file, &clientAuditLog{w: &lumberjack.Logger{Filename: file, MaxSize: 10, MaxBackups: 5}})
	return v.(*clientAuditLog), nil
}

type auditKey struct{}
type auditEvent struct {
	Time               string `json:"time"`
	ID                 string `json:"id"`
	Flow               string `json:"flow,omitempty"`
	Area               string `json:"area"`
	IP                 string `json:"ip,omitempty"`
	Account            string `json:"account,omitempty"`
	Action             string `json:"action"`
	Outcome            string `json:"outcome"`
	Reason             string `json:"reason,omitempty"`
	Status             int    `json:"status"`
	Duration           int64  `json:"duration_ms"`
	start              time.Time
	PriorWriteFailures uint64 `json:"prior_write_failures,omitempty"`
	sink               *clientAuditLog
	queued             bool
}

func (a auditEvent) record(code int) {
	if code == 0 {
		code = 500
		a.Outcome = "error"
		a.Reason = "interrupted"
	}
	a.Time = time.Now().UTC().Format(time.RFC3339Nano)
	a.Duration = time.Since(a.start).Milliseconds()
	a.Status = code
	if a.Outcome == "" {
		switch {
		case code == 401 || code == 403 || code == 429:
			a.Outcome = "denied"
		case code >= 400:
			a.Outcome = "error"
		case code == 202:
			a.Outcome = "accepted"
		case code >= 300 && code != 304:
			a.Outcome = "redirect"
		default:
			a.Outcome = "success"
		}
	}
	if a.Reason == "" {
		a.Reason = map[int]string{
			400: "bad_request", 401: "authentication_required", 403: "forbidden", 404: "not_found",
			405: "method_not_allowed", 408: "timeout", 409: "conflict", 410: "expired_or_replaced",
			413: "too_large", 416: "invalid_range", 423: "busy", 429: "rate_limited",
			500: "internal_error", 502: "upstream_error", 503: "unavailable", 504: "timeout", 507: "storage_full",
		}[code]
	}
	a.sink.write(a)
}

func requestAudit(r *http.Request) *auditEvent {
	a, _ := r.Context().Value(auditKey{}).(*auditEvent)
	return a
}

func auditAuthenticated(r *http.Request) {
	if a := requestAudit(r); a != nil {
		if c, err := jwt.FromContext(r.Context()); err == nil {
			a.Account = c.Username
		}
	}
}

// Only emit fixed labels. Never serialize a URL, request body, cookie, code,
// user-supplied request ID, header, filename or raw server error.
func auditAction(r *http.Request) string {
	p := strings.TrimSuffix(r.URL.Path, "/")
	post := r.Method == http.MethodPost
	del := r.Method == http.MethodDelete
	if post {
		switch p {
		case webClientLoginPath:
			return "login"
		case webClientTwoFactorPath:
			return "login.mfa"
		case webClientTwoFactorRecoveryPath:
			return "login.recovery"
		case webChangeClientPwdPath:
			return "password.change"
		case webClientForgotPwdPath:
			return "password.request"
		case webClientResetPwdPath:
			return "password.reset"
		case webClientTOTPSavePath:
			return "mfa.change"
		case webClientTOTPValidatePath:
			return "mfa.verify"
		case webClientTOTPGeneratePath:
			return "mfa.setup"
		case webClientRecoveryCodesPath:
			return "mfa.recovery"
		case webClientProfilePath:
			return "profile.change"
		case webClientFilePath:
			return "file.upload"
		case webClientDirsPath:
			return "folder.create"
		case webClientFileActionsPath + "/copy":
			return "file.copy"
		case webClientFileActionsPath + "/move":
			return "file.move"
		case webClientDownloadZipPath:
			return "file.zip"
		case webBaseClientPath + "/device/start":
			return "qr.start"
		case webBaseClientPath + "/device/cancel":
			return "qr.cancel"
		case webBaseClientPath + "/device/review":
			return "qr.review"
		case webBaseClientPath + "/device/decide":
			return "qr.decision"
		case webBaseClientPath + "/device/poll":
			return "login.qr"
		}
	}
	if del {
		if p == webClientDirsPath {
			return "folder.delete"
		}
		if p == webClientFilesPath {
			return "file.delete"
		}
	}
	switch p {
	case webClientLogoutPath:
		return "logout"
	case webClientFilesPath:
		return "file.open"
	case webClientFilePath:
		return "file.download"
	case webClientDirsPath:
		return "folder.list"
	case webClientViewPDFPath, webClientGetPDFPath, webClientEditFilePath:
		return "file.preview"
	}
	if p == webClientSharePath && post {
		return "share.create"
	}
	if strings.HasPrefix(p, webClientSharePath+"/") {
		if del {
			return "share.delete"
		}
		if post {
			return "share.update"
		}
		return "share.access"
	}
	if p == webClientSharePath || p == webClientSharesPath || p == webClientSharesPath+jsonAPISuffix {
		return "share.access"
	}
	if strings.HasPrefix(p, webClientTasksPath+"/") {
		return "task.status"
	}
	return "request"
}

func clientAudit(sink *clientAuditLog) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.URL.Path, webBaseClientPath+"/") {
				next.ServeHTTP(w, r)
				return
			}
			a := &auditEvent{sink: sink, start: time.Now(), Area: "home", Action: auditAction(r), ID: xid.New().String()}
			// parseHeaders has already applied the configured trusted proxy policy.
			if ip, err := netip.ParseAddr(util.GetIPFromRemoteAddress(r.RemoteAddr)); err == nil {
				a.IP = ip.Unmap().String()
			}
			out := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
			done := false
			defer func() {
				code := out.Status()
				if !done {
					a.Outcome = "error"
					a.Reason = "interrupted"
					if code == 0 {
						code = 500
					}
				} else if a.queued || (a.Action == "login.qr" && code == 202) ||
					((a.Action == "request" || a.Action == "task.status") && code < 400) {
					return
				}
				if code == 0 {
					code = 200
				}
				if done && code < 400 && a.Outcome == "" {
					switch a.Action {
					case "login", "login.mfa", "login.recovery", "password.reset", "password.change", "share.create", "share.update":
						if code >= 300 {
							a.Outcome = "redirect"
						} else {
							a.Outcome = "rejected"
							a.Reason = "form_not_accepted"
						}
					case "password.request":
						a.Outcome = "submitted"
					}
				}
				a.record(code)
			}()
			next.ServeHTTP(out, r.WithContext(context.WithValue(r.Context(), auditKey{}, a)))
			done = true
		})
	}
}

// The request only queued the operation. Take a value copy before the
// goroutine starts so final results never retain the request or depend on polling.
func auditJob(r *http.Request) func(int) {
	a := requestAudit(r)
	if a == nil {
		return nil
	}
	a.queued = true
	a.record(http.StatusAccepted)
	event := *a
	return func(code int) { event.record(code) }
}
