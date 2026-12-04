package httpapi

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func TestDeploymentPausePreservesUserSettingsAndLetsRequestsFinish(t *testing.T) {
	root := t.TempDir()
	cfg := testConfig()
	cfg.RootDir = root
	cfg.DataDir = root
	cfg.AccountsPath = filepath.Join(root, "accounts.json")
	cfg.ConfigPath = filepath.Join(root, "config.json")
	cfg.AuthKeysPath = filepath.Join(root, "keys.json")
	cfg.RegisterPath = filepath.Join(root, "register.json")
	cfg.GrokAccountsPath = filepath.Join(root, "grok_accounts.json")
	cfg.QueuePath = filepath.Join(root, "tasks.json")
	s := NewWithWorkers(cfg, false)
	defer s.ShutdownRegistration(context.Background())
	if _, err := s.registerStore.Update(map[string]any{"openai_survival": map[string]any{"enabled": true}, "grok_probe_scheduler": map[string]any{"enabled": true}}); err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(s.registerStore.Get())
	s.PauseDeployment(false)
	if !s.beginDeploymentBackground() {
		t.Fatal("background not admitted")
	}
	s.PauseDeployment(true)
	if s.beginDeploymentBackground() {
		t.Fatal("new timer admitted while paused")
	}
	if s.DeploymentStatus()["background"] != 1 {
		t.Fatal("existing background work lost")
	}
	s.endDeploymentBackground()
	after, _ := json.Marshal(s.registerStore.Get())
	if string(before) != string(after) {
		t.Fatal("deployment rewrote user schedule settings")
	}
	req := httptest.NewRequest("GET", "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer admin-secret")
	res := httptest.NewRecorder()
	s.Handler().ServeHTTP(res, req)
	if res.Code != 200 {
		t.Fatal("paused workers blocked business HTTP", res.Code)
	}
}

