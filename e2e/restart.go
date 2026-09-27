//go:build e2e

package e2e

import (
	"context"
	"testing"
	"time"
)

// Restart stops and starts the Gateway container, keeping its dependencies,
// and waits for it to be healthy again. The host port may change, so URL is
// refreshed.
func (g *Gateway) Restart(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	timeout := 30 * time.Second
	if err := g.container.Stop(ctx, &timeout); err != nil {
		t.Fatalf("stop Gateway: %v", err)
	}
	// Start re-runs the container's wait strategy (/health).
	if err := g.container.Start(ctx); err != nil {
		t.Fatalf("start Gateway: %v", err)
	}
	endpoint, err := g.container.PortEndpoint(ctx, gatewayPort, "http")
	if err != nil {
		t.Fatal(err)
	}
	g.URL = endpoint
}
