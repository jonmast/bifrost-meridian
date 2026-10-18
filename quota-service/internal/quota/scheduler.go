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

// pollFunc fetches from one source and stores what it got. A *degradedError
// means it stored some but not all of it: the poll counts as a success for
// scheduling and is still reported as the source's last error.
type pollFunc func(ctx context.Context, now time.Time) error

// degradedError wraps why a poll stored only part of what it should have.
type degradedError struct{ err error }

func (e *degradedError) Error() string { return e.err.Error() }
func (e *degradedError) Unwrap() error { return e.err }

// fetchFunc polls one Upstream's Quota and returns one sample per window. If
// some windows lack a utilization it returns the samples it has together with
// a *missingWindowsError: with at least one sample the poll is degraded, with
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

// pollQuota turns fetch into a pollFunc that stores the samples it returns.
func (s *Service) pollQuota(fetch fetchFunc) pollFunc {
	return func(ctx context.Context, now time.Time) error {
		samples, err := fetch(ctx, now)
		var missing *missingWindowsError
		if err != nil && !(errors.As(err, &missing) && len(samples) > 0) {
			return err
		}
		if err := s.store.insert(ctx, samples); err != nil {
			return err
		}
		if err != nil {
			return &degradedError{err}
		}
		return nil
	}
}

// source is one polled source and its schedule. Fields other than name,
// poll and reschedule are guarded by Service.mu.
type source struct {
	name       string
	poll       pollFunc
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

func newSource(name string, poll pollFunc) *source {
	return &source{name: name, poll: poll, reschedule: make(chan struct{}, 1)}
}

// schedule polls src whenever it is due, until ctx is done.
func (s *Service) schedule(ctx context.Context, src *source) {
	for ctx.Err() == nil {
		s.mu.Lock()
		due := src.nextDue
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-src.reschedule:
			continue
		case <-s.until(due):
		}
		s.mu.Lock()
		stillDue := !s.now().Before(src.nextDue)
		s.mu.Unlock()
		if stillDue {
			_ = s.poll(ctx, src, true, nil)
		}
	}
}

// poll polls src, joining any poll already in flight, and returns its error.
// If skip reports true (checked under s.mu), no poll starts and poll returns
// errSkipped. A poll with scheduled false (a refresh) doesn't count towards
// backoff when it fails.
func (s *Service) poll(ctx context.Context, src *source, scheduled bool, skip func() bool) error {
	s.mu.Lock()
	if c := src.inflight; c != nil {
		s.mu.Unlock()
		<-c.done
		return c.err
	}
	if skip != nil && skip() {
		s.mu.Unlock()
		return errSkipped
	}
	c := &pollCall{done: make(chan struct{})}
	src.inflight = c
	started := s.now()
	src.lastPollAt = started
	s.mu.Unlock()
	s.runPoll(ctx, src, c, started, scheduled)
	return c.err
}

func (s *Service) runPoll(ctx context.Context, src *source, c *pollCall, started time.Time, scheduled bool) {
	err := src.poll(ctx, started)
	var degraded *degradedError
	errors.As(err, &degraded)

	s.mu.Lock()
	defer s.mu.Unlock()
	c.err = err
	src.inflight = nil
	close(c.done)
	if err != nil && degraded == nil {
		if ctx.Err() != nil {
			return
		}
		if scheduled {
			src.failures++
			src.nextDue = started.Add(backoff(s.cfg.interval(src.name), src.failures))
		}
		s.log.Error("poll failed", "source", src.name, "error", err, "next_poll", src.nextDue)
		s.lastError[src.name] = err.Error()
	} else {
		src.failures = 0
		src.nextDue = started.Add(s.cfg.interval(src.name))
		if degraded != nil {
			s.log.Warn("poll degraded", "source", src.name, "error", err)
			s.lastError[src.name] = err.Error()
		} else {
			s.log.Info("polled", "source", src.name)
			delete(s.lastError, src.name)
		}
	}
	if !scheduled {
		// Wake the scheduler so it waits for the new nextDue.
		select {
		case src.reschedule <- struct{}{}:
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