func TestDeploymentSealWaitsForDetachedWorkAndIsIrreversible(t *testing.T) {
	root := t.TempDir()
	cfg := testConfig()
	cfg.RootDir = root
	cfg.DataDir = root
	cfg.AccountsPath = filepath.Join(root, "accounts.json")
	cfg.ConfigPath = filepath.Join(root, "config.json")
	cfg.AuthKeysPath = filepath.Join(root, "keys.json")
	cfg.RegisterPath = filepath.Join(root, "register.json")
	cfg.GrokAccountsPath = filepath.Join(root, "grok_accounts.json")
	cfg.QueuePath = filepath.Join(root, "tasks.json")
	s := NewWithWorkers(cfg, false)
	release := make(chan struct{})
	s.launchDeploymentWork(func() { <-release })
	if s.SealDeployment(context.Background()) == nil {
		t.Fatal("detached work sealed")
	}
	close(release)
	end := time.Now().Add(time.Second)
	for s.DeploymentStatus()["detached"] != 0 && time.Now().Before(end) {
		time.Sleep(time.Millisecond)
	}
	if err := s.SealDeployment(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.PauseDeployment(false)
	if s.beginDeploymentBackground() {
		t.Fatal("retired runtime restarted timer")
	}
}

func TestBackupQuietPausesOnlyBackgroundAndAutoExpires(t *testing.T) {
	root := t.TempDir()
	cfg := testConfig()
	cfg.RootDir = root
	cfg.DataDir = root
	cfg.AccountsPath = filepath.Join(root, "accounts.json")
	cfg.ConfigPath = filepath.Join(root, "config.json")
	cfg.AuthKeysPath = filepath.Join(root, "keys.json")
	cfg.RegisterPath = filepath.Join(root, "register.json")
	cfg.GrokAccountsPath = filepath.Join(root, "grok_accounts.json")
	cfg.QueuePath = filepath.Join(root, "tasks.json")
	s := NewWithWorkers(cfg, false)
	defer s.ShutdownRegistration(context.Background())

	if _, err := s.registerStore.Update(map[string]any{"openai_survival": map[string]any{"enabled": true}, "grok_probe_scheduler": map[string]any{"enabled": true}}); err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(s.registerStore.Get())

	// Paused instance cannot acquire backup quiet lease.
	if _, err := s.BeginBackupQuiet(10 * time.Second); err == nil {
		t.Fatal("expected paused instance to reject backup quiet lease")
	}

	s.PauseDeployment(false)

	// Invalid TTL bounds are rejected.
	if _, err := s.BeginBackupQuiet(0); err == nil {
		t.Fatal("expected zero ttl to fail")
	}
	if _, err := s.BeginBackupQuiet(91 * time.Second); err == nil {
		t.Fatal("expected oversized ttl to fail")
	}

	// Simulate an already-running background scheduler before acquiring quiet lease.
	if !s.beginDeploymentBackground() {
		t.Fatal("background not admitted before quiet lease")
	}
	lease, err := s.BeginBackupQuiet(15 * time.Second)
	if err != nil {
		t.Fatalf("BeginBackupQuiet failed: %v", err)
	}
	token, _ := lease["token"].(string)
	if token == "" || lease["active"] != true || lease["busy"] != 1 {
		t.Fatalf("unexpected lease payload: %#v", lease)
	}
	if _, err := s.BeginBackupQuiet(15 * time.Second); err == nil {
		t.Fatal("expected overlapping backup quiet lease to fail")
	}

	// New background work and Adobe reconciliation are paused while quiet lease is active.
	if s.beginDeploymentBackground() {
		t.Fatal("background admitted during backup quiet lease")
	}
	if s.adobeReconciliationAllowed() {
		t.Fatal("adobe reconciliation allowed during backup quiet lease")
	}

	// User HTTP traffic and admin reads remain unaffected (never paused).
	req := httptest.NewRequest("GET", "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer admin-secret")
	res := httptest.NewRecorder()
	s.Handler().ServeHTTP(res, req)
	if res.Code != 200 {
		t.Fatalf("backup quiet blocked HTTP traffic: status=%d", res.Code)
	}

	// Draining in-flight background work drops busy to 0 without leaking token in status.
	s.endDeploymentBackground()
	status := s.BackupQuietStatus()
	if status["active"] != true || status["busy"] != 0 {
		t.Fatalf("expected active quiet status with busy=0, got %#v", status)
	}
	if _, leaked := status["token"]; leaked {
		t.Fatal("BackupQuietStatus leaked lease token")
	}

	// Wrong token cannot release the lease.
	if _, err := s.EndBackupQuiet("wrong-token"); err == nil {
		t.Fatal("wrong token released backup quiet lease")
	}
	if !s.backupQuietActive() {
		t.Fatal("lease deactivated by wrong token")
	}

	// Matching token releases immediately and resumes background work.
	released, err := s.EndBackupQuiet(token)
	if err != nil {
		t.Fatalf("EndBackupQuiet failed: %v", err)
	}
	if released["active"] != false {
		t.Fatalf("expected active=false after release, got %#v", released)
	}
	if !s.beginDeploymentBackground() {
		t.Fatal("background did not resume after release")
	}
	s.endDeploymentBackground()

	// Idempotent release after already released succeeds.
	if _, err := s.EndBackupQuiet(token); err != nil {
		t.Fatalf("idempotent release failed: %v", err)
	}

	// Auto-expiry resumes background admission even without explicit release.
	if _, err := s.BeginBackupQuiet(time.Second); err != nil {
		t.Fatalf("short BeginBackupQuiet failed: %v", err)
	}
	s.deployMu.Lock()
	s.backupQuietUntil = time.Now().Add(-time.Millisecond)
	s.deployMu.Unlock()
	if s.backupQuietActive() {
		t.Fatal("expired backup quiet lease remained active")
	}
	if !s.beginDeploymentBackground() {
		t.Fatal("background did not resume after lease expiry")
	}
	s.endDeploymentBackground()

	after, _ := json.Marshal(s.registerStore.Get())
	if string(before) != string(after) {
		t.Fatal("backup quiet lease modified persisted scheduler settings")
	}
}
