// Command pocket-id swaps Pocket ID access tokens for Virtual Keys.
package main

import (
	"os"
	"sync/atomic"

	"github.com/jonmast/bifrost-meridian/plugins/internal/pocketid"
	"github.com/maximhq/bifrost/core/schemas"
)

var plugin atomic.Pointer[pocketid.Plugin]

// Init loads the Plugin config. It may run again on reload while hooks run.
func Init(config any) error {
	p, err := pocketid.New(config, os.Getenv, os.Stderr)
	if err != nil {
		return err
	}
	plugin.Store(p)
	return nil
}

func GetName() string { return pocketid.Name }

func HTTPTransportPreAuthHook(ctx *schemas.BifrostContext, req *schemas.HTTPRequest) (*schemas.HTTPResponse, error) {
	p := plugin.Load()
	if p == nil {
		return nil, nil
	}
	return p.HTTPTransportPreAuthHook(ctx, req)
}

// HTTPTransportResponseHeadersHook drops a cached Virtual Key value when the
// response shows Bifrost could not use it.
func HTTPTransportResponseHeadersHook(ctx *schemas.BifrostContext, req *schemas.HTTPRequest, resp *schemas.HTTPResponseMetadata) error {
	p := plugin.Load()
	if p == nil {
		return nil
	}
	return p.HTTPTransportResponseHeadersHook(ctx, req, resp)
}

// PostLLMHook drops a cached Virtual Key value when governance resolved it
// under another name, so a renamed key is refetched.
func PostLLMHook(ctx *schemas.BifrostContext, resp *schemas.BifrostResponse, bifrostErr *schemas.BifrostError) (*schemas.BifrostResponse, *schemas.BifrostError, error) {
	p := plugin.Load()
	if p == nil {
		return resp, bifrostErr, nil
	}
	return p.PostLLMHook(ctx, resp, bifrostErr)
}

func Cleanup() error { return nil }

func main() {}
