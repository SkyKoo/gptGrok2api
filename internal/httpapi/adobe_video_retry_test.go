package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/auucoder/gptgrok2api-go/internal/adobe"
	proxyruntime "github.com/auucoder/gptgrok2api-go/internal/proxy"
)

func TestAdobeSubmitInvalidatesMediaSessionOnSuccess(t *testing.T) {
	for _, kind := range []string{"image", "video"} {
		t.Run(kind, func(t *testing.T) {
			s := imageTaskTestServer(t)
			s.cfg.VideoDataDir = filepath.Join(s.cfg.DataDir, "videos")
			a := adobeReadyFixtureAccount(t, s)
			fixture := &adobeMediaCapture{video: kind == "video"}
			if kind == "video" {
				fixture.output = videoTestMP4("adobe-video", "invalidate")
			} else {
				fixture.output = adobeMediaPNG(t, 1024, 1024)
			}
			s.adobeClient = fixture.client(t)

			if kind == "video" {
				w := httptest.NewRecorder()
				s.Handler().ServeHTTP(w, adobeVideoMediaRequest(t, true, nil))
				if w.Code != http.StatusOK {
					t.Fatalf("video accept: %d %s", w.Code, w.Body.String())
				}
				var created videoJob
				if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
					t.Fatal(err)
				}
				got := waitAdobeVideoIdle(t, s, created.ID)
				if got.Status != "completed" {
					t.Fatalf("video failed: %+v", got.Error)
				}
			} else {
				w := imageTaskCall(s, http.MethodPost, "/api/image-tasks/generations", "api-secret", `{"client_task_id":"invalidate-img","model":"gemini-3.1-flash-image","prompt":"blue sphere","size":"1024x1024"}`)
				if w.Code != http.StatusAccepted {
					t.Fatalf("image accept: %d %s", w.Code, w.Body.String())
				}
				task := waitAdobeImage(t, s, "invalidate-img")
				if task.Status != "success" {
					t.Fatalf("image failed: %s", task.Error)
				}
			}

			updated, err := s.adobeStore.Get(a.ID)
			if err != nil {
				t.Fatal(err)
			}
			ctx, err := s.adobeAccountContext(context.Background(), updated)
			if err != nil {
				t.Fatal(err)
			}
			if s.adobeStore.MediaSessionReady(ctx, updated, 0) {
				t.Fatalf("media session remained cached after successful %s submission", kind)
			}
		})
	}
}

