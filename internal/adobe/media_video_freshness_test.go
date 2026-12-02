package adobe

import (
	"context"
	"testing"
	"time"
)

func TestPrepareMediaForTaskWithMaxAgeRefreshesStaleSession(t *testing.T) {
	s, a := idleMediaStore(t)
	calls := 0
	s.SetBrowserRefresher(func(ctx context.Context, current Account) (Account, error) {
		calls++
		return freshMediaAccount(current), nil
	})
	warmed, err := s.WarmMediaSession(mediaTestContext(), a.ID, a.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("unexpected warm calls: %d", calls)
	}

	// Simulate a background-warmed session that is still inside the 5m general
	// window but older than the 30s video freshness limit.
	s.mu.Lock()
	r := s.mediaReady[warmed.ID]
	r.ReadyAt = time.Now().Add(-(MediaSessionVideoMaxAge + 15*time.Second))
	s.mediaReady[warmed.ID] = r
	s.mu.Unlock()

	if !s.MediaSessionReady(mediaTestContext(), warmed, 0) {
		t.Fatal("expected session to remain ready under general 5m reuse window")
	}
	if s.MediaSessionReadyWithMaxAge(mediaTestContext(), warmed, 0, MediaSessionVideoMaxAge) {
		t.Fatal("expected aged session to be rejected under video maxAge window")
	}

	reserved, err := s.Reserve("video-stale-cache-task")
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := s.PrepareMediaForTaskWithMaxAge(mediaTestContext(), reserved.InFlight, reserved.ID, reserved.Revision, MediaSessionVideoMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || fresh.Revision != reserved.Revision+1 {
		t.Fatalf("expected fresh browser collection on stale video cache: calls=%d rev=%d->%d", calls, reserved.Revision, fresh.Revision)
	}
}
