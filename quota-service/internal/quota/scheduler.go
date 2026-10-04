package quota

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// maxBackoff caps the delay between scheduled polls after failures.
	maxBackoff = 30 * time.Minute
	// refreshMinGap is the minimum time between polls started by a refresh.
	refreshMinGap = 30 * time.Second
)

// errSkipped is returned by poll when its skip check declines to poll.
var errSkipped = errors.New("poll skipped")

// fetchFunc polls one Upstream and returns one sample per window. If some
// windows lack a utilization it returns the samples it has together with a
// *missingWindowsError: with at least one sample the poll is degraded, with
// none it failed.
type fetchFunc func(ctx context.Context, now time.Time) ([]Sample, error)

// missingWindowsError names the windows a poll returned no utilization for.
type missingWindowsError struct {
	source  string
	windows []string
}

func (e *missingWindowsError) Error() string {
	names := strings.Join(e.windows, " and ")
	if n := len(e.windows); n > 2 {
		names = strings.Join(e.windows[:n-1], ", ") + " and " + e.windows[n-1]
	}
	return fmt.Sprintf("%s: response lacks %s utilization", e.source, names)
}

// missingWindows returns a *missingWindowsError naming windows, or nil if
// there are none.
func missingWindows(source string, windows []string) error {
	if len(windows) == 0 {
		return nil
	}
	return &missingWindowsError{source: source, windows: windows}
}

// upstream is one polled Upstream and its schedule. Fields other than name,
// fetch and reschedule are guarded by Service.mu.
type upstream struct {
	name       string
	fetch      fetchFunc
	reschedule chan struct{}

	nextDue    time.Time
	failures   int
	lastPollAt time.Time
	inflight   *pollCall
}

// pollCall is one in-flight poll, shared by everyone who asks for it.
type pollCall struct {
	done chan struct{}
	err  error
}

func newUpstream(name string, fetch fetchFunc) *upstream {
	return &upstream{name: name, fetch: fetch, reschedule: make(chan struct{}, 1)}
}

// schedule polls u whenever it is due, until ctx is done.
func (s *Service) schedule(ctx context.Context, u *upstream) {
	for ctx.Err() == nil {
		s.mu.Lock()
		due := u.nextDue
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-u.reschedule:
			continue
		case <-s.until(due):
		}
		s.mu.Lock()
		stillDue := !s.now().Before(u.nextDue)
		s.mu.Unlock()
		if stillDue {
			_ = s.poll(ctx, u, true, nil)
		}
	}
}

// poll polls u, joining any poll already in flight, and returns its error.
// If skip reports true (checked under s.mu), no poll starts and poll returns
// errSkipped. A poll with scheduled false (a refresh) doesn't count towards
// backoff when it fails.
func (s *Service) poll(ctx context.Context, u *upstream, scheduled bool, skip func() bool) error {
	s.mu.Lock()
	if c := u.inflight; c != nil {
		s.mu.Unlock()
		<-c.done
		return c.err
	}
	if skip != nil && skip() {
		s.mu.Unlock()
		return errSkipped
	}
	c := &pollCall{done: make(chan struct{})}
	u.inflight = c
	started := s.now()
	u.lastPollAt = started
	s.mu.Unlock()
	s.runPoll(ctx, u, c, started, scheduled)
	return c.err
}

func (s *Service) runPoll(ctx context.Context, u *upstream, c *pollCall, started time.Time, scheduled bool) {
	samples, err := u.fetch(ctx, started)
	var missing *missingWindowsError
	degraded := errors.As(err, &missing) && len(samples) > 0
	if err == nil || degraded {
		if ierr := s.store.insert(ctx, samples); ierr != nil {
			err, degraded = ierr, false
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	c.err = err
	u.inflight = nil
	close(c.done)
	if err != nil && !degraded {
		if ctx.Err() != nil {
			return
		}
		if scheduled {
			u.failures++
			u.nextDue = started.Add(backoff(s.cfg.interval(u.name), u.failures))
		}
		s.log.Error("quota poll failed", "upstream", u.name, "error", err, "next_poll", u.nextDue)
		s.lastError[u.name] = err.Error()
	} else {
		u.failures = 0
		u.nextDue = started.Add(s.cfg.interval(u.name))
		if degraded {
			s.log.Warn("quota poll degraded", "upstream", u.name, "windows", len(samples), "error", err)
			s.lastError[u.name] = err.Error()
		} else {
			s.log.Info("quota polled", "upstream", u.name, "windows", len(samples))
			delete(s.lastError, u.name)
		}
	}
	if !scheduled {
		// Wake the scheduler so it waits for the new nextDue.
		select {
		case u.reschedule <- struct{}{}:
		default:
		}
	}
}

// until returns a channel that fires once the Clock reaches at.
func (s *Service) until(at time.Time) <-chan time.Time {
	d := at.Sub(s.now())
	if d <= 0 {
		ch := make(chan time.Time, 1)
		ch <- at
		return ch
	}
	return s.after(d)
}

// backoff is the delay before the next scheduled poll after failures
// consecutive failures: interval doubled per failure, capped at maxBackoff.
func backoff(interval time.Duration, failures int) time.Duration {
	d := interval
	for i := 0; i < failures && d < maxBackoff; i++ {
		d *= 2
	}
	return min(d, maxBackoff)
}