func TestAdobeVideoFast408RetriesOnceOnDifferentAccount(t *testing.T) {
	s := imageTaskTestServer(t)
	s.cfg.VideoDataDir = filepath.Join(s.cfg.DataDir, "videos")
	s.adobeStore.SetBrowserRefresher(adobeFixtureMediaRefresh)

	first := adobeSchedulingAccount(t, s, "acct-first", time.Now().Add(-3*time.Hour))
	second := adobeSchedulingAccount(t, s, "acct-second", time.Now().Add(-2*time.Hour))
	proxyA := "http://proxy-first.invalid:8080"
	proxyB := "http://proxy-second.invalid:8080"
	var err error
	if first, err = s.adobeStore.BindProxy(first.ID, proxyruntime.Binding{Reference: proxyA, Platform: "adobe", Purpose: "account", BoundAt: time.Now().UTC().Format(time.RFC3339Nano)}, "fixture A"); err != nil {
		t.Fatal(err)
	}
	if second, err = s.adobeStore.BindProxy(second.ID, proxyruntime.Binding{Reference: proxyB, Platform: "adobe", Purpose: "account", BoundAt: time.Now().UTC().Format(time.RFC3339Nano)}, "fixture B"); err != nil {
		t.Fatal(err)
	}
	first = warmAdobeFixtureAccount(t, s, first)
	second = warmAdobeFixtureAccount(t, s, second)

	var mu sync.Mutex
	var submitTokens []string
	var submitProxies []string
	mp4 := videoTestMP4("adobe-video", "retry-ok")
	s.adobeClient = adobe.NewClient(&http.Client{Transport: updateRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		status, body, mime := http.StatusOK, `{}`, "application/json"
		switch {
		case r.URL.Path == "/v2/models/generation-preflight":
			body = adobeFreePreflightFixture(true)
		case strings.HasSuffix(r.URL.Path, "/generate-async"):
			mu.Lock()
			auth := r.Header.Get("Authorization")
			endpoint, _ := proxyruntime.URLSelectionFromContext(r.Context())
			submitTokens = append(submitTokens, auth)
			submitProxies = append(submitProxies, endpoint)
			attempt := len(submitTokens)
			mu.Unlock()
			if attempt == 1 {
				status = http.StatusRequestTimeout
				body = `{"error_code":"timeout_error"}`
			} else {
				body = `{"links":{"result":{"href":"https://bks-epo8552.adobe.io/v2/jobs/result/retry-ok"}}}`
			}
		case strings.Contains(r.URL.Path, "/v2/jobs/result/"):
			body = `{"status":"COMPLETED","outputs":[{"video":{"presignedUrl":"https://pre-signed-firefly-prod.s3-accelerate.amazonaws.com/retry-ok.mp4"}}]}`
		case r.URL.Hostname() == "pre-signed-firefly-prod.s3-accelerate.amazonaws.com":
			body, mime = string(mp4), "video/mp4"
		default:
			t.Errorf("unexpected Adobe request path %s", r.URL.Path)
		}
		return &http.Response{
			StatusCode: status,
			ProtoMajor: 2,
			Header:     http.Header{"Content-Type": []string{mime}},
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    r,
		}, nil
	})})

	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, adobeVideoMediaRequest(t, true, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", w.Code, w.Body.String())
	}
	var created videoJob
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	got := waitAdobeVideoIdle(t, s, created.ID)
	if got.Status != "completed" {
		t.Fatalf("expected retry to complete video, got status=%s err=%+v", got.Status, got.Error)
	}
	retryKey := "video-" + created.ID + "-retry1"
	if got.Route == nil || got.Route.AccountID != second.ID || got.Route.JobKey != retryKey {
		t.Fatalf("unexpected final route: %+v", got.Route)
	}

	mu.Lock()
	if len(submitTokens) != 2 || submitTokens[0] == submitTokens[1] {
		t.Fatalf("expected 2 submits on distinct accounts, got %d", len(submitTokens))
	}
	if len(submitProxies) != 2 || submitProxies[0] != proxyA || submitProxies[1] != proxyB {
		t.Fatalf("expected attempt proxies [%s, %s], got %v", proxyA, proxyB, submitProxies)
	}
	mu.Unlock()

	// Original account remains locked as submission_unknown with persisted 408 trace.
	afterFirst, err := s.adobeStore.Get(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterFirst.Status != "submission_unknown" || afterFirst.InFlight != "video-"+created.ID {
		t.Fatalf("first account lost unknown lock: status=%s inflight=%s", afterFirst.Status, afterFirst.InFlight)
	}
	firstHandle, err := s.adobeStore.LoadJob("video-" + created.ID)
	if err != nil || firstHandle.Status != "SUBMISSION_UNKNOWN" || firstHandle.SubmissionDiagnostic == nil || firstHandle.SubmissionDiagnostic.HTTPStatus != http.StatusRequestTimeout {
		t.Fatalf("first attempt 408 trace not preserved: handle=%+v err=%v", firstHandle, err)
	}

	// Second account completed and was released cleanly.
	afterSecond, err := s.adobeStore.Get(second.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterSecond.InFlight != "" || afterSecond.Status == "submission_unknown" {
		t.Fatalf("second account not released after completion: status=%s inflight=%s", afterSecond.Status, afterSecond.InFlight)
	}
	secondHandle, err := s.adobeStore.LoadJob(retryKey)
	if err != nil || secondHandle.Status != "COMPLETED" {
		t.Fatalf("second attempt completed handle missing: handle=%+v err=%v", secondHandle, err)
	}

	if got.savedRecord == nil || got.savedRecord.Metrics["adobe_submit_retry_count"] != 1 || got.savedRecord.Metrics["adobe_submit_retry_outcome"] != "succeeded" {
		t.Fatalf("retry diagnostics missing from record: %+v", got.savedRecord)
	}
}

func TestAdobeVideoFast408StopsAfterSingleRetry(t *testing.T) {
	s := imageTaskTestServer(t)
	s.cfg.VideoDataDir = filepath.Join(s.cfg.DataDir, "videos")
	s.adobeStore.SetBrowserRefresher(adobeFixtureMediaRefresh)

	first := warmAdobeFixtureAccount(t, s, adobeSchedulingAccount(t, s, "acct-1", time.Now().Add(-4*time.Hour)))
	second := warmAdobeFixtureAccount(t, s, adobeSchedulingAccount(t, s, "acct-2", time.Now().Add(-3*time.Hour)))
	third := warmAdobeFixtureAccount(t, s, adobeSchedulingAccount(t, s, "acct-3", time.Now().Add(-2*time.Hour)))

	var mu sync.Mutex
	submits := 0
	s.adobeClient = adobe.NewClient(&http.Client{Transport: updateRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		status, body := http.StatusOK, adobeFreePreflightFixture(true)
		if strings.HasSuffix(r.URL.Path, "/generate-async") {
			mu.Lock()
			submits++
			mu.Unlock()
			status = http.StatusRequestTimeout
			body = `{"error_code":"timeout_error"}`
		}
		return &http.Response{
			StatusCode: status,
			ProtoMajor: 2,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    r,
		}, nil
	})})

	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, adobeVideoMediaRequest(t, true, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", w.Code, w.Body.String())
	}
	var created videoJob
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	got := waitAdobeVideoIdle(t, s, created.ID)
	if got.Status != "failed" || got.Error["upstream_status"] != http.StatusRequestTimeout {
		t.Fatalf("expected failure after 1 retry, got status=%s err=%+v", got.Status, got.Error)
	}
	mu.Lock()
	totalSubmits := submits
	mu.Unlock()
	if totalSubmits != 2 {
		t.Fatalf("expected exactly 2 submits (initial + 1 retry), got %d", totalSubmits)
	}

	a1, _ := s.adobeStore.Get(first.ID)
	a2, _ := s.adobeStore.Get(second.ID)
	a3, _ := s.adobeStore.Get(third.ID)
	if a1.Status != "submission_unknown" || a2.Status != "submission_unknown" {
		t.Fatalf("first two accounts must remain submission_unknown: a1=%s a2=%s", a1.Status, a2.Status)
	}
	if a3.InFlight != "" || a3.Status == "submission_unknown" {
		t.Fatalf("third account should not have been touched: status=%s inflight=%s", a3.Status, a3.InFlight)
	}
}

