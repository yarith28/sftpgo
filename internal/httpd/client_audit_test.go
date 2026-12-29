// SPDX-License-Identifier: AGPL-3.0-only

package httpd

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/natefinch/lumberjack.v2"
)

func TestClientAuditSafeFields(t *testing.T) {
	updateWebClientURLs("/")
	var output bytes.Buffer
	const sentinel = "untrusted-input"
	for _, tc := range []struct {
		method, path   string
		code           int
		action, result string
	}{
		{"POST", webClientLoginPath, 200, "login", "rejected"},
		{"POST", webClientTwoFactorPath, 200, "login.mfa", "rejected"},
		{"POST", webClientFilePath, 507, "file.upload", "error"},
		{"GET", webClientFilesPath, 206, "file.open", "success"},
		{"POST", webBaseClientPath + "/device/poll", 202, "", ""},
		{"GET", webClientPingPath, 200, "", ""},
		{"GET", webBaseClientPath + "/unknown/" + sentinel, 403, "request", "denied"},
	} {
		output.Reset()
		r := httptest.NewRequest(tc.method, tc.path+"?path="+sentinel, strings.NewReader(sentinel))
		for _, k := range []string{"Authorization", "Cookie", "X-Forwarded-For", "X-Real-IP", "X-Request-ID", "User-Agent"} {
			r.Header.Set(k, sentinel)
		}
		r.RemoteAddr = "[2001:db8::4]:1234"
		clientAudit(&clientAuditLog{w: &output})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.code)
		})).ServeHTTP(httptest.NewRecorder(), r)
		if tc.action == "" {
			if output.Len() != 0 {
				t.Fatal("routine heartbeat logged")
			}
			continue
		}
		var got auditEvent
		if err := json.Unmarshal(output.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(output.String(), sentinel) || got.Action != tc.action || got.Outcome != tc.result || got.IP != "2001:db8::4" || got.Status != tc.code || got.Account != "" {
			t.Fatalf("invalid event for %s", tc.action)
		}
	}
}

func TestClientAuditAbortedStream(t *testing.T) {
	updateWebClientURLs("/")
	var output bytes.Buffer
	func() {
		defer func() {
			if recover() != http.ErrAbortHandler {
				t.Fatal("did not propagate stream abort")
			}
		}()
		clientAudit(&clientAuditLog{w: &output})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(206)
			panic(http.ErrAbortHandler)
		})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", webClientFilesPath, nil))
	}()
	var event auditEvent
	if err := json.Unmarshal(output.Bytes(), &event); err != nil || event.Outcome != "error" || event.Reason != "interrupted" || event.Status != 206 {
		t.Fatal("misreported partial response")
	}
}

func TestClientAuditRotation(t *testing.T) {
	root := t.TempDir()
	if _, err := openClientAudit("relative"); err == nil {
		t.Fatal("relative path accepted")
	}
	dir := filepath.Join(root, "logs")
	sink, err := openClientAudit(dir)
	if err != nil {
		t.Fatal(err)
	}
	rotating := sink.w.(*lumberjack.Logger)
	defer rotating.Close()
	if rotating.MaxBackups != 5 || rotating.MaxSize != 10 {
		t.Fatal("unexpected retention")
	}
	for i := 0; i < 2; i++ {
		if _, err = sink.w.Write([]byte("{}\n")); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err = rotating.Rotate(); err != nil {
				t.Fatal(err)
			}
		}
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 2 {
		t.Fatal("rotation failed")
	}
	for _, f := range files {
		st, err := f.Info()
		if err != nil || st.Mode().Perm()&0077 != 0 {
			t.Fatal("insecure permissions")
		}
	}
}

type auditUnavailable struct{}

func (auditUnavailable) Write(_ []byte) (int, error) { return 0, os.ErrPermission }

func TestClientAuditRecovery(t *testing.T) {
	updateWebClientURLs("/")
	log := &clientAuditLog{w: auditUnavailable{}}
	handler := clientAudit(log)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(201) }))
	send := func() {
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, httptest.NewRequest("POST", webClientFilePath, nil))
		if out.Code != 201 {
			t.Fatal("audit changed response")
		}
	}
	send()
	send()
	var output bytes.Buffer
	log.w = &output
	send()
	send()
	dec := json.NewDecoder(&output)
	for _, want := range []uint64{2, 0} {
		var ev auditEvent
		if err := dec.Decode(&ev); err != nil || ev.PriorWriteFailures != want {
			t.Fatal("incorrect count after recovery")
		}
	}
}
