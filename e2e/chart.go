//go:build e2e

package e2e

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"

	"gopkg.in/yaml.v3"
)

// rendered is what the harness needs from `helm template`: the Gateway's
// config.json and the environment Kubernetes would give its container.
type rendered struct {
	ConfigJSON []byte
	Env        []envVar
}

type envVar struct {
	Name      string
	Value     string
	SecretRef *secretRef // set when the value comes from a Secret
}

type secretRef struct {
	Name, Key string
	Optional  bool
}

type k8sObject struct {
	Kind     string                `yaml:"kind"`
	Metadata struct{ Name string } `yaml:"metadata"`
	Data     map[string]string     `yaml:"data"`
	Spec     struct {
		Template struct {
			Spec struct {
				Containers []struct {
					Name string `yaml:"name"`
					Env  []struct {
						Name      string `yaml:"name"`
						Value     string `yaml:"value"`
						ValueFrom *struct {
							SecretKeyRef *struct {
								Name     string `yaml:"name"`
								Key      string `yaml:"key"`
								Optional bool   `yaml:"optional"`
							} `yaml:"secretKeyRef"`
						} `yaml:"valueFrom"`
					} `yaml:"env"`
				} `yaml:"containers"`
			} `yaml:"spec"`
		} `yaml:"template"`
	} `yaml:"spec"`
}

// renderChart runs `helm template` on chartDir with the given values files
// (later files win) and extracts the Gateway's config.json and container env.
func renderChart(chartDir string, valuesFiles []string) (*rendered, error) {
	args := []string{"template", "e2e", chartDir}
	for _, f := range valuesFiles {
		args = append(args, "-f", f)
	}
	cmd := exec.Command("helm", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("helm %s: %w\n%s", strings.Join(args, " "), err, stderr.String())
	}

	var r rendered
	var gatewayContainers int
	dec := yaml.NewDecoder(bytes.NewReader(out))
	for {
		var obj k8sObject
		if err := dec.Decode(&obj); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, fmt.Errorf("parse rendered manifests: %w", err)
		}
		switch obj.Kind {
		case "ConfigMap":
			if cfg, ok := obj.Data["config.json"]; ok {
				if r.ConfigJSON != nil {
					return nil, errors.New("more than one ConfigMap holds config.json")
				}
				r.ConfigJSON = []byte(cfg)
			}
		case "Deployment", "StatefulSet":
			for _, c := range obj.Spec.Template.Spec.Containers {
				if c.Name != "bifrost" {
					continue
				}
				gatewayContainers++
				for _, e := range c.Env {
					v := envVar{Name: e.Name, Value: e.Value}
					if e.ValueFrom != nil {
						ref := e.ValueFrom.SecretKeyRef
						if ref == nil {
							return nil, fmt.Errorf("env %s: only secretKeyRef valueFrom is supported", e.Name)
						}
						v.SecretRef = &secretRef{Name: ref.Name, Key: ref.Key, Optional: ref.Optional}
					}
					r.Env = append(r.Env, v)
				}
			}
		}
	}
	if r.ConfigJSON == nil {
		return nil, errors.New("no rendered ConfigMap holds config.json")
	}
	if gatewayContainers != 1 {
		return nil, fmt.Errorf("want exactly one rendered Gateway container named bifrost, got %d", gatewayContainers)
	}
	return &r, nil
}