func TestAdobeVideoNon408AndSlow408DoNotRetry(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"access_error_403", http.StatusForbidden, `{"error_code":"access_error"}`},
		{"upstream_500", http.StatusInternalServerError, `{"error_code":"upstream_error"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := imageTaskTestServer(t)
			s.adobeStore.SetBrowserRefresher(adobeFixtureMediaRefresh)
			warmAdobeFixtureAccount(t, s, adobeSchedulingAccount(t, s, "acct-primary", time.Now().Add(-3*time.Hour)))
			spare := warmAdobeFixtureAccount(t, s, adobeSchedulingAccount(t, s, "acct-spare", time.Now().Add(-2*time.Hour)))

			var mu sync.Mutex
			submits := 0
			s.adobeClient = adobe.NewClient(&http.Client{Transport: updateRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				status, body := http.StatusOK, adobeFreePreflightFixture(true)
				if strings.HasSuffix(r.URL.Path, "/generate-async") {
					mu.Lock()
					submits++
					mu.Unlock()
					status, body = tc.status, tc.body
				}
				return &http.Response{
					StatusCode: status,
					ProtoMajor: 2,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
					Request:    r,
				}, nil
			})})

			w := httptest.NewRecorder()
			s.Handler().ServeHTTP(w, adobeVideoMediaRequest(t, true, nil))
			if w.Code != http.StatusOK {
				t.Fatalf("accept: %d %s", w.Code, w.Body.String())
			}
			var created videoJob
			if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
				t.Fatal(err)
			}
			got := waitAdobeVideoIdle(t, s, created.ID)
			if got.Status != "failed" {
				t.Fatalf("expected failed, got %s", got.Status)
			}
			mu.Lock()
			totalSubmits := submits
			mu.Unlock()
			if totalSubmits != 1 {
				t.Fatalf("unexpected retry on %s: submits=%d", tc.name, totalSubmits)
			}
			afterSpare, _ := s.adobeStore.Get(spare.ID)
			if afterSpare.InFlight != "" || afterSpare.Status == "submission_unknown" {
				t.Fatalf("spare account should remain idle: %+v", afterSpare)
			}
		})
	}

	t.Run("predicate_bounds", func(t *testing.T) {
		fastErr := &adobe.Error{Stage: "submit", Status: http.StatusRequestTimeout, Code: "timeout_error"}
		fastHandle := adobe.Job{SubmissionDiagnostic: &adobe.SubmissionDiagnostic{ResponseReceived: true, HTTPStatus: 408, ErrorCode: "timeout_error", ElapsedMS: 496}}
		if _, ok := adobeFast408Diagnostic(fastHandle, fastErr); !ok {
			t.Fatal("expected sub-5s 408 timeout_error without poll URL to be retryable")
		}
		slowHandle := adobe.Job{SubmissionDiagnostic: &adobe.SubmissionDiagnostic{ResponseReceived: true, HTTPStatus: 408, ErrorCode: "timeout_error", ElapsedMS: 5000}}
		if _, ok := adobeFast408Diagnostic(slowHandle, fastErr); ok {
			t.Fatal("slow 408 (>= 5s) must not retry")
		}
		withPoll := fastHandle
		withPoll.PollURL = "https://bks-epo8552.adobe.io/v2/jobs/result/abc"
		if _, ok := adobeFast408Diagnostic(withPoll, fastErr); ok {
			t.Fatal("408 with PollURL must not retry")
		}
		noResp := adobe.Job{SubmissionDiagnostic: &adobe.SubmissionDiagnostic{ResponseReceived: false, ElapsedMS: 100}}
		if _, ok := adobeFast408Diagnostic(noResp, fastErr); ok {
			t.Fatal("transport error without HTTP response must not retry")
		}
	})
}
