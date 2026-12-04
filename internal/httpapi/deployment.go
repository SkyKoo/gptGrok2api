package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"

	"github.com/auucoder/gptgrok2api-go/internal/tasks"
)

const maxBackupQuietTTL = 90 * time.Second

func (s *Server) backupQuietActiveLocked(now time.Time) bool {
	return !s.backupQuietUntil.IsZero() && now.Before(s.backupQuietUntil)
}

func (s *Server) backupQuietActive() bool {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	return s.backupQuietActiveLocked(time.Now())
}

func (s *Server) beginBackupQuietSurvival() {
	s.deployMu.Lock()
	s.backupQuietSurvival++
	s.deployMu.Unlock()
}

func (s *Server) endBackupQuietSurvival() {
	s.deployMu.Lock()
	s.backupQuietSurvival--
	s.deployMu.Unlock()
}

func (s *Server) backupQuietStatusLocked(now time.Time) map[string]any {
	active := s.backupQuietActiveLocked(now)
	expiresAt := ""
	if active {
		expiresAt = s.backupQuietUntil.UTC().Format(time.RFC3339)
	}
	return map[string]any{
		"active":            active,
		"expires_at":        expiresAt,
		"background_active": s.deployBackground,
		"survival_active":   s.backupQuietSurvival,
		"busy":              s.deployBackground + s.backupQuietSurvival,
	}
}

// BackupQuietStatus reports in-memory backup quiet lease state and active
// periodic background writers without touching disk or request admission.
func (s *Server) BackupQuietStatus() map[string]any {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	return s.backupQuietStatusLocked(time.Now())
}

// BeginBackupQuiet acquires a bounded in-memory lease that pauses only
// periodic background schedulers so online backups can observe a quiet state
// without pausing user traffic or modifying persistent config/slot files.
func (s *Server) BeginBackupQuiet(ttl time.Duration) (map[string]any, error) {
	if ttl < time.Second || ttl > maxBackupQuietTTL {
		return nil, errors.New("backup quiet ttl must be between 1s and 90s")
	}
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return nil, errors.New("failed to generate backup quiet token")
	}
	token := hex.EncodeToString(buf)
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	if s.deploySealed {
		return nil, errors.New("instance is sealed")
	}
	if s.deployPaused {
		return nil, errors.New("instance is paused for deployment")
	}
	now := time.Now()
	if s.backupQuietActiveLocked(now) {
		return nil, errors.New("backup quiet lease already active")
	}
	s.backupQuietToken = token
	s.backupQuietUntil = now.Add(ttl)
	status := s.backupQuietStatusLocked(now)
	status["token"] = token
	return status, nil
}

// EndBackupQuiet releases an active backup quiet lease if the caller owns the
// token; an already-expired or already-released lease succeeds idempotently.
func (s *Server) EndBackupQuiet(token string) (map[string]any, error) {
	if token == "" {
		return nil, errors.New("backup quiet token required")
	}
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	now := time.Now()
	if s.backupQuietActiveLocked(now) {
		if s.backupQuietToken != token {
			return nil, errors.New("backup quiet token mismatch")
		}
		s.backupQuietUntil = time.Time{}
		s.backupQuietToken = ""
	} else {
		s.backupQuietUntil = time.Time{}
		s.backupQuietToken = ""
	}
	return s.backupQuietStatusLocked(now), nil
}

func (s *Server) beginDeploymentBackground() bool {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	if s.deployPaused || s.deploySealed || s.backupQuietActiveLocked(time.Now()) {
		return false
	}
	s.deployBackground++
	return true
}
func (s *Server) endDeploymentBackground() {
	s.deployMu.Lock()
	s.deployBackground--
	s.deployMu.Unlock()
}

// PauseDeployment changes admission only. It does not cancel admitted work or
// rewrite any user's scheduler switch/next-run time.
func (s *Server) PauseDeployment(paused bool) {
	s.deployMu.Lock()
	if s.deploySealed {
		s.deployMu.Unlock()
		return
	}
	s.deployPaused = paused
	s.deployMu.Unlock()
	if q, ok := s.taskQueue.(interface{ SetDeploymentPaused(bool) }); ok {
		q.SetDeploymentPaused(paused)
	}
}

func deploymentPending(status string) bool {
	switch status {
	case "", "queued", "pending", "running", "processing", "in_progress":
		return true
	}
	return false
}

