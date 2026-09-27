// Command hello-world is the canary Plugin. It stays in every Gateway image.
package main

import (
	"github.com/jonmast/bifrost-meridian/plugins/internal/helloworld"
	"github.com/maximhq/bifrost/core/schemas"
)

func Init(config any) error { return nil }

func GetName() string { return helloworld.Name }

func PreLLMHook(ctx *schemas.BifrostContext, req *schemas.BifrostRequest) (*schemas.BifrostRequest, *schemas.LLMPluginShortCircuit, error) {
	helloworld.StampUpstreamHeader(ctx)
	return req, nil, nil
}

func PostLLMHook(ctx *schemas.BifrostContext, resp *schemas.BifrostResponse, bifrostErr *schemas.BifrostError) (*schemas.BifrostResponse, *schemas.BifrostError, error) {
	return resp, bifrostErr, nil
}

func Cleanup() error { return nil }

func main() {}
