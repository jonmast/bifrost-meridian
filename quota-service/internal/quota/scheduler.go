package quota

import (
	"context"
	"time"
)

const (
	// maxBackoff caps the delay between scheduled polls after failures.
	maxBackoff = 30 * time.Minute
	// refreshMinGap is the minimum time between polls started by a refresh.
	refreshMinGap = 30 * time.Second
)

// Timer returns a channel that fires once the Clock reaches at.
type Timer func(at time.Time) <-chan time.Time

// fetchFunc polls one Upstream and returns one sample per window.
type fetchFunc func(ctx context.Context, now time.Time) ([]Sample, error)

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
		case <-s.timer(due):
		}
		s.mu.Lock()
		stillDue := !s.now().Before(u.nextDue)
		s.mu.Unlock()
		if stillDue {
			s.poll(ctx, u)
		}
	}
}

// poll polls u, joining any poll already in flight, and returns its error.
func (s *Service) poll(ctx context.Context, u *upstream) error {
	s.mu.Lock()
	if c := u.inflight; c != nil {
		s.mu.Unlock()
		<-c.done
		return c.err
	}
	c := s.startPoll(u)
	s.mu.Unlock()
	s.runPoll(ctx, u, c)
	return c.err
}

// startPoll registers a new in-flight poll for u. Caller holds s.mu.
func (s *Service) startPoll(u *upstream) *pollCall {
	c := &pollCall{done: make(chan struct{})}
	u.inflight = c
	u.lastPollAt = s.now()
	return c
}

func (s *Service) runPoll(ctx context.Context, u *upstream, c *pollCall) {
	started := u.lastPollAt // written under s.mu by startPoll; stable while inflight
	samples, err := u.fetch(ctx, started)
	if err == nil {
		err = s.store.insert(ctx, samples)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	c.err = err
	u.inflight = nil
	close(c.done)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		u.failures++
		u.nextDue = started.Add(backoff(s.cfg.PollInterval, u.failures))
		s.log.Error("quota poll failed", "upstream", u.name, "error", err, "next_poll", u.nextDue)
		s.lastError[u.name] = err.Error()
	} else {
		u.failures = 0
		u.nextDue = started.Add(s.cfg.PollInterval)
		s.log.Info("quota polled", "upstream", u.name, "windows", len(samples))
		delete(s.lastError, u.name)
	}
	select {
	case u.reschedule <- struct{}{}:
	default:
	}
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
