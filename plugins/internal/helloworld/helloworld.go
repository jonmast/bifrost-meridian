// Package helloworld is the canary Plugin's logic: it stamps a known header on
// every request the Gateway sends to an Upstream, proving Plugins load and run.
package helloworld

import (
	"github.com/maximhq/bifrost/core/schemas"
)

const (
	Name        = "hello-world"
	HeaderName  = "x-bifrost-meridian-canary"
	HeaderValue = "hello-world"
)

// StampUpstreamHeader adds the canary header to the extra headers Bifrost
// forwards to the Upstream, preserving any headers already set.
func StampUpstreamHeader(ctx *schemas.BifrostContext) {
	headers := map[string][]string{}
	if existing, ok := ctx.Value(schemas.BifrostContextKeyExtraHeaders).(map[string][]string); ok {
		for k, v := range existing {
			headers[k] = v
		}
	}
	headers[HeaderName] = []string{HeaderValue}
	ctx.SetValue(schemas.BifrostContextKeyExtraHeaders, headers)
}