// DeploymentStatus includes work that outlives its submitting HTTP request.
// Only counts leave this boundary; never expose account/session information.
func (s *Server) DeploymentStatus() map[string]int {
	s.deployMu.Lock()
	background := s.deployBackground
	detached := s.deployDetached
	s.deployMu.Unlock()
	counts := map[string]int{"background": background, "detached": detached}
	if s.freeRegister.Snapshot()["running"] == true {
		counts["openai_registration"]++
	}
	if s.adobeRegister != nil && s.adobeRegister.Snapshot()["running"] == true {
		counts["adobe_registration"]++
	}
	if s.grokRegister.Snapshot()["running"] == true {
		counts["grok_registration"]++
	}
	if s.registerRuntime.Status("openai")["running"] == true {
		counts["legacy_registration"]++
	}
	s.survivalMu.RLock()
	if s.survivalRunning {
		counts["survival"]++
	}
	s.survivalMu.RUnlock()
	s.imageTaskMu.RLock()
	for _, job := range s.imageTasks {
		if deploymentPending(job.Status) {
			counts["images"]++
		}
	}
	s.imageTaskMu.RUnlock()
	s.fileTaskMu.RLock()
	for _, job := range s.fileTasks {
		if deploymentPending(job.Status) {
			counts["files"]++
		}
	}
	s.fileTaskMu.RUnlock()
	s.videoMu.RLock()
	for _, job := range s.videoJobs {
		if deploymentPending(job.Status) {
			counts["videos"]++
		}
	}
	s.videoMu.RUnlock()
	s.refreshMu.RLock()
	for _, job := range s.refreshProgress {
		if !job.Done {
			counts["refresh"]++
		}
	}
	s.refreshMu.RUnlock()
	s.reloginMu.RLock()
	for _, job := range s.reloginProgress {
		if !job.Done {
			counts["relogin"]++
		}
	}
	s.reloginMu.RUnlock()
	s.twofaMu.Lock()
	for _, job := range s.twofaTasks {
		if job.Status == "running" {
			counts["twofa"]++
		}
	}
	s.twofaMu.Unlock()
	s.codexMu.RLock()
	for _, job := range s.codexProgress {
		if started, err := time.Parse(time.RFC3339Nano, job.StartedAt); job.Status == "running" && (err != nil || time.Since(started) < s.codexLogin.TTL) {
			counts["codex"]++
		}
	}
	s.codexMu.RUnlock()
	s.modelRefreshMu.Lock()
	counts["models"] = len(s.modelRefreshing)
	s.modelRefreshMu.Unlock()
	if q, ok := s.taskQueue.(interface{ DeploymentActive() int }); ok {
		counts["queue"] = q.DeploymentActive()
	} else {
		counts["unknown_queue"]++
	}
	s.grokOAuthActions.Range(func(_, _ any) bool { counts["oauth_actions"]++; return true })
	s.cpaSyncing.Range(func(_, _ any) bool { counts["cpa_sync"]++; return true })
	for _, item := range s.external.listSub() {
		if item.ImportJob != nil && deploymentPending(stringValue(item.ImportJob["status"])) {
			counts["imports"]++
		}
	}
	counts["device_sessions"] = s.deviceOAuth.ActiveSessions()
	counts["openai_sessions"] = s.openAILogin.ActiveSessions()
	counts["codex_sessions"] = s.codexLogin.ActiveSessions() + s.codexProtocolLogin.ActiveSessions()
	return counts
}

// Check before workers start, while the process holds the exclusive data lease.
func (s *Server) DeploymentReady() error {
	if s.mailboxInitErr != nil {
		return errors.New("mailbox database unavailable")
	}
	if s.cfg.MailboxDatabaseURL != "" && s.mailboxStore == nil {
		return errors.New("mailbox database unavailable")
	}
	if _, err := s.store.AccountList(); err != nil {
		return errors.New("account storage unavailable")
	}
	if _, err := s.grokRuntimeStore.AccountList(); err != nil {
		return errors.New("Grok runtime storage unavailable")
	}
	if s.adobeStore != nil {
		if _, err := s.adobeStore.List(); err != nil {
			return errors.New("Adobe account storage unavailable")
		}
	}
	if s.adobeReloginJobs != nil {
		if _, err := s.adobeReloginJobs.List(""); err != nil {
			return errors.New("Adobe relogin journal unavailable")
		}
	}
	if s.adobeRegister != nil && s.adobeRegister.Snapshot()["error"] != nil {
		return errors.New("Adobe registration journal unavailable")
	}
	if s.freeRegister.Snapshot()["error"] != nil || s.grokRegister.Snapshot()["error"] != nil {
		return errors.New("registration journal unavailable")
	}
	if s.imageTaskLoadErr != nil {
		return errors.New("image journal unavailable")
	}
	if s.videoLoadErr != nil {
		return errors.New("video journal unavailable")
	}
	if s.cfg.QueueBackend == "redis" {
		if _, ok := s.taskQueue.(*tasks.RedisQueue); !ok {
			return errors.New("Redis queue unavailable")
		}
	}
	return nil
}

// Count detached work before its submitting HTTP handler can return.
func (s *Server) launchDeploymentWork(run func()) {
	s.deployMu.Lock()
	s.deployDetached++
	s.deployMu.Unlock()
	go func() { defer func() { s.deployMu.Lock(); s.deployDetached--; s.deployMu.Unlock() }(); run() }()
}

// SealDeployment is irreversible in this process. All future request admission
// is fenced by Instance before this method can release the writer lease.
func (s *Server) SealDeployment(ctx context.Context) error {
	for _, count := range s.DeploymentStatus() {
		if count != 0 {
			return errors.New("work still active")
		}
	}
	s.deployMu.Lock()
	if !s.deployPaused || s.deployBackground != 0 || s.deployDetached != 0 {
		s.deployMu.Unlock()
		return errors.New("runtime not paused")
	}
	s.deploySealed = true
	s.deployMu.Unlock()
	if q, ok := s.taskQueue.(interface{ StopDeployment() }); ok {
		q.StopDeployment()
	}
	s.deployStopOnce.Do(func() { close(s.probeStop) })
	if err := s.store.SealAccounts(); err != nil {
		return err
	}
	if err := s.grokRuntimeStore.SealAccounts(); err != nil {
		return err
	}
	return s.ShutdownRegistration(ctx)
}
