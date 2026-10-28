package pocketid

import "time"

// SetKeyClock pins the clock the signing-key cache reads instead of time.Now.
// Set it before requests reach the Plugin; each Plugin has its own clock, so
// tests can run in parallel.
func SetKeyClock(p *Plugin, now func() time.Time) {
	p.signingKeys.clock = now
}
